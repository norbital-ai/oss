<!-- The message box: what is being written, how it is sent, and the running turn's stop, resume and completion notice. -->
<script lang="ts">
	import { Effect } from 'effect';
	import { getContext } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		create_file_dropzone,
		create_input_history,
		is_composing,
		watch
	} from '@norbital-ai/ui/behaviors';
	import {
		Button,
		Icon,
		RichComposer,
		parseMarkdownMentions,
		type CommandItem,
		type CommandTrigger
	} from '@norbital-ai/ui';
	import { Inline } from '@norbital-ai/ui/layout';
	import { attachmentAccept } from '../../protocol/attachments.ts';
	import { hasScopeQuery, recordMentions, searchScopes } from '../finder/model.ts';
	import { commandKey } from '../keyboard.ts';
	import type { Chat } from './chat.svelte.ts';
	import ComposerDock from './ComposerDock.svelte';
	import IconButton from './IconButton.svelte';
	import ModelPicker from './ModelPicker.svelte';
	import SendLater from './SendLater.svelte';
	import type { SidePanel } from './side-panel.svelte.ts';
	import { token_count } from './usage.ts';

	let {
		chat,
		side,
		dock_height = $bindable()
	}: {
		chat: Chat;
		side: SidePanel;
		/** Height in px of the dock floating over the transcript, 0 without one. */
		dock_height: number;
	} = $props();
	const { open, draft } = $derived(chat);
	const { t } = $derived(chat.props);
	// When mounted inside `Sheet`, the sheet panel owns the bottom safe-area inset so we never double-pad.
	const in_sheet = getContext(Symbol.for('ui.sheet.header')) !== undefined;
	const status = $derived(open.status);
	const running = $derived(status === 'running');
	const empty = $derived(draft.empty);
	const touch = new MediaQuery('pointer: coarse');
	const scheduled = $derived(
		chat.rows.filter((row) => row.role === 'user' && row.state === 'scheduled')
	);
	const docked = $derived(draft.carries || chat.drafting || scheduled.length > 0);
	const history = create_input_history({
		entries: () =>
			chat.rows.flatMap(({ role, text }) =>
				role === 'user' && text !== null && text.trim() !== '' ? [text] : []
			),
		read: () => draft.value.text,
		write: (text) => draft.edit({ text })
	});
	// the panel mounts on every open (⌘K, the sidebar): the caret lands in the message box, except on a touch screen,
	// where focus would raise the keyboard over the transcript
	const focus = () => {
		if (!touch.current) chat.focus();
	};
	watch(() => chat.editor, focus);
	// Resume becomes Stop under the same focus: the caret returns to the message, as on open
	function resume(): void {
		chat.control(false);
		focus();
	}
	const drop = create_file_dropzone({
		on_files: ({ accepted }) => {
			if (accepted.length > 0) draft.attach(accepted);
		}
	});
	function paste(event: ClipboardEvent): void {
		const files = [...(event.clipboardData?.files ?? [])];
		if (files.length === 0) return;
		event.preventDefault();
		draft.attach(files);
	}
	function keydown(event: KeyboardEvent): void {
		history.onkeydown(event);
		if (event.defaultPrevented) return;
		if (event.key !== 'Enter' || event.shiftKey || is_composing(event)) return;
		// a soft keyboard has no Shift+Enter: its Return is the new line, and Send sends
		if (touch.current && !commandKey(event)) return;
		history.reset();
		event.preventDefault();
		chat.send(commandKey(event));
	}
	const commands = $derived<readonly CommandItem[]>([
		{
			id: 'plan',
			label: '/plan',
			description: t('Plan first; you approve before it acts'),
			icon: 'lucide:list-checks',
			run: () => draft.edit({ mode: 'plan' })
		},
		{
			id: 'compact',
			label: '/compact',
			description: t('Summarize the conversation into a checkpoint'),
			icon: 'lucide:shrink',
			run: () => draft.edit({ mode: 'compact' })
		},
		{
			id: 'export',
			label: '/export',
			description: t('Download this conversation as Markdown'),
			icon: 'lucide:download',
			run: () => chat.export()
		}
	]);
	const availableScopes = $derived(
		searchScopes(chat.props.nav ?? [], chat.props.catalog ?? {}, t, chat.props.entries ?? [])
	);
	// slash commands and @ mentions share the same app and record search
	const scopes = (q: string, prefix: '@' | '/') =>
		recordMentions(chat.props.catalog ?? {}, chat.props.read, q, t, {
			nav: chat.props.nav ?? [],
			entries: chat.props.entries ?? [],
			prefix
		});
	const slash = (q: string) =>
		Effect.map(scopes(q, '/'), (found) => [
			...commands.filter(
				({ label, description }) =>
					!/\s/.test(q) && `${label} ${description}`.toLowerCase().includes(q.toLowerCase())
			),
			...found
		]);
	const triggers = $derived<readonly CommandTrigger[]>([
		{
			char: '/',
			start: 'word',
			spaces: (q) => hasScopeQuery(availableScopes, q),
			items: slash
		},
		{
			char: '@',
			start: 'word',
			spaces: false,
			items: (q) => scopes(q, '@')
		}
	]);
