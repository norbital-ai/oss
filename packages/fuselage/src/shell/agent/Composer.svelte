<script lang="ts">
	import { Effect } from 'effect';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		create_disclosure,
		create_file_dropzone,
		create_inline_edit,
		create_input_history,
		disclosure_slide,
		is_composing,
		watch
	} from '@norbital-ai/ui/behaviors';
	import { Button, Icon, Input, MarkdownEditor, Popover, type AgentSelection, type CommandItem, type ModelExposure } from '@norbital-ai/ui';
	import { Inline } from '@norbital-ai/ui/layout';
	import { attachmentAccept } from '../../protocol/attachments.ts';
	import type { AgentConversation, AgentRow } from '../../protocol/wire.ts';
	import type { Snippet } from 'svelte';
	import type { ManifestItem } from '../finder/manifest.ts';
	import type { NavNode } from '../nav.ts';
	import type { AgentDraft } from './drafts.ts';
	import type { OutboxRow } from './outbox.svelte.ts';
	import { recordMentions, type FinderRead } from '../finder/model.ts';
	import { commandKey } from '../keyboard.ts';
	import { context_meter, token_count as k } from './usage.ts';
	import { downloadMarkdown, exportTranscriptMarkdown } from './actions.ts';
	import VoiceNote from './VoiceNote.svelte';
	import Attachments from './Attachments.svelte';
	import PlanCards from './PlanCards.svelte';
	let { t, conversation, unconfigured, status, rows, draft = $bindable(''), mode = $bindable(null),
		attached = $bindable([]), stored_files = $bindable([]), revising = $bindable(null), picker = $bindable(null),
		dock_height = $bindable(0), editor = $bindable(null), saved, on_recover,
		selection = null, on_clear_selection,
		plan = null, plan_starting = false, on_plan_revise, on_plan_execute, on_plan_discard,
		notify = false, notify_pending = false, on_toggle_notify,
		revision_pending, drafting, empty, error, narrow, modelPicker, meter, catalog, read, nav, entries,
		file_href, on_attach, on_send, on_revise_inline, on_dequeue, on_cancel_local, on_open_rail, on_stop, on_resume, on_export }: {
		t: (key: string) => string;
		conversation: string | null;
		unconfigured: boolean;
		status: AgentConversation['status'];
		rows: readonly AgentRow[];
		draft?: string;
		mode?: AgentDraft['mode'];
		attached?: File[];
		stored_files?: NonNullable<AgentRow['files']>;
		revising?: AgentRow | null;
		picker?: HTMLInputElement | null;
		dock_height?: number;
		editor?: HTMLTextAreaElement | null;
		saved: readonly AgentDraft[];
		on_recover: (index: number, action: 'restore' | 'discard') => void;
		selection?: AgentSelection | null;
		on_clear_selection?: () => void;
		plan?: NonNullable<AgentConversation['plan']> | null;
		plan_starting?: boolean;
		on_plan_revise?: () => void;
		on_plan_execute?: () => void;
		on_plan_discard?: () => void;
		notify?: boolean;
		notify_pending?: boolean;
		on_toggle_notify?: (() => void) | undefined;
		revision_pending: boolean;
		drafting: boolean;
		empty: boolean;
		error: string | null;
		narrow: boolean;
		modelPicker: Snippet;
		meter: ReturnType<typeof context_meter>;
		catalog: Readonly<Record<string, ModelExposure>>;
		/** The finder's record search read. */
		read: FinderRead;
		nav: readonly NavNode[];
		entries: readonly ManifestItem[];
		file_href: (id: string) => string;
		on_attach: (files: readonly File[]) => void;
		on_send: (event?: SubmitEvent | KeyboardEvent | MouseEvent, now?: boolean, schedule?: string) => void;
		on_revise_inline: (row: AgentRow, text: string) => void;
		on_dequeue: (row: AgentRow) => void;
		on_cancel_local: (row: OutboxRow) => void;
		on_open_rail: () => void;
		on_stop: () => void;
		on_resume: () => void;
		on_export?: () => void;
	} = $props();
	const touch = new MediaQuery('pointer: coarse');
	const planning = $derived(mode === 'plan' || drafting);
	const scheduled = $derived(rows.filter((row) => row.role === 'user' && row.state === 'scheduled'));
	const scheduledDisclosure = create_disclosure();
	const scheduledEdit = create_inline_edit({
		value: (id) => scheduled.find((s) => s.id === id)?.text ?? '',
		disabled: () => revision_pending,
		commit: (id, next) => {
			const trimmed = next.trim();
			const row = scheduled.find((s) => s.id === id);
			if (row === undefined || trimmed === '') return false;
			if (trimmed !== (row.text ?? '').trim()) on_revise_inline(row, trimmed);
			return true;
		}
	});
	const scheduledInputAttrs = () => {
		const { onblur: _onblur, ...attrs } = scheduledEdit.input_attrs();
		return attrs;
	};
	const hasDock = $derived(
		saved.length > 0 ||
			(selection !== null && selection !== undefined && selection.ids.length > 0) ||
			(drafting && plan !== null) ||
			scheduled.length > 0 ||
			attached.length + stored_files.length > 0
	);
	const measureDock = (node: HTMLElement) => {
		const update = () => {
			dock_height = Math.ceil(node.getBoundingClientRect().height);
		};
		update();
		// Reserve transcript space outside the dock's resize delivery cycle.
		let frame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(update);
		});
		observer.observe(node);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			dock_height = 0;
		};
	};
	const sentPrompts = $derived(
		rows
			.filter((row) => row.role === 'user' && typeof row.text === 'string' && row.text.trim() !== '')
			.map((row) => row.text ?? '')
	);
	const history = create_input_history({
		entries: () => sentPrompts,
		read: () => draft,
		write: (text) => {
			draft = text;
		}
	});
	// the panel mounts on every open (⌘K, the sidebar): the caret lands in the message box, except on a touch screen,
	// where focus would raise the keyboard over the transcript
	watch(
		() => editor,
		(el) => {
			if (!touch.current) el?.focus({ preventScroll: true });
		}
	);
	function paste(event: ClipboardEvent): void {
		const files = [...(event.clipboardData?.files ?? [])];
		if (files.length === 0) return;
		event.preventDefault();
		on_attach(files);
	}
	const fileDrop = create_file_dropzone({
		on_files: ({ accepted }) => {
			if (accepted.length > 0) on_attach(accepted);
		}
	});
	function keydown(event: KeyboardEvent): void {
		history.onkeydown(event);
		if (event.defaultPrevented) return;
		if (event.key !== 'Enter' || event.shiftKey || is_composing(event)) return;
		// a soft keyboard has no Shift+Enter: its Return is the new line, and Send sends
		if (touch.current && !commandKey(event)) return;
		history.reset();
		on_send(event, commandKey(event));
	}
	// Resume becomes Stop under the same focus: the caret returns to the message, as on open
	function resume(): void {
		on_resume();
		if (!touch.current) editor?.focus({ preventScroll: true });
	}
	/** The schedule popover, and the time picked in it (`datetime-local`: the person's clock). */
	let scheduling = $state(false),
		sendAt = $state('');
	/** `at` as a `datetime-local` value. */
	const localMinute = (at: number) =>
		new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
	const sendsAt = (at: string) =>
		new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
			new Date(at)
		);
	function schedule(event: MouseEvent, target: string): void {
		scheduling = false;
		sendAt = '';
		on_send(event, false, target);
	}
	// Slash commands and @ mentions share the same app/model search grammar.
	const agentCommands = $derived<readonly CommandItem[]>([
		{
			id: 'plan',
			label: '/plan',
			description: t('Plan first; you approve before it acts'),
			icon: 'lucide:list-checks',
			run: () => (mode = 'plan')
		},
		{
			id: 'compact',
			label: '/compact',
			description: t('Summarize the conversation into a checkpoint'),
			icon: 'lucide:shrink',
			run: () => (mode = 'compact')
		},
		{
			id: 'export',
			label: '/export',
			description: t('Download this conversation as Markdown'),
			icon: 'lucide:download',
			run: exportTranscript
		}
	]);
	function exportTranscript(): void {
		if (on_export !== undefined) return on_export();
		downloadMarkdown(exportTranscriptMarkdown(rows));
	}
	function mentions(q: string) {
		return recordMentions(catalog, read, q, t, {
			nav,
			entries
		});
	}
	function commands(q: string) {
		return recordMentions(catalog, read, q, t, {
			nav,
			entries,
			prefix: '/'
		}).pipe(
			Effect.map((scopes) => [
				...(!/\s/.test(q)
					? agentCommands.filter((command) =>
							`${command.label} ${command.description}`.toLowerCase().includes(q.toLowerCase())
						)
					: []),
				...scopes
			])
		);
	}

