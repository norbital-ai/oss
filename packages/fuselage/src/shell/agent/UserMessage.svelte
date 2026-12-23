<!--
	A person's message, or an automation's prompt, and one line of fixed height under it whatever its state, so it never moves
	from being sent to steering the running turn or being read. Once read the line shows on hover: when it was sent, and
	what can be done with it.
-->
<script lang="ts">
	import { Button, ReadonlyMarkdown, RowMenu } from '@norbital-ai/ui';
	import { create_clipboard } from '@norbital-ai/ui/behaviors';
	import type { Attachment } from 'svelte/attachments';
	import { MediaQuery } from 'svelte/reactivity';
	import { date_time } from '../i18n.ts';
	import Attachments from './Attachments.svelte';
	import type { Chat } from './chat.svelte.ts';
	import IconButton from './IconButton.svelte';
	import type { MessageEdit } from './message-edit.ts';
	import { is_local, type OutboxRow } from './outbox.svelte.ts';
	import { LIVE_DOT, revisable } from './view.ts';

	let {
		chat,
		row,
		edit,
		superseded,
		outside,
		last_pending,
		copyable,
		measure
	}: {
		chat: Chat;
		row: OutboxRow;
		edit: MessageEdit;
		/** An edit replaced it. */
		superseded: boolean;
		/** The model no longer reads it. */
		outside: boolean;
		/** The newest message still being triaged: answering it now answers all of them. */
		last_pending: boolean;
		copyable: Attachment<HTMLElement>;
		measure: Attachment<HTMLElement>;
	} = $props();
	const { ctx, t } = $derived(chat.props);

	const touch = new MediaQuery('pointer: coarse');
	const text = $derived(row.text ?? '');
	const local = $derived(is_local(row));
	const phase = $derived(
		chat.steers(row) ? 'steering' : row.state === 'pending' ? 'reading' : local ? 'sending' : 'sent'
	);
	const editing = $derived(edit.id === row.id);
	const read = $derived(row.state === 'consumed' && !editing);
	const { open, queued, restart } = $derived(chat);
	const place = $derived(phase === 'steering' ? queued.findIndex((one) => one.id === row.id) : -1);
	const changeable = $derived(open.writable && revisable(row));
	const restarting = $derived(restart.status === 'pending');
	const restarted = $derived(restart.status !== 'idle' && restart.row.id === row.id);
	const clipboard = create_clipboard({
		text: () => text,
		on_copy: (ok) => {
			if (!ok) chat.acts.problem = t('The text could not be copied.');
		}
	});
	/** "Just now" for a minute, then its time of day, or its date before today. */
	function sent_at(at: string): string {
		const sent = new Date(at);
		if (Date.now() - sent.getTime() < 60_000) return t('Just now');
		return sent.toDateString() === new Date().toDateString()
			? sent.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
			: sent.toLocaleDateString([], { month: 'short', day: 'numeric' });
	}
	const chip =
		'mr-1 inline-flex items-center gap-1.5 rounded-full border border-brand/35 bg-brand-muted/60 px-2 py-0 text-[11px] font-medium text-brand-text';
	const small = 'size-6 pointer-coarse:size-9';
</script>

<li
	{@attach measure}
	class="group/msg ml-auto flex w-fit max-w-[85%] flex-col items-end gap-1"
	class:w-full={editing}
	class:opacity-50={superseded}
	class:opacity-80={phase === 'steering' && local}
	data-role="user"
	data-agent-queue={phase === 'steering' ? '' : undefined}
	data-queued={phase === 'steering' ? row.id : undefined}
	data-steering={phase === 'steering' ? '' : undefined}
	data-outside-context={outside || undefined}
	data-superseded={superseded || undefined}
	data-pending={phase === 'reading' || undefined}
	aria-busy={local || undefined}