</script>

<div
	class="relative z-20 shrink-0 bg-card {in_sheet
		? 'pb-3'
		: 'pb-[max(0.75rem,var(--safe-bottom,env(safe-area-inset-bottom,0px)))]'}"
	data-agent-composer
>
	<div
		class="mx-auto flex w-full agent-column flex-col gap-2 pt-1 pr-[max(0.75rem,env(safe-area-inset-right,0px))] pl-[max(0.75rem,env(safe-area-inset-left,0px))]"
	>
		<div class="relative">
			{#if docked}<ComposerDock {chat} {scheduled} bind:height={dock_height} />{/if}
			<form
				onsubmit={(event) => {
					event.preventDefault();
					chat.send();
				}}
				class="relative flex w-full flex-col border border-input bg-popover px-3 pt-2 pb-2 text-foreground transition-colors focus-within:border-muted-foreground/60 {docked
					? 'rounded-b-2xl'
					: 'rounded-2xl'}"
				inert={chat.revising}
				aria-busy={chat.revising}
				{@attach drop.zone}
			>
				{#if chat.props.unconfigured === true}
					<p
						role="alert"
						class="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
						data-ai-unconfigured
					>
						{t('The assistant is not set up yet. Ask an administrator to connect an AI provider.')}
					</p>
				{/if}
				{#if status === 'stopped'}<p class="px-1 text-xs text-muted-foreground" data-stopped>
						{t('Stopped. Resume the stopped work, or send a follow-up.')}
					</p>{/if}
				{#if chat.acts.problem !== null}<p
						role="alert"
						class="max-h-20 overflow-auto pb-1 text-xs text-destructive [overflow-wrap:anywhere]"
					>
						{t(chat.acts.problem)}
					</p>{/if}
				{#if draft.value.mode === 'compact'}
					<Inline gap="xs" class="pb-1" data-mode="compact">
						<span
							class="inline-flex items-center gap-1 rounded-full border border-brand/35 bg-brand-muted/50 py-0.5 pr-1 pl-2 text-xs text-brand-text"
						>
							<Icon name="lucide:scan-text" class="size-3 shrink-0" />/compact
							<button
								type="button"
								class="hit-expand grid size-4 place-items-center rounded-full opacity-70 hover:opacity-100"
								aria-label={t('Remove')}
								onclick={() => draft.edit({ mode: null })}
								><Icon name="lucide:x" class="size-3" /></button
							>
						</span>
					</Inline>
				{/if}
				<RichComposer
					bind:editor={chat.editor}
					value={draft.value.text}
					on_change={(text) => draft.edit({ text })}
					{triggers}
					parse_chips={parseMarkdownMentions}
					variant="plain"
					menu_side="top"
					aria-label={t('Message')}
					class={side.narrow ? 'min-h-8' : 'min-h-12'}
					placeholder={running ? t('Add a follow-up') : t('Message Norbius')}
					onkeydown={keydown}
					onpaste={paste}
				/>
				<input
					bind:this={chat.picker}
					{@attach drop.input}
					{...drop.input_attrs()}
					multiple
					class="sr-only"
					aria-hidden="true"
					tabindex="-1"
					accept={attachmentAccept}
				/>
				<Inline gap="xs" class="flex-wrap pt-1">
					<!-- the attach glyph lines up with the text above it -->
					<IconButton
						class="-ml-1.5 shrink-0 rounded-full text-foreground"
						label={t('Attach media or files')}
						icon="lucide:plus"
						icon_class="size-5"
						onclick={() => drop.open()}
					/>
					<Button
						variant={chat.planning ? 'secondary' : 'ghost'}
						data-mode={chat.planning ? 'plan' : undefined}
						data-agent-mode-toggle
						disabled={chat.drafting}
						title={side.narrow
							? t('Plan first; you approve before it acts')
							: t('Switch between Agent and Plan')}
						aria-pressed={chat.planning}
						class="shrink-0 gap-1 px-1.5 {chat.planning
							? 'text-brand-text'
							: 'text-muted-foreground'}"
						onclick={() => draft.edit({ mode: chat.planning ? null : 'plan' })}
					>
						{#if side.narrow || chat.planning}<Icon
								name={chat.planning ? 'lucide:check' : 'lucide:list-checks'}
								class="size-4 shrink-0"
							/>{t('Plan')}{:else}{t('Agent')}{/if}
					</Button>
					{#if !side.narrow}
						{@const { context, window, percent } = chat.meter}
						<Button
							variant="ghost"
							data-context-meter
							class="shrink-0 gap-1 px-1 text-muted-foreground tabular-nums"
							aria-label={`${t('Context window used')}: ${token_count(context)} / ${token_count(window)}`}
							onclick={side.open_session}
						>
							<Icon name="lucide:chart-pie" class="size-3.5 shrink-0" />
							{#if percent !== null}{Math.round(percent)}%{/if}
						</Button>
					{/if}
					<span class="flex-1"></span>
					{#if !side.narrow}<ModelPicker models={chat.models} {t} />{/if}
					{#if !empty}<SendLater on_pick={(at) => chat.send(false, at)} {t} />{/if}
					{#if running && open.id !== null}
						{@const notify = open.window.notify}
						<IconButton
							disabled={chat.changing_notify}
							aria-pressed={notify}
							label={notify ? t('Cancel completion notification') : t('Notify me when done')}
							icon={notify ? 'lucide:bell-ring' : 'lucide:bell'}
							icon_class="size-4"
							data-agent-notify={notify ? 'on' : 'off'}
							onclick={() => chat.toggle_notify()}
							class="shrink-0 rounded-full {notify
								? 'bg-brand-muted text-brand-text'
								: 'text-muted-foreground'}"
						/>
					{/if}
					{#if running && !empty}
						<div
							class="ml-auto grid w-full grid-cols-[minmax(0,4fr)_minmax(0,5fr)] gap-1.5 @2xl:w-auto"
						>
							<Button
								variant="secondary"
								class="h-auto min-h-8 rounded-lg px-1 py-1.5 whitespace-normal @2xl:px-3"
								onclick={() => chat.send(false, 'finish')}
								data-agent-queue-after>{t('Send after task')}</Button
							>
							<Button
								type="submit"
								variant="brand"
								class="h-auto min-h-8 rounded-lg px-1 py-1.5 whitespace-normal @2xl:px-3"
								title={t('Send at the next step')}>{t('Change current task')}</Button
							>
						</div>
					{:else if empty && (running || status === 'stopped')}
						<!-- one button, so the focus stays where a stop or a resume left it -->
						<IconButton
							variant="default"
							class="shrink-0 rounded-full pointer-coarse:rounded-full"
							label={running ? t('Stop') : t('Resume')}
							icon={running ? 'lucide:square' : 'lucide:play'}
							icon_class="size-3.5 fill-current"
							onclick={running ? () => (chat.asking = { kind: 'stop' }) : resume}
							data-agent-stop={running || undefined}
							data-agent-resume={!running || undefined}
						/>
					{:else}
						<IconButton
							type="submit"
							variant="brand"
							class="shrink-0 rounded-full pointer-coarse:rounded-full"
							label={t('Send')}
							icon="lucide:arrow-up"
							icon_class="size-5"
							disabled={chat.revising || (empty && draft.value.mode !== 'compact')}
						/>
					{/if}
				</Inline>
			</form>
		</div>
	</div>
</div>

<style>
	.agent-column {
		max-width: var(--agent-column-width);
	}
</style>