</script>

				<!-- Zero-shift composer shell: attachments, draft plan, and scheduled follow-ups float in one GPU-anchored dock above the composer. -->
				<div class="relative z-20 shrink-0 bg-card pb-[max(0.75rem,env(safe-area-inset-bottom))]" data-agent-composer>
					<div
						class="mx-auto flex w-full agent-column flex-col gap-2 pt-1 pr-[max(0.75rem,env(safe-area-inset-right))] pl-[max(0.75rem,env(safe-area-inset-left))]"
					>
						<div class="relative">
							{#if hasDock}
								<div
									{@attach measureDock}
									class="floating-dock absolute inset-x-0 top-px z-25 max-h-[min(40dvh,14rem)] divide-y divide-border overflow-auto rounded-t-2xl border border-input bg-muted"
									style="transform: translate3d(0, -100%, 0);"
									data-composer-dock
								>
									{#each saved as item, index}
										<div class="flex items-center gap-1 px-2 py-1 text-xs">
											<span class="min-w-0 flex-1 truncate">{item.text || item.files[0]?.name || item.stored_files[0]?.name || t('Attached message')}</span>
											<Button type="button" variant="outline" disabled={revision_pending} onclick={() => on_recover(index, 'restore')}>{t('Restore draft')}</Button>
											<Button type="button" size="icon" variant="ghost" disabled={revision_pending} aria-label={t('Discard draft')} onclick={() => on_recover(index, 'discard')}>
												<Icon name="lucide:x" class="size-4" />
											</Button>
										</div>
									{/each}
									{#if selection !== null && selection !== undefined && selection.ids.length > 0}
										<div class="flex items-center justify-between gap-2 px-3 py-1.5 text-xs" data-selection-chip>
											<span class="flex min-w-0 items-center gap-1.5 text-foreground">
												<Icon name="lucide:sparkles" class="size-3.5 shrink-0 text-brand-text" />
												<span class="truncate font-medium">
													{selection.summary ?? `${selection.model} · ${selection.ids.length} ${t('selected')}`}
												</span>
											</span>
											{#if on_clear_selection !== undefined}
												<button
													type="button"
													class="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
													aria-label={t('Remove')}
													onclick={on_clear_selection}
													data-selection-dismiss
												>
													<Icon name="lucide:x" class="size-3.5" />
												</button>
											{/if}
										</div>
									{/if}
									{#if attached.length + stored_files.length > 0}
										<div class="px-2.5">
											<Attachments
												files={[...stored_files, ...attached]}
												file_href={file_href}
												{t}
												on_remove={(file) => {
													attached = attached.filter((f) => f !== file);
													stored_files = stored_files.filter((f) => f !== file);
												}}
											/>
										</div>
									{/if}
									{#if drafting && plan !== null && on_plan_revise !== undefined && on_plan_execute !== undefined && on_plan_discard !== undefined}
										<PlanCards
											{plan}
											place="draft"
											starting={plan_starting}
											{empty}
											running={status === 'running'}
											on_revise={on_plan_revise}
											on_execute={on_plan_execute}
											on_discard={on_plan_discard}
											{t}
										/>
									{/if}
									{#if scheduled.length > 0}
										{@const expanded = scheduledDisclosure.open || scheduledEdit.editing !== null || scheduled.length === 1}
										<!-- Scheduled follow-ups held for a time or for when Norbius finishes: compact single-line or expandable list with inline edit. -->
										<div class="text-xs" data-agent-scheduled>
											{#if scheduled.length > 1}
												<button
													{...scheduledDisclosure.trigger_attrs()}
													class="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset"
												>
													<Icon name="lucide:timer" class="size-3.5 shrink-0" />
													<span class="shrink-0 font-medium text-foreground tabular-nums">{t('Scheduled')} · {scheduled.length}</span>
													<span class="flex-1 truncate">{expanded ? '' : scheduled[0]?.text || t('Attached message')}</span>
													{expanded ? t('Collapse') : t('Expand')}
												</button>
											{/if}
											{#if expanded}
												<ol transition:disclosure_slide class="divide-y divide-border/70">
													{#each scheduled as s (s.id)}
														{@const local = s.id.startsWith('local:')}
														{@const isEditing = scheduledEdit.is_editing(s.id)}
														<li
															class="flex items-center gap-1.5 px-3 py-1.5 {local ? 'opacity-70' : ''}"
															data-scheduled={s.id}
														>
															{#if isEditing}
																<input
																	{@attach scheduledEdit.input}
																	{...scheduledInputAttrs()}
																	aria-label={t('Edit scheduled message')}
																	class="h-6 min-w-0 flex-1 rounded border border-brand/50 bg-transparent px-2 text-xs text-foreground outline-none"
																/>
																<Button
																	type="button"
																	class="h-6 shrink-0 px-2 text-xs"
																	disabled={revision_pending || scheduledEdit.draft.trim() === ''}
																	onclick={() => scheduledEdit.commit('imperative')}>{t('Save')}</Button
																>
																<Button
																	type="button"
																	size="icon"
																	variant="ghost"
																	class="size-6 shrink-0"
																	aria-label={t('Cancel')}
																	onclick={() => scheduledEdit.cancel('imperative')}
																	><Icon name="lucide:x" class="size-3.5" /></Button
																>
															{:else}
																<div class="min-w-0 flex-1">
																	<span class="flex items-center gap-1 text-muted-foreground">
																		<Icon name="lucide:timer" class="size-3 shrink-0" />
																		{s.due === undefined ? t('When Norbius finishes') : sendsAt(s.due)}
																	</span>
																	<span class="mt-0.5 block truncate text-sm text-foreground" title={s.text ?? ''}>{s.text || t('Attached message')}</span>
																</div>
																{#if !local}
																	<Button
																		type="button"
																		variant="ghost"
																		class="h-6 shrink-0 px-1.5 text-xs"
																		onclick={() => {
																			scheduledDisclosure.show();
																			scheduledEdit.begin(s.id, 'imperative', s.text ?? '');
																		}}>{t('Edit')}</Button
																	>
																{/if}
																<Button
																	type="button"
																	size="icon"
																	variant="ghost"
																	class="size-6 shrink-0"
																	aria-label={t('Remove')}
																	onclick={() => (local ? on_cancel_local(s) : on_dequeue(s))}
																	><Icon name="lucide:x" class="size-3.5" /></Button
																>
															{/if}
														</li>
													{/each}
												</ol>
											{/if}
										</div>
									{/if}
								</div>
							{/if}

							<form
								onsubmit={on_send}
								class="relative flex w-full flex-col border border-input bg-popover px-3 pt-2 pb-2 text-foreground transition-colors focus-within:border-muted-foreground/60 {hasDock ? 'rounded-b-2xl' : 'rounded-2xl'}"
								inert={revision_pending}
								aria-busy={revision_pending}
								{@attach fileDrop.zone}
							>
								{#if unconfigured}
									<p
										role="alert"
										class="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
										data-ai-unconfigured
									>
										{t(
											'The assistant is not set up yet. Ask an administrator to connect an AI provider.'
										)}
									</p>
								{/if}
								{#if status === 'stopped'}<p class="px-1 text-xs text-muted-foreground" data-stopped>
										{t('Stopped. Resume the stopped work, or send a follow-up.')}
									</p>{/if}
								{#if error !== null}<p role="alert" class="max-h-20 overflow-auto pb-1 text-xs text-destructive [overflow-wrap:anywhere]">{error}</p>{/if}
								{#if mode === 'compact'}
									<Inline gap="xs" class="pb-1" data-mode="compact">
										<span class="inline-flex items-center gap-1 rounded-full border border-brand/35 bg-brand-muted/50 py-0.5 pr-1 pl-2 text-xs text-brand-text">
											<Icon name="lucide:scan-text" class="size-3 shrink-0" />/compact
											<button
												type="button"
												class="grid size-4 place-items-center rounded-full opacity-70 hover:opacity-100"
												aria-label={t('Remove')}
												onclick={() => (mode = null)}
												><Icon name="lucide:x" class="size-3" /></button
											>
										</span>
									</Inline>
								{/if}
								<MarkdownEditor
									bind:textarea={editor}
									value={draft}
									on_change={(v) => (draft = v)}
									rows={narrow ? 1 : 2}
									{commands}
									command_start="word"
									{mentions}
									aria-label={t('Message')}
									class="[&_textarea]:max-h-[min(22dvh,10rem)] [&_textarea]:min-h-10 [&_textarea]:field-sizing-content [&_textarea]:resize-none [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:px-0 [&_textarea]:py-1.5 [&_textarea]:text-sm [&_textarea]:leading-relaxed [&_textarea]:shadow-none [&_textarea]:focus-visible:ring-0"
									placeholder={status === 'running'
										? t('Add a follow-up')
										: t('Message Norbius')}
									onkeydown={keydown}
									onpaste={paste}
								/>

								<input
									bind:this={picker}
									{@attach fileDrop.input}
									{...fileDrop.input_attrs()}
									multiple
									class="sr-only"
									aria-hidden="true"
									tabindex="-1"
									accept={attachmentAccept}
								/>
								<Inline gap="xs" class="flex-wrap pt-1">
									<!-- the attach glyph lines up with the text above it -->
									<Button
										type="button"
										size="icon"
										variant="ghost"
										class="-ml-1.5 shrink-0 rounded-full text-foreground"
										aria-label={t('Attach media or files')}
										title={t('Attach media or files')}
										onclick={() => fileDrop.open()}><Icon name="lucide:plus" class="size-5" /></Button
									>
									{#key conversation}
										<VoiceNote {t} {on_attach} disabled={attached.length + stored_files.length >= 8} />
									{/key}
									<Button
										type="button"
										variant={planning ? 'secondary' : 'ghost'}
										data-mode={planning ? 'plan' : undefined}
										data-agent-mode-toggle
										disabled={drafting}
										title={narrow ? t('Plan first; you approve before it acts') : t('Switch between Agent and Plan')}
										aria-pressed={planning}
										class="shrink-0 gap-1 px-1.5 {planning ? 'text-brand-text' : 'text-muted-foreground'}"
										onclick={() => (mode = planning ? null : 'plan')}
									>
										{#if narrow || planning}<Icon name={planning ? 'lucide:check' : 'lucide:list-checks'} class="size-4 shrink-0" />{t('Plan')}{:else}{t('Agent')}{/if}
									</Button>
									{#if !narrow}
										<Button
											type="button"
											variant="ghost"
											data-context-meter
											class="shrink-0 gap-1 px-1 text-muted-foreground tabular-nums"
											aria-label={`${t('Context window used')}: ${k(meter.context)} / ${k(meter.window)}`}
											onclick={on_open_rail}
										>
											<Icon name="lucide:chart-pie" class="size-3.5 shrink-0" />
											{#if meter.percent !== null}{Math.round(meter.percent)}%{/if}
										</Button>
									{/if}
									<span class="flex-1"></span>
									{#if !narrow}{@render modelPicker()}{/if}
									{#if !empty && revising === null}
										<Popover.Root bind:open={scheduling}>
											<Popover.Trigger
												type="button"
												class="grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
												aria-label={t('Schedule message')}
												title={t('Schedule message')}
												data-agent-schedule
											>
												<Icon name="lucide:timer" class="size-4" />
											</Popover.Trigger>
											<Popover.Content side="top" align="end" class="grid w-64 gap-2 p-2">
												<Input
													type="datetime-local"
													min={localMinute(Date.now())}
													bind:value={sendAt}
													aria-label={t('Send at')}
												/>
												<Button
													type="button"
													class="w-full"
													disabled={sendAt === '' || Date.parse(sendAt) <= Date.now()}
													onclick={(e) => schedule(e, new Date(sendAt).toISOString())}
													data-schedule-at>{t('Schedule')}</Button
												>
											</Popover.Content>
										</Popover.Root>
									{/if}
									{#if status === 'running' && on_toggle_notify !== undefined}
										{@const label = notify ? t('Cancel completion notification') : t('Notify me when done')}
										<Button
											type="button"
											variant="ghost"
											size="icon"
											disabled={notify_pending}
											aria-pressed={notify}
											aria-label={label}
											title={label}
											data-agent-notify={notify ? 'on' : 'off'}
											onclick={on_toggle_notify}
											class="shrink-0 rounded-full {notify ? 'bg-brand-muted text-brand-text' : 'text-muted-foreground'}"
										>
											<Icon name={notify ? 'lucide:bell-ring' : 'lucide:bell'} class="size-4" />
										</Button>
									{/if}
									{#if status === 'running' && !empty && revising === null}
										<div class="ml-auto grid w-full grid-cols-[minmax(0,4fr)_minmax(0,5fr)] gap-1.5 @2xl:w-auto">
											<Button
												type="button"
												variant="secondary"
												class="h-auto min-h-8 rounded-lg px-1 py-1.5 whitespace-normal @2xl:px-3"
												onclick={(e) => schedule(e, 'finish')}
												data-agent-queue-after
											>{t('Send after task')}</Button>
											<Button
												type="submit"
												variant="brand"
												class="h-auto min-h-8 rounded-lg px-1 py-1.5 whitespace-normal @2xl:px-3"
												title={t('Send at the next step')}
											>{t('Change current task')}</Button>
										</div>
									{:else if empty && (status === 'running' || status === 'stopped')}
										{@const running = status === 'running'}
										{@const label = running ? t('Stop') : t('Resume')}
										<Button
											type="button"
											size="icon"
											class="shrink-0 rounded-full pointer-coarse:rounded-full"
											aria-label={label}
											title={label}
											onclick={running ? on_stop : resume}
											data-agent-stop={running || undefined}
											data-agent-resume={!running || undefined}
										>
											<Icon name={running ? 'lucide:square' : 'lucide:play'} class="size-3.5 fill-current" />
										</Button>
									{:else}
										{@const label = status === 'running' ? t('Send at the next step') : t('Send')}
										<Button
											type="submit"
											variant="brand"
											size="icon"
											class="shrink-0 rounded-full pointer-coarse:rounded-full"
											aria-label={label}
											title={label}
											disabled={revision_pending || (empty && mode !== 'compact')}
										>
											<Icon
												name={status === 'running' ? 'lucide:corner-up-right' : 'lucide:arrow-up'}
												class="size-5"
											/>
										</Button>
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
	.floating-dock {
		contain: layout style paint;
	}
</style>