>
	{#if editing}
		<div
			class="w-full max-w-xl rounded-xl border border-brand/50 bg-popover p-2.5 shadow-xs"
			data-inline-editor={row.id}
		>
			<textarea
				{@attach edit.field}
				{...edit.field_attrs()}
				rows={2}
				aria-label={t('Edit message')}
				class="w-full resize-none bg-transparent text-sm leading-relaxed text-foreground outline-none"
			></textarea>
			<div class="mt-2 flex items-center justify-end gap-1.5 border-t border-border/60 pt-2">
				<Button variant="ghost" class="h-7 px-2 text-xs" onclick={edit.cancel}>
					{t('Cancel')}
				</Button>
				<Button class="h-7 px-2.5 text-xs" disabled={!edit.savable} onclick={edit.save}>
					{t('Save')}
				</Button>
			</div>
		</div>
	{:else}
		<div
			class="min-w-0 max-w-full rounded-2xl border px-3.5 py-2 break-words transition-colors {phase ===
			'sent'
				? 'border-transparent bg-muted'
				: 'border-dashed border-brand/55 bg-brand-muted/35'}"
			class:line-through={superseded}
		>
			<!-- Markdown, so fences render as code blocks; a person's newlines stay line breaks -->
			{#if text !== ''}<div {@attach copyable} class="whitespace-normal" data-text>
					<ReadonlyMarkdown
						value={text}
						breaks={!open.automation}
						class="pointer-coarse:text-base pointer-coarse:leading-6 prose-pre:bg-background prose-pre:text-foreground"
					/>
				</div>{/if}{#if row.files?.length}<Attachments
					files={row.files}
					file_href={chat.file_href}
					{t}
				/>{/if}
		</div>
	{/if}
	<div
		class="flex h-7 items-center gap-0.5 text-xs text-muted-foreground pointer-coarse:h-11 {read
			? 'opacity-0 transition-opacity duration-100 group-hover/msg:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100'
			: ''}"
		data-message-actions
	>
		{#if phase === 'steering' && !editing}
			<span class={chip} role="status">
				<span class={LIVE_DOT}></span>{local ? t('Sending…') : t('Steering · next step')}
			</span>
			{#if !local && queued.length > 1 && place >= 0}
				<IconButton
					class={small}
					label={t('Move up')}
					icon="lucide:arrow-up"
					disabled={place === 0}
					onclick={() => chat.move(place, place - 1)}
				/>
				{#if !touch.current}<IconButton
						class="size-6"
						label={t('Move down')}
						icon="lucide:arrow-down"
						disabled={place === queued.length - 1}
						onclick={() => chat.move(place, place + 1)}
					/>{/if}
			{/if}
			{#if !local && open.writable}<IconButton
					class={small}
					label={t('Edit')}
					icon="lucide:pencil"
					onclick={() => edit.begin(row)}
				/>{/if}
			<IconButton
				class={small}
				label={t('Remove')}
				icon="lucide:x"
				onclick={() => chat.remove(row)}
			/>
		{:else if phase === 'reading'}
			<span
				class={chip}
				data-triage="waiting"
				data-role={last_pending ? 'waiting' : undefined}
				role="status"
			>
				<span class={LIVE_DOT}></span>{t('reading…')}
			</span>
			{#if last_pending && open.writable}<Button
					variant="ghost"
					class="h-6 px-1.5 text-xs"
					onclick={() => chat.respond_now()}
				>
					{t('Respond now')}
				</Button>{/if}
		{:else if phase === 'sending'}
			<span class={chip} role="status"><span class={LIVE_DOT}></span>{t('Sending…')}</span>
		{:else if read}
			{#if row.at !== undefined}<time class="mr-1" datetime={row.at} title={date_time(row.at)}>
					{sent_at(row.at)}
				</time>{/if}
			{#if superseded}<span class="mr-1">{t('Replaced by an edit')}</span>
			{:else if row.supersedes !== undefined}<span class="mr-1">{t('Edited')}</span>{/if}
			{#if touch.current && changeable}
				<RowMenu
					{ctx}
					actions={[
						...(text === '' ? [] : [{ label: t('Copy'), run: () => void clipboard.copy() }]),
						...(superseded ? [] : [{ label: t('Edit message'), run: () => edit.begin(row) }]),
						...(restarting || chat.revising
							? []
							: [
									{
										label: t('Restart in a new chat from this message'),
										run: () => chat.restart_from(row)
									}
								])
					]}
				/>
			{:else}
				{#if !open.thread && text !== ''}<IconButton
						class="size-6"
						label={t('Copy')}
						title={clipboard.copied ? t('Copied') : t('Copy')}
						icon={clipboard.copied ? 'lucide:check' : 'lucide:copy'}
						onclick={() => clipboard.copy()}
					/>{/if}
				{#if changeable && !superseded}<IconButton
						class="size-6"
						label={t('Edit message')}
						icon="lucide:pencil"
						onclick={() => edit.begin(row)}
					/>{/if}
				{#if changeable}<IconButton
						class="size-7 pointer-coarse:size-11"
						label={t('Restart in a new chat from this message')}
						icon={restarting && restarted ? 'lucide:loader-circle' : 'lucide:git-branch'}
						icon_class="size-3.5 {restarting && restarted
							? 'animate-spin motion-reduce:animate-none'
							: ''}"
						disabled={restarting || chat.revising}
						onclick={() => chat.restart_from(row)}
					/>{/if}
			{/if}
		{/if}
	</div>
	{#if restarted && restart.status === 'failed'}<p
			role="alert"
			class="max-w-full text-xs text-destructive"
		>
			{restart.problem}
		</p>{/if}
</li>
