<script lang="ts">
	import { Effect } from 'effect';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		create_disclosure,
		create_file_dropzone,
		create_inline_edit,
		create_input_history,
		disclosure_slide,
		watch
	} from '@norbital-ai/ui/behaviors';
	import { Button, Combobox, Icon, Input, MarkdownEditor, Popover, type AgentSelection, type CommandItem, type ModelExposure } from '@norbital-ai/ui';
	import { Inline } from '@norbital-ai/ui/layout';
	import type { AgentConversation, AgentRow } from '../../protocol/wire.ts';
	import type { AiModel } from '@norbital-ai/host-api';
	import type { ManifestItem } from '../finder/manifest.ts';
	import type { NavNode } from '../nav.ts';
	import type { AgentDraft } from './drafts.ts';
	import type { OutboxRow } from './outbox.svelte.ts';
	import { recordMentions, type FinderRead } from '../finder/model.ts';
	import { commandKey } from '../keyboard.ts';
	import { context_meter, token_count as k } from './usage.ts';
	import { downloadMarkdown, exportTranscriptMarkdown } from './actions.ts';
	import Attachments from './Attachments.svelte';
	import PlanCards from './PlanCards.svelte';
	let { t, unconfigured, status, rows, draft = $bindable(''), mode = $bindable(null),
		attached = $bindable([]), stored_files = $bindable([]), revising = $bindable(null), picker = $bindable(null),
		dock_height = $bindable(0),
		selection = null, on_clear_selection,
		plan = null, plan_starting = false, on_plan_revise, on_plan_execute, on_plan_discard,
		notify = false, notify_pending = false, on_toggle_notify,
		revision_pending, drafting, empty, error, models, chosen_model, on_pick_model, meter, catalog, read, nav, entries,
		file_href, on_attach, on_send, on_revise_inline, on_dequeue, on_cancel_local, on_open_rail, on_stop, on_resume, on_export }: {
		t: (key: string) => string;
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
		models: readonly AiModel[];
		chosen_model: string | null;
		on_pick_model: (id: string | null) => void;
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
		const observer = new ResizeObserver(update);
		observer.observe(node);
		return () => {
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
	let editor = $state<HTMLTextAreaElement | null>(null);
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
		// plain Tab toggles plan mode; an open `/` or `@` menu takes Tab first, a modified Tab moves focus
		if (
			event.key === 'Tab' &&
			!event.shiftKey &&
			!event.altKey &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.isComposing
		) {
			event.preventDefault();
			if (!drafting) mode = mode === 'plan' ? null : 'plan';
			return;
		}
		history.onkeydown(event);
		if (event.defaultPrevented) return;
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
		// a soft keyboard has no Shift+Enter: its Return is the new line, and Send sends
		if (touch.current && !commandKey(event)) return;
		history.reset();
		on_send(event, commandKey(event));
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
	const modelOptions = $derived(
		[...models]
			.sort(
				(a, b) =>
					(a.provider ?? '').localeCompare(b.provider ?? '') || a.label.localeCompare(b.label)
			)
			.map((m) => ({
				value: m.id,
				label: m.label,
				keywords: m.id,
				...(m.provider === undefined ? {} : { group: m.provider })
			}))
	);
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
				<div class="relative z-20 shrink-0 bg-card pb-3" data-agent-composer>
					<div
						class="mx-auto flex w-full agent-column flex-col gap-2 pt-1 pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))]"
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
						{#if error !== null}<p role="alert" class="px-1 text-xs text-destructive">{error}</p>{/if}
						<div class="relative">
							{#if hasDock}
								<div
									{@attach measureDock}
									class="floating-dock absolute inset-x-0 top-0 z-25 divide-y divide-border overflow-hidden rounded-xl border border-border bg-popover shadow-deep"
									style="transform: translate3d(0, calc(-100% - 0.5rem), 0);"
									data-composer-dock
								>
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
													class="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground [--hit-target:0px] hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
											{#if scheduled.length > 1 || expanded}
												<div class="flex items-center justify-between gap-2 px-3 py-1.5">
													<button
														{...scheduledDisclosure.trigger_attrs()}
														class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-muted-foreground hover:text-foreground focus-visible:outline-none"
													>
														<Icon name="lucide:timer" class="size-3.5 shrink-0" />
														<span class="font-medium text-foreground tabular-nums"
															>{t('Scheduled')} · {scheduled.length}</span
														>
														{#if !expanded && scheduled[0] !== undefined}
															<span class="truncate">{scheduled[0].text || t('Attached message')}</span>
														{/if}
													</button>
													{#if scheduled.length > 1}
														<button
															type="button"
															class="cursor-pointer rounded px-1.5 py-0.5 text-tiny text-muted-foreground [--hit-target:0px] hover:bg-muted hover:text-foreground"
															onclick={() => scheduledDisclosure.toggle()}
														>
															{expanded ? t('Collapse') : t('Expand')}
														</button>
													{/if}
												</div>
											{/if}
											{#if expanded}
												<ol transition:disclosure_slide class="max-h-40 divide-y divide-border/70 overflow-auto border-t border-border/70">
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
																<Icon name="lucide:timer" class="size-3.5 shrink-0 text-muted-foreground/70" />
																<span class="min-w-0 flex-1 truncate text-foreground" title={s.text ?? ''}
																	>{s.text || t('Attached message')}</span
																>
																<span class="shrink-0 text-muted-foreground"
																	>{s.due === undefined ? t('When Norbius finishes') : sendsAt(s.due)}</span
																>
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
								class="relative flex w-full flex-col rounded-2xl border border-input bg-popover px-3.5 pt-2.5 pb-2 text-foreground shadow-sm transition-[border-color,box-shadow] focus-within:border-muted-foreground/60 focus-within:shadow-md"
								inert={revision_pending}
								aria-busy={revision_pending}
								{@attach fileDrop.zone}
							>
								{#if mode === 'compact'}
									<Inline gap="xs" class="pb-1" data-mode="compact">
										<span class="inline-flex items-center gap-1 rounded-full border border-brand/35 bg-brand-muted/50 py-0.5 pr-1 pl-2 text-xs text-brand-text">
											<Icon name="lucide:scan-text" class="size-3 shrink-0" />/compact
											<button
												type="button"
												class="grid size-4 place-items-center rounded-full opacity-70 [--hit-target:0px] hover:opacity-100"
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
									rows={2}
									{commands}
									command_start="word"
									{mentions}
									aria-label={t('Message')}
									class="[&_textarea]:max-h-40 [&_textarea]:min-h-12 [&_textarea]:resize-none [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:px-0 [&_textarea]:py-1.5 [&_textarea]:text-sm [&_textarea]:leading-relaxed [&_textarea]:shadow-none [&_textarea]:focus-visible:ring-0"
									placeholder={status === 'running'
										? t('Steer at next step (Enter) · Queue for after turn')
										: t('Ask anything · @ to reference anything')}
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
									accept="image/*,audio/*,text/*,application/pdf,application/json,application/xml,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.md,.csv,.tsv,.log,.yaml,.yml"
								/>
								<Inline gap="xs" class="pt-1">
									<!-- the attach glyph lines up with the text above it -->
									<Button
										type="button"
										size="icon"
										variant="ghost"
										class="relative -ml-1.5 size-7 shrink-0 text-muted-foreground [--hit-target:0px] before:absolute before:-inset-1.5"
										aria-label={t('Attach media or files')}
										title={t('Attach media or files')}
										onclick={() => fileDrop.open()}><Icon name="lucide:plus" class="size-4" /></Button
									>
									<button
										type="button"
										data-mode={planning ? 'plan' : undefined}
										data-agent-mode-toggle
										disabled={drafting}
										title={t('Switch between Agent and Plan (Tab)')}
										aria-pressed={planning}
										class="relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap transition-colors [--hit-target:0px] before:absolute before:-inset-x-0.5 before:-inset-y-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default {planning
											? 'border-brand/35 bg-brand-muted/50 text-brand-text'
											: 'border-border bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground'}"
										onclick={() => {
											if (!drafting) mode = mode === 'plan' ? null : 'plan';
										}}
									>
										{#if planning}<Icon name="lucide:list-todo" class="size-3 shrink-0" />{t('Plan')}{:else}{t('Agent')}{/if}
									</button>
									<button
										type="button"
										data-context-meter
										class="relative flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums [--hit-target:0px] before:absolute before:inset-x-0 before:-inset-y-2 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
										aria-label={`${t('Context window used')}: ${k(meter.context)} / ${k(meter.window)}`}
										onclick={on_open_rail}
									>
										<Icon name="lucide:chart-pie" class="size-3.5 shrink-0" /><span
											>{meter.percent === null ? '—' : `${Math.round(meter.percent)}%`}</span
										>
									</button>
									<span class="flex-1"></span>
									{#if models.length > 1}
										<Combobox
											variant="ghost"
											searchable
											class="h-7 w-auto min-w-0 max-w-[42%] text-xs text-muted-foreground [--hit-target:0px]"
											options={modelOptions}
											value={chosen_model}
											placeholder={t('Model')}
											aria-label={t('Model')}
											on_change={on_pick_model}
										/>
									{/if}
									{#if !empty && revising === null}
										<Popover.Root bind:open={scheduling}>
											<Popover.Trigger
												type="button"
												class="relative grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground outline-none [--hit-target:0px] before:absolute before:-inset-1.5 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
												aria-label={t('Schedule message')}
												title={t('Schedule message')}
												data-agent-schedule
											>
												<Icon name="lucide:timer" class="size-4" />
											</Popover.Trigger>
											<Popover.Content side="top" align="end" class="grid w-64 gap-2 p-2">
												{#if status === 'running'}
													<Button
														type="button"
														variant="outline"
														class="w-full"
														onclick={(e) => schedule(e, 'finish')}
														data-schedule-finish>{t('When Norbius finishes')}</Button
													>
												{/if}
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
										<button
											type="button"
											disabled={notify_pending}
											aria-pressed={notify}
											aria-label={notify ? t('Cancel completion notification') : t('Notify me when done')}
											title={notify ? t('Cancel completion notification') : t('Notify me when done')}
											data-agent-notify={notify ? 'on' : 'off'}
											onclick={on_toggle_notify}
											class="relative grid size-7 shrink-0 cursor-pointer place-items-center rounded-full border transition-colors outline-none [--hit-target:0px] before:absolute before:-inset-1.5 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 {notify
												? 'border-brand/40 bg-brand-muted/60 text-brand-text'
												: 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground'}"
										>
											<Icon name={notify ? 'lucide:bell-ring' : 'lucide:bell'} class="size-3.5" />
										</button>
									{/if}
									{#if status === 'running' && !empty && revising === null}
										<button
											type="button"
											disabled={revision_pending}
											class="relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-input bg-transparent px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors [--hit-target:0px] before:absolute before:inset-x-0 before:-inset-y-2 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
											onclick={(e) => schedule(e, 'finish')}
											data-agent-queue-after
										>
											<Icon name="lucide:layers" class="size-3.5 shrink-0" />{t('Queue')}
										</button>
										<button
											type="submit"
											disabled={revision_pending}
											aria-label={t('Send at the next step')}
											title={t('Send at the next step')}
											class="relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-brand px-2.5 text-xs font-medium whitespace-nowrap text-brand-foreground transition-colors [--hit-target:0px] before:absolute before:inset-x-0 before:-inset-y-2 hover:bg-brand/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
										>
											<Icon name="lucide:corner-up-right" class="size-3.5 shrink-0" />{t('Steer')}
										</button>
									{:else if status === 'running' && empty}<Button
											type="button"
											size="icon"
											class="relative size-7 shrink-0 rounded-full [--hit-target:0px] before:absolute before:-inset-1.5"
											aria-label={t('Stop')}
											title={t('Stop')}
											onclick={on_stop}
											data-agent-stop
											><Icon name="lucide:square" class="size-3 fill-current" /></Button
										>
									{:else if status === 'stopped' && empty}<Button
											type="button"
											size="icon"
											class="relative size-7 shrink-0 rounded-full [--hit-target:0px] before:absolute before:-inset-1.5"
											aria-label={t('Resume')}
											title={t('Resume')}
											onclick={on_resume}
											data-agent-resume><Icon name="lucide:play" class="size-3.5" /></Button
										>
									{:else}<Button
											type="submit"
											size="icon"
											class="relative size-7 shrink-0 rounded-full [--hit-target:0px] before:absolute before:-inset-1.5"
											aria-label={status === 'running' ? t('Send at the next step') : t('Send')}
											title={status === 'running' ? t('Send at the next step') : t('Send')}
											disabled={revision_pending || (empty && mode !== 'compact')}
										>
											<Icon
												name={status === 'running' ? 'lucide:corner-up-right' : 'lucide:arrow-up'}
												class="size-3.5"
											/>
										</Button>{/if}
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
