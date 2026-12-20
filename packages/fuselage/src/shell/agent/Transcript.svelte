<script lang="ts">
	import { Duration, Effect, Stream } from 'effect';
	import { observe as liveEdge } from '@norbital-ai/ui/effect';
	import { Badge, Button, Icon, RowMenu, ReadonlyMarkdown, StructuredData, virtual_list, type UiContext } from '@norbital-ai/ui';
	import { NorbiusStrip } from '@norbital-ai/ui/brand';
	import { Inline, Scroll } from '@norbital-ai/ui/layout';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import { MediaQuery } from 'svelte/reactivity';
	import { fly } from 'svelte/transition';
	import { create_clipboard, create_inline_edit, motion_duration, snappy_spring, watch } from '@norbital-ai/ui/behaviors';
	import type { AgentConversation, AgentRow } from '../../protocol/wire.ts';
	import { sessionScoped } from '../../protocol/schema.ts';
	import type { OutboxRow } from './outbox.svelte.ts';
	import type { LogRow, StudioView } from '@norbital-ai/host-api';
	import type { ShellApi } from '../api-types.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import { everySecond } from '../seconds.ts';
	import { date_time } from '../i18n.ts';
	import { untrack } from 'svelte';
	import Steps from './Steps.svelte';
	import StudioApproval from './StudioApproval.svelte';
	import ConnectCard from './ConnectCard.svelte';
	import ActInput from './ActInput.svelte';
	import ResultView from './ResultView.svelte';
	import Question from './Question.svelte';
	import Attachments from './Attachments.svelte';
	import Decisions from './Decisions.svelte';
	import DecisionToggle from './DecisionToggle.svelte';
	import { decision_of, type Decided } from './decisions.ts';
	import { AgentPanelFailed, refused } from './actions.ts';
	import { checkpointSections, collapseScriptTrace, contextView, doingOf, failedVerbs, memoryNotes, modelDividers, revisable, scopeWords, waiting_question } from './view.ts';
	let { ctx, api, studio, t, zone, admin, conversation, rows, queued = [], direct, status, sent, thread, automation, read_only = false, plan, before,
		loading_older, load_older, port = $bindable(null), pinned = $bindable(true), latest,
		dock_height = 0, has_top_plan = false,
		load_failed, on_retry, decision_frame, dispatch, on_error, file_href, model_label,
		on_revise_inline, on_dequeue, on_cancel_local, on_move, on_open_subagent, revision_pending, on_restart, restart,
		integration_ui, locale }: {
		ctx: UiContext;
		api: ShellApi;
		/** A held connect card draws the definition's own setup, in the viewer's locale. */
		integration_ui?: ShellFuselage['integration_ui'] | undefined;
		locale?: string | undefined;
		studio: StudioView | undefined;
		t: (key: string) => string;
		zone: string | undefined;
		admin: boolean;
		conversation: string | null;
		rows: AgentRow[];
		/** Ordered steering messages waiting for the next step (for move up/down controls). */
		queued?: readonly AgentRow[];
		/** Queued messages sent while no turn ran: they start the next one, so they read here, never in the steering queue. */
		direct: ReadonlySet<string>;
		status: AgentConversation['status'];
		sent: string | null;
		thread: boolean;
		automation: boolean;
		read_only?: boolean;
		plan: AgentConversation['plan'] | undefined;
		before: number | null;
		loading_older: boolean;
		load_older: () => void;
		port?: HTMLElement | null;
		pinned?: boolean;
		latest: () => void;
		/** Height in px of the floating composer dock above the composer, used for bottom clearance & Latest pill offset. */
		dock_height?: number;
		/** Whether a floating current-plan strip is rendered over the top of the transcript. */
		has_top_plan?: boolean;
		load_failed: boolean;
		on_retry: () => void;
		decision_frame: string | undefined;
		dispatch: (work: Effect.Effect<void, { readonly message: string }>) => void;
		on_error: (problem: string | null) => void;
		file_href: (id: string) => string;
		model_label: (id: string) => string;
		on_revise_inline: (row: AgentRow, text: string) => void;
		on_dequeue?: (row: AgentRow) => void;
		on_cancel_local?: (row: OutboxRow) => void;
		on_move?: (from: number, to: number) => void;
		on_open_subagent?: (id: string) => void;
		revision_pending: boolean;
		on_restart: (row: AgentRow) => void;
		restart: { from: string | null; pending: boolean; error: string | null };
	} = $props();
	const touch = new MediaQuery('pointer: coarse');
	const writable = $derived(!thread && !automation && !read_only);
	const inlineEdit = create_inline_edit({
		value: (id) => rows.find((r) => r.id === id)?.text ?? '',
		disabled: () => revision_pending || !writable,
		commit: (id, next) => {
			const trimmed = next.trim();
			const row = rows.find((r) => r.id === id);
			if (row === undefined || trimmed === '') return false;
			if (trimmed !== (row.text ?? '').trim()) on_revise_inline(row, trimmed);
			return true;
		}
	});
	const inlineEditInputAttrs = () => {
		const { onblur: _onblur, ...attrs } = inlineEdit.input_attrs();
		return attrs;
	};
	const isSteering = (r: AgentRow) =>
		r.role === 'user' && r.state === 'queued' && !thread && !direct.has(r.id);
	const atTail = (el: HTMLElement) => el.scrollTop >= -1;
	const pending_question = $derived(waiting_question(rows));
	/** Confirmations whose answer is still being carried out: a publish can take minutes while the workspace rebuilds. */
	const answering = new SvelteSet<string>();
	const confirmFailed = new SvelteMap<string, string>();
	function confirm(row: AgentRow, approve: boolean, session?: boolean): void {
		if (!writable || answering.has(row.id)) return;
		answering.add(row.id);
		confirmFailed.delete(row.id);
		dispatch(
			Effect.result(api.agent.confirm(row.id, approve, session)).pipe(
				Effect.tap((answer) =>
					Effect.sync(() => {
						const problem = refused(answer);
						// on success the card stays busy until the server's `approved` state replaces its buttons
						if (problem === null) return;
						confirmFailed.set(row.id, problem);
						answering.delete(row.id);
					})
				),
				Effect.asVoid
			)
		);
	}
	const lastPending = $derived(rows.findLast((r) => r.state === 'pending')?.id);
	function respond_now(): void {
		if (conversation === null) return;
		dispatch(
			Effect.result(api.agent.respond_now(conversation)).pipe(
				Effect.tap((answer) =>
					Effect.sync(() => {
						on_error(refused(answer));
					})
				),
				Effect.asVoid
			)
		);
	}
	/**
	 * The open conversation's `decision.made` events, newest first (the log is an administrator's): its tail is read when a
	 * message arrives or is consumed (`decision_frame`); steps and streaming tokens do not reread the log.
	 */
	let log = $state<LogRow[]>([]);
	/** Open decisions, tool rows and step groups. A new conversation clears them together. */
	const expanded = new SvelteSet<string>();
	const decisions = liveEdge(() => {
		const frame = decision_frame;
		return !admin || !thread || conversation === null || frame === undefined
			? null
			: Stream.fromEffect(api.logs({ conversation, text: 'decision.made' }));
	});
	watch(
		() => $decisions,
		(entries) => {
			if (entries !== undefined) log = [...entries];
		}
	);

	watch(() => conversation, () => { log = []; expanded.clear(); inlineEdit.cancel('imperative'); });
	// the context view: what the model no longer reads stays in the transcript, folded and dimmed
	const view = $derived(contextView(rows, plan));
	const outside = (r: AgentRow) => view.outside.has(r.id);
	const superseded = (r: AgentRow) => view.superseded.has(r.id);
	const ORIGIN = {
		manual: 'you asked for it',
		requested: 'the assistant asked for it',
		automatic: 'the context was full'
	} as const;
	const dividers = $derived(modelDividers(rows));
	const approval_cards = $derived.by(() => {
		const approvals = new Set<string>(), cards = new Set<string>();
		for (const row of rows) {
			const approval = row.tool?.approval;
			if (approval === undefined || approvals.has(approval)) continue;
			approvals.add(approval);
			cards.add(row.id);
		}
		return cards;
	});
	/** A cut reply the turn did not continue (stopped, or its process died) is interrupted. */
	const interrupted = (r: AgentRow) => r.tag === 'cut' && status !== 'running';
	// Detached, the reader keeps their place: the bottom-origin port holds its distance from the tail, so whatever arrives
	// or grows below (a reply, its stream, a row's measured height) would push the rows in view up. The first row in view holds.
	let held: { readonly el: Element; readonly top: number } | null = null;
	function hold(own: HTMLElement): void {
		const edge = own.getBoundingClientRect().top;
		const el = [...(own.querySelector('ol')?.children ?? [])].find((child) => {
			if (child.hasAttribute('data-spacer')) return false;
			const box = child.getBoundingClientRect();
			return box.height > 0 && box.bottom > edge;
		});
		held = el === undefined ? null : { el, top: el.getBoundingClientRect().top };
	}
	function restore(): void {
		if (pinned || port === null || held === null || !held.el.isConnected) return;
		const by = held.el.getBoundingClientRect().top - held.top;
		if (by !== 0) port.scrollTop += by;
	}
	$effect(() => {
		void rows;
		untrack(restore);
	});
	// a resize is observed after layout and before paint: the place holds in the same frame, never a frame late
	const keep_place = (list: HTMLElement) => {
		const observer = new ResizeObserver(restore);
		observer.observe(list);
		return () => observer.disconnect();
	};

	function scrolled(): void {
		if (port === null) return;
		pinned = atTail(port);
		if (pinned) held = null;
		else hold(port);
		if (!pinned && port.scrollHeight - port.clientHeight + port.scrollTop < 240) load_older();
	}
	/** A row shown on its own: a person's message (including in-transcript steering messages), a confirmation card, a reply's text, a checkpoint or a verdict. */
	const shown = (r: AgentRow) =>
		// a bare `/compact` is the checkpoint's own line, not a message; scheduled messages live in the floating dock
		(r.role === 'user' &&
			r.report === undefined &&
			r.text !== '/compact' &&
			r.state !== 'scheduled' &&
			(!!r.text || (r.files?.length ?? 0) > 0)) ||
		((r.state === 'confirm' || r.state === 'approved') && r.call !== undefined) ||
		(r.role === 'assistant' && (!!r.text || r.question !== undefined)) ||
		(r.role === 'system' && (r.tag === 'compact' || r.tag === 'verdict') && !!r.text);
	// The work between chat messages folds into one group: tool calls, received sub-agent messages and reasoning
	// (a reply's own reasoning ahead of its text). A person's message, a reply's text or a card ends the group.
	// Spawning a sub-agent is a step; its detached work lives in the session rail. Rows behind the context boundary
	// stay dimmed.
	// For an administrator, each triaged batch closes with its decision: the newest `decision.made` naming a message decides
	// it, and the mark follows the batch's last message; `awaiting` is a decided reply not written yet.
	
	// Messages not for the agent (triage's `ignore`, or chatter) fold into one quiet block that carries its decision, so the
	// transcript stays message → work → reply, turn by turn.
	type Item =
		| { row: AgentRow }
		| { steps: [AgentRow, ...AgentRow[]] }
		| { decision: Decided; awaiting: boolean }
		| { ignored: [AgentRow, ...AgentRow[]]; decision?: Decided };
	const decided = $derived.by(() => {
		const by = new Map<string, Decided>();
		for (const event of log) {
			const d = decision_of(event.attributes);
			for (const p of d.state?.pending ?? [])
				if (p.id !== undefined && !by.has(p.id)) by.set(p.id, { event, d });
		}
		return by;
	});
	const items = $derived.by(() => {
		const closes = new Map<string, string>(); // event id → the batch's last message in the transcript
		for (const r of rows) {
			const x = decided.get(r.id);
			if (x !== undefined) closes.set(x.event.id, r.id);
		}
		const replied = rows.findLastIndex((r) => r.role === 'assistant' && !!r.text);
		return rows.reduce<Item[]>((out, row, index) => {
			const last = out.at(-1);
			if (
				row.tool !== undefined ||
				row.report !== undefined ||
				(row.role === 'assistant' && !!row.reasoning)
			) {
				if (last !== undefined && 'steps' in last) last.steps.push(row);
				else out.push({ steps: [row] });
			}
			const aside = row.role === 'user' && row.tag === 'ambient';
			if (aside && shown(row)) {
				if (last !== undefined && 'ignored' in last) last.ignored.push(row);
				else out.push({ ignored: [row] });
			} else if (row.tool === undefined && shown(row)) out.push({ row });
			const x = decided.get(row.id),
				block = out.at(-1);
			if (x === undefined || closes.get(x.event.id) !== row.id) return out;
			// the row is the record: an ambient row was not answered, so a `respond` decision naming it is stale (a
			// re-run after a restart) and must not leave a phantom "reply pending" for ever
			if (row.tag === 'ambient' && x.d.action !== 'ignore') return out;
			// a member's own conversation answers every message: only a channel thread shows its triage marks
			if (!thread) return out;
			if (block !== undefined && 'ignored' in block && x.d.action !== 'respond') block.decision = x;
			else out.push({ decision: x, awaiting: x.d.action === 'respond' && index > replied });
			return out;
		}, []);
	});
	// a long conversation windows its items (measured, keyed by their first row) inside the transcript's scroll port
	const itemKey = (i: number) => {
		const it = items[i];
		if (it === undefined) throw new RangeError('Transcript item index is outside its measured range.');
		return 'row' in it
			? it.row.id
			: 'steps' in it
				? `steps:${it.steps[0].id}`
				: 'ignored' in it
					? `ignored:${it.ignored[0].id}`
					: `decision:${it.decision.event.id}`;
	};
	const turns = virtual_list({ count: () => items.length, key: itemKey, estimate: 56, tail: () => pinned });
	/** On a channel thread, each reply's inputs: the messages its turn took since its previous reply. */
	const replying = $derived.by(() => {
		const by = new Map<string, AgentRow[]>();
		if (!thread) return by;
		const open = new Map<string, AgentRow[]>();
		for (const r of rows) {
			if (r.turn === undefined) continue;
			if (r.role === 'user' && r.tag !== 'ambient')
				open.set(r.turn, [...(open.get(r.turn) ?? []), r]);
			else if (r.role === 'assistant' && !!r.text && (open.get(r.turn)?.length ?? 0) > 0) {
				const inputs = open.get(r.turn);
				if (inputs !== undefined) by.set(r.id, inputs);
				open.delete(r.turn);
			}
		}
		return by;
	});
	const said = (r: AgentRow) => `${r.author ? `${r.author}: ` : ''}${r.text ?? ''}`;
	/** A step still being written: a running call, or reasoning whose reply is still streaming. */
	const active = (s: AgentRow) => s.tool?.running === true || s.state === 'streaming';
	/** The group's wall time: its first step's start to its last step's end (a call's `ms`), whole seconds, as `4m 22s`. */
	function worked(steps: readonly AgentRow[]): string | null {
		const first = steps[0]?.at,
			last = steps.at(-1);
		if (first === undefined || last === undefined || last.at === undefined) return null;
		const { days, hours, minutes, seconds } = Duration.parts(
			Duration.seconds(
				Math.max(1, Math.round((Date.parse(last.at) + (last.tool?.ms ?? 0) - Date.parse(first)) / 1000))
			)
		);
		return new Intl.DurationFormat(undefined, { style: 'narrow' }).format({ days, hours, minutes, seconds });
	}
	// A sent message with nothing after it yet: one working line, the height of the step group that takes its place, so
	// the transcript never jumps as the message moves through local send → classifier (pending) → queued → running.
	const pendingTail = $derived.by(() => {
		const last = items.at(-1);
		return (
			last !== undefined &&
			'row' in last &&
			last.row.role === 'user' &&
			last.row.state === 'pending' &&
			!isSteering(last.row)
		);
	});
	const quiet = $derived.by(() => {
		const last = items.at(-1);
		if (
			last === undefined ||
			!('row' in last) ||
			last.row.role !== 'user' ||
			last.row.state === 'pending' ||
			isSteering(last.row)
		)
			return false;
		return status === 'running' || last.row.state === 'queued' || last.row.id.startsWith('local:');
	});
	let since = $state<number | null>(null),
		now = $state(Date.now());
	watch(
		() => quiet,
		(q) => {
			if (!q) return void (since = null);
			since = now = Date.now();
			return everySecond((at) => (now = at));
		}
	);
	const thinking = $derived(since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000)));
	/** A sent message's text, copied from the actions under it. */
	let copiedMessage = $state<string | null>(null);
	const msgClipboard = create_clipboard({ text: '' });
	function copyMessage(row: AgentRow): void {
		dispatch(
			Effect.tryPromise({
				try: async () => {
					const ok = await msgClipboard.copy(row.text ?? '');
					if (!ok) throw new Error('copy failed');
				},
				catch: (cause) =>
					new AgentPanelFailed({ message: t('The text could not be copied.'), cause })
			}).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						copiedMessage = row.id;
					})
				),
				Effect.andThen(Effect.sleep('1500 millis')),
				Effect.ensuring(
					Effect.sync(() => {
						if (copiedMessage === row.id) copiedMessage = null;
					})
				)
			)
		);
	}
	/** When a message was sent: "Just now" for a minute, then its time of day, or its date before today. */
	function sentAt(at: string): string {
		const sent = new Date(at);
		if (Date.now() - sent.getTime() < 60_000) return t('Just now');
		return sent.toDateString() === new Date().toDateString()
			? sent.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
			: sent.toLocaleDateString([], { month: 'short', day: 'numeric' });
	}
	/** Each code block of a reply gets a copy button (the Markdown renders plain `pre`; this re-adds it after each render). */
	function copyable(el: HTMLElement): () => void {
		const add = () => {
			for (const pre of el.querySelectorAll('pre')) {
				if (pre.querySelector('[data-copy]') !== null) continue;
				pre.classList.add('relative', 'group/code');
				const b = Object.assign(document.createElement('button'), {
					type: 'button',
					textContent: t('Copy')
				});
				b.dataset['copy'] = '';
				b.className =
					'absolute top-1.5 right-1.5 rounded-md bg-background/80 px-1.5 py-0.5 text-xs text-muted-foreground opacity-0 transition-opacity group-hover/code:opacity-100 focus-visible:opacity-100 hover:text-foreground';
				b.onclick = () => {
					const text = pre.querySelector('code')?.textContent ?? '';
					dispatch(
						Effect.tryPromise({
							try: async () => {
								const ok = await msgClipboard.copy(text);
								if (!ok) throw new Error('copy failed');
							},
							catch: (cause) =>
								new AgentPanelFailed({ message: t('The text could not be copied.'), cause })
						}).pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									b.textContent = t('Copied');
								})
							),
							Effect.andThen(Effect.sleep('1500 millis')),
							Effect.ensuring(
								Effect.sync(() => {
									b.textContent = t('Copy');
								})
							)
						)
					);
				};
				pre.append(b);
			}
		};
		add();
		let frame = 0;
		const schedule = () => {
			if (frame === 0)
				frame = requestAnimationFrame(() => {
					frame = 0;
					add();
				});
		};
		const watcher = new MutationObserver(schedule);
		watcher.observe(el, { childList: true, subtree: true });
		return () => {
			cancelAnimationFrame(frame);
			watcher.disconnect();
		};
	}

</script>

{#snippet attachments(row: AgentRow)}
	{#if (row.files?.length ?? 0) > 0}<Attachments files={row.files ?? []} file_href={file_href} {t} />{/if}
{/snippet}
					<!-- the scroll port spans the panel; overflow-anchor stays none so expanding disclosures never jump under the cursor -->
					<Scroll
						name={t('Conversation transcript')}
						axis="both"
						size="fill"
						fade={false}
						bind:ref={port}
						onscroll={scrolled}
						class="flex h-auto min-h-0 w-full flex-1 flex-col-reverse overflow-auto overscroll-contain"
						style="overflow-anchor: none"
						data-agent-transcript
					>
					<ol
						class="min-h-full w-full shrink-0 space-y-4 agent-transcript text-sm leading-6 pointer-coarse:space-y-2 {has_top_plan
							? 'pt-14'
							: 'pt-4'}"
						style:padding-bottom={dock_height > 0 ? `${dock_height + 24}px` : '1.5rem'}
						aria-live="polite"
						{@attach keep_place}
					>
						{#if conversation === null && rows.length === 0 && status !== 'running' && sent === null}
							<li
								class="flex min-h-[min(45dvh,25rem)] flex-col items-center justify-center gap-2 text-center"
								data-agent-empty
							>
								<NorbiusStrip size={48} label={t('Norbius')} />
								<h2 class="text-xl font-medium tracking-tight text-balance">{t('What would you like to work on?')}</h2>
								<p class="max-w-xs text-sm text-balance text-muted-foreground">{t('Ask a question, attach a file or type @ to reference a record.')}</p>
							</li>
						{/if}
						{#if conversation !== null && rows.length === 0 && load_failed}
							<li
								class="flex min-h-56 flex-col items-center justify-center gap-3 text-center"
								data-agent-error
								role="alert"
							>
								<p class="max-w-sm text-sm text-destructive">
									{t('The conversation could not load.')}
								</p>
								<Button variant="outline" onclick={on_retry}
									>{t('Retry')}</Button
								>
							</li>
						{/if}
						{#if before !== null}
							<li class="flex justify-center" data-older>
								<button
									type="button"
									class="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-60"
									disabled={loading_older}
									onclick={load_older}
									>{loading_older ? t('Loading…') : t('Earlier messages')}</button
								>
							</li>
						{/if}
						{#if turns.on}<li
								aria-hidden="true"
								data-spacer
								style="height:{turns.before}px"
								{@attach turns.anchor}
							></li>{/if}
						{#each turns.slice(items) as item, j (itemKey(turns.start + j))}
							{@const at = turns.start + j}
							{#if 'steps' in item}
								<!-- the work between two messages: show one current action, mount details only on request -->
								{@const working =
									status === 'running' && (at === items.length - 1 || item.steps.some(active))}
								{@const took = worked(item.steps)}
								{@const failures = failedVerbs(item.steps)}
								<!-- what it did: its reasoning opens with the steps but is no step of its own -->
								{@const calls = item.steps.filter((step) => step.tool !== undefined).length}
								{@const key = itemKey(at)}
								{@const open = expanded.has(key)}
								{@const deliverables = item.steps.flatMap((st) =>
									st.tool?.name === 'browser' || st.tool?.studio === 'preview'
										? []
										: (st.files ?? [])
								)}
								<li
									{@attach turns.measure(itemKey(at))}
									data-role="steps"
									data-outside-context={item.steps.every(outside) || undefined}
									data-failed={failures.length > 0 || undefined}
								>
									<details
										class="group/work min-w-0 w-full"
										{open}
										ontoggle={(event) => event.currentTarget.open ? expanded.add(key) : expanded.delete(key)}
									>
										<summary
											class="inline-flex min-h-7 w-fit max-w-full pointer-coarse:min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-md -ml-1 px-1 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden"
											data-working={working || undefined}
										>
											{#if working}
												<span class="size-1.5 shrink-0 rounded-full bg-brand animate-pulse motion-reduce:animate-none"></span>
												<span class="agent-shimmer min-w-0 truncate font-medium">{doingOf(item.steps, t)}</span>
											{:else}
												<span class="shrink-0 font-medium tabular-nums">{t('Worked for')} {took ?? ''}</span>
											{/if}
											{#if calls > 0}
												<span class="shrink-0 opacity-70 tabular-nums">· {`${calls} ${t(calls === 1 ? 'step' : 'steps')}`}</span>
											{/if}
											{#if failures.length > 0}{@const named = `${failures.length} ${t(failures.length === 1 ? 'step failed' : 'steps failed')}: ${failures.map(t).join(', ')}`}<span
													class="inline-flex min-w-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0 text-[11px] font-medium text-destructive"
													aria-label={named}
													title={named}
													data-failed-steps
													><Icon
														name="lucide:circle-alert"
														class="size-3 shrink-0"
													/><span class="truncate">{failures.length} {t('failed')}</span></span
												>{/if}
											<Icon
												name="lucide:chevron-right"
												class="size-3 shrink-0 opacity-60 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/work:rotate-90 motion-reduce:transition-none"
											/>
										</summary>
										{#if open}<Steps {ctx} steps={item.steps} {t} {working} {file_href} opened={expanded} {on_open_subagent} />{/if}
									</details>
									{#each item.steps.filter((step) => !read_only && approval_cards.has(step.id)) as st (st.id)}
										<!-- a live change the host holds for the person: at the call that asked for it -->
										<div class="my-2">
										{#key st.tool?.approval}<StudioApproval {api} {studio} step={st} {t} {zone} />{/key}
										</div>
									{/each}
									{#if deliverables.length > 0}
										<!-- deliverable documents/downloads stay outside the fold; browser/preview screenshots live inside their step -->
										<Attachments files={deliverables} file_href={file_href} {t} />
									{/if}
								</li>
							{:else if 'ignored' in item}
								{@const dec = item.decision}
								{@const n = item.ignored.length}
								<!-- messages not for the agent: one quiet block, collapsed to its count and last message, opening to each sender and text -->
								<li
									{@attach turns.measure(itemKey(at))}
									data-role="ignored"
									data-decision={dec?.event.id}
									data-action={dec?.d.action}
									class="ml-auto flex w-fit max-w-[85%] items-start gap-1.5 rounded-md border border-dashed border-border/80 px-3 py-2 text-xs text-muted-foreground"
								>
									<details class="group/aside min-w-0" data-aside>
										<summary
											class="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden"
										>
											<Icon name="lucide:message-circle-off" class="size-3.5 shrink-0" /><span
												class="shrink-0 font-medium"
												data-aside-count
												>{`${n} ${t(n === 1 ? 'message not for the assistant' : 'messages not for the assistant')}`}</span
											><span class="truncate opacity-70 group-open/aside:hidden" data-aside-last
												>{said(item.ignored.at(-1) ?? item.ignored[0])}</span
											><Icon
												name="lucide:chevron-right"
												class="size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/aside:rotate-90 motion-reduce:transition-none"
											/>
										</summary>
										<ul class="mt-1 space-y-1">
											{#each item.ignored as r (r.id)}
												<li
													class="break-words whitespace-pre-wrap"
													data-role="user"
													data-triage="ambient"
												>
													<span class="opacity-70">{r.author ?? ''}{r.author ? ': ' : ''}</span
													><span data-text>{r.text}</span>{@render attachments(r)}
												</li>
											{/each}
										</ul>
										{#if dec !== undefined && expanded.has(dec.event.id)}<Decisions decision={dec} {t} />{/if}
									</details>
									{#if dec !== undefined}<DecisionToggle decision={dec} cls="ml-auto shrink-0" opened={expanded} {t} />{/if}
								</li>
							{:else if 'decision' in item}
								{@const { event } = item.decision}
								<!-- the decider's call on the message above: a small mark under it, opening to the matrix it answered -->
								<li
									{@attach turns.measure(itemKey(at))}
									data-role="decision"
									data-decision={event.id}
									data-action={item.decision.d.action}
									data-awaiting={item.awaiting || undefined}
								>
									<div class="flex items-center justify-end gap-2 text-xs text-muted-foreground">
										{#if item.awaiting}<span class="agent-shimmer" data-reply-pending
												>{t('reply pending')}</span
											>{/if}
										<DecisionToggle decision={item.decision} cls="" opened={expanded} {t} />
									</div>
									{#if expanded.has(event.id)}<Decisions decision={item.decision} {t} />{/if}
								</li>
							{:else}
								{@const { row } = item}
								{#if row.role === 'user'}
									{@const steering = isSteering(row)}
									{@const local = row.id.startsWith('local:')}
									{@const classifying = row.state === 'pending' || (local && !steering)}
									{@const editing = inlineEdit.is_editing(row.id)}
									{@const queueIdx = steering ? queued.findIndex((q) => q.id === row.id) : -1}
									<!-- OpenCode-style in-transcript steering & classifier state with identical height (0px shift across local → pending → consumed) -->
									<li
										{@attach turns.measure(itemKey(at))}
										class="group/msg ml-auto flex w-fit max-w-[85%] flex-col items-end gap-1"
										class:w-full={editing}
										class:opacity-50={superseded(row)}
										class:opacity-60={!superseded(row) && row.tag === 'ambient'}
										class:opacity-80={steering && local}
										data-role="user"
										data-agent-queue={steering ? '' : undefined}
										data-queued={steering ? row.id : undefined}
										data-steering={steering ? '' : undefined}
										data-outside-context={outside(row) || undefined}
										data-superseded={superseded(row) || undefined}
										data-pending={row.state === 'pending' || undefined}
										aria-busy={(steering || classifying) && local ? true : undefined}
									>
										{#if editing}
											<div
												class="w-full max-w-xl rounded-xl border border-brand/50 bg-popover p-2.5 shadow-xs"
												data-inline-editor={row.id}
											>
												<textarea
													{@attach inlineEdit.input}
													{...inlineEditInputAttrs()}
													rows={2}
													aria-label={t('Edit message')}
													class="w-full resize-none bg-transparent text-sm leading-relaxed text-foreground outline-none"
												></textarea>
												<div class="mt-2 flex items-center justify-end gap-1.5 border-t border-border/60 pt-2">
													<Button
														type="button"
														variant="ghost"
														class="h-7 px-2 text-xs"
														onclick={() => inlineEdit.cancel('imperative')}
													>
														{t('Cancel')}
													</Button>
													<Button
														type="button"
														class="h-7 px-2.5 text-xs"
														disabled={revision_pending || inlineEdit.draft.trim() === ''}
														onclick={() => inlineEdit.commit('imperative')}
													>
														{t('Save')}
													</Button>
												</div>
											</div>
										{:else}
											<div
												class="min-w-0 max-w-full rounded-2xl border px-3.5 py-2 break-words transition-colors {steering || classifying
													? 'border-dashed border-brand/55 bg-brand-muted/35'
													: 'border-transparent bg-muted'}"
												class:line-through={superseded(row)}
											>
												<!-- a person's message and an automation's prompt are Markdown: fences render as code blocks; a person's newlines stay line breaks -->
												{#if row.text}<div
														{@attach copyable}
														class="agent-reply whitespace-normal"
														data-text
													>
														<ReadonlyMarkdown
															value={row.text}
															breaks={!automation}
															class="pointer-coarse:text-base pointer-coarse:leading-6 prose-pre:bg-background prose-pre:text-foreground"
														/>
													</div>{/if}{@render attachments(
													row
												)}
											</div>
										{/if}
										<!-- one fixed-height line whatever the message's state: steering, reading, or consumed (hover/focus reveal) -->
										<div
											class="flex h-7 items-center gap-0.5 text-xs text-muted-foreground pointer-coarse:h-11 {row.state === 'consumed' && !editing
												? 'opacity-0 transition-opacity duration-100 group-hover/msg:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100'
												: ''}"
											data-message-actions
										>
											{#if steering && !editing}
												<span
													class="mr-1 inline-flex items-center gap-1.5 rounded-full border border-brand/35 bg-brand-muted/60 px-2 py-0 text-[11px] font-medium text-brand-text"
													role="status"
												>
													<span class="size-1.5 shrink-0 rounded-full bg-brand animate-pulse motion-reduce:animate-none"></span>
													{local ? t('Sending…') : t('Steering · next step')}
												</span>
												{#if !local && queued.length > 1 && on_move !== undefined && queueIdx >= 0}
													<Button
														type="button"
														variant="ghost"
														size="icon"
														class="size-6 pointer-coarse:size-9"
														aria-label={t('Move up')}
														title={t('Move up')}
														disabled={queueIdx === 0}
														onclick={() => on_move(queueIdx, queueIdx - 1)}
													>
														<Icon name="lucide:arrow-up" class="size-3.5" />
													</Button>
													{#if !touch.current}
														<Button
															type="button"
															variant="ghost"
															size="icon"
															class="size-6"
															aria-label={t('Move down')}
															title={t('Move down')}
															disabled={queueIdx === queued.length - 1}
															onclick={() => on_move(queueIdx, queueIdx + 1)}
														>
															<Icon name="lucide:arrow-down" class="size-3.5" />
														</Button>
													{/if}
												{/if}
												{#if !local && writable}
													<Button
														type="button"
														variant="ghost"
														size="icon"
														class="size-6 pointer-coarse:size-9"
														aria-label={t('Edit')}
														title={t('Edit')}
														onclick={() => inlineEdit.begin(row.id, 'imperative', row.text ?? '')}
													>
														<Icon name="lucide:pencil" class="size-3.5" />
													</Button>
												{/if}
												<Button
													type="button"
													variant="ghost"
													size="icon"
													class="size-6 pointer-coarse:size-9"
													aria-label={t('Remove')}
													title={t('Remove')}
													onclick={() => (local ? on_cancel_local?.(row) : on_dequeue?.(row))}
												>
													<Icon name="lucide:x" class="size-3.5" />
												</Button>
											{:else if row.state === 'pending' || (local && !steering)}
												<span
													class="mr-1 inline-flex items-center gap-1.5 rounded-full border border-brand/35 bg-brand-muted/60 px-2 py-0 text-[11px] font-medium text-brand-text"
													data-triage={row.state === 'pending' ? 'waiting' : undefined}
													data-role={row.state === 'pending' && row.id === lastPending ? 'waiting' : undefined}
													role="status"
												>
													<span class="size-1.5 shrink-0 rounded-full bg-brand animate-pulse motion-reduce:animate-none"></span>
													{row.state === 'pending' ? t('reading…') : t('Sending…')}
												</span>
												{#if row.state === 'pending' && writable && row.id === lastPending}<Button
														variant="ghost"
														class="h-6 px-1.5 text-xs"
														onclick={respond_now}>{t('Respond now')}</Button
													>{/if}
											{:else if row.state === 'consumed' && !editing}
												{#if row.at !== undefined}<time
														class="mr-1"
														datetime={row.at}
														title={date_time(row.at)}>{sentAt(row.at)}</time
													>{/if}
												{#if superseded(row)}<span class="mr-1 text-muted-foreground">{t('Replaced by an edit')}</span>
												{:else if row.supersedes !== undefined}<span class="mr-1 text-muted-foreground">{t('Edited')}</span>{/if}
												{#if touch.current && writable && revisable(row)}
													<RowMenu {ctx} actions={[
														...((row.text ?? '') === '' ? [] : [{ label: t('Copy'), run: () => copyMessage(row) }]),
														...(superseded(row) ? [] : [{ label: t('Edit message'), run: () => inlineEdit.begin(row.id, 'imperative', row.text ?? '') }]),
														...(restart.pending || revision_pending ? [] : [{ label: t('Restart in a new chat from this message'), run: () => on_restart(row) }])
													]} />
												{:else}
													{#if !thread && (row.text ?? '') !== ''}<Button
															variant="ghost"
															size="icon"
															class="size-6"
															aria-label={t('Copy')}
															title={copiedMessage === row.id ? t('Copied') : t('Copy')}
															onclick={() => copyMessage(row)}
															><Icon
																name={copiedMessage === row.id ? 'lucide:check' : 'lucide:copy'}
																class="size-3.5"
															/></Button
														>{/if}
													{#if writable && revisable(row) && !superseded(row)}<Button
															variant="ghost"
															size="icon"
															class="size-6"
															aria-label={t('Edit message')}
															title={t('Edit message')}
															onclick={() => inlineEdit.begin(row.id, 'imperative', row.text ?? '')}
															><Icon name="lucide:pencil" class="size-3.5" /></Button
														>{/if}
													{#if writable && revisable(row)}<Button
														variant="ghost" size="icon" class="size-7 pointer-coarse:size-11"
														aria-label={t('Restart in a new chat from this message')} title={t('Restart in a new chat from this message')}
														disabled={restart.pending || revision_pending}
														onclick={() => on_restart(row)}
													><Icon name={restart.pending && restart.from === row.id ? 'lucide:loader-circle' : 'lucide:git-branch'} class="size-3.5 {restart.pending && restart.from === row.id ? 'animate-spin motion-reduce:animate-none' : ''}" /></Button>{/if}
												{/if}
											{/if}
										</div>
										{#if restart.from === row.id && restart.error !== null}<p role="alert" class="max-w-full text-xs text-destructive">{restart.error}</p>{/if}
									</li>
								{:else if !writable && row.call}
									<li class="rounded-md border border-border/70 bg-background p-3" {@attach turns.measure(itemKey(at))}>
										<p class="text-sm font-medium">{row.call.name}</p>
										<StructuredData {ctx} value={row.call.input} name={t('Input')} />
									</li>
								{:else if writable && (row.state === 'confirm' || row.state === 'approved') && row.call?.name === 'connect'}
									<li
										{@attach turns.measure(itemKey(at))}
										class="rounded-xl border border-border bg-popover p-3.5 shadow-xs"
										data-role="connect"
									>
										<ConnectCard
											{api}
											input={row.call.input}
											busy={answering.has(row.id) || row.state === 'approved'}
											problem={confirmFailed.get(row.id) ?? null}
											answer={(done) => confirm(row, done)}
											{t}
											{integration_ui}
											{locale}
										/>
									</li>
								{:else if writable && (row.state === 'confirm' || row.state === 'approved') && row.call}
									{@const call = row.call}
									{@const approved = row.state === 'approved'}
									{@const busy = answering.has(row.id) || approved}
									<!-- Flat single-surface approval card: header actions + hairline-divided details (zero card-in-card). -->
									<li
										{@attach turns.measure(itemKey(at))}
										class="overflow-hidden rounded-xl border border-border bg-popover"
										data-role="confirm"
									>
										<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
											<p class="text-xs font-medium text-foreground">
												{approved ? t('Approved') : t('Allow Norbius to do this?')}
											</p>
											<Inline gap="xs" align="center">
												{#if !busy}
													{@const scopeLabel = scopeWords(call.scope, t)}
													<Button
														variant="ghost"
														class="h-7 px-2 text-xs"
														onclick={() => confirm(row, false)}>{t('Decline')}</Button
													>
													{#if call.scope === undefined || sessionScoped(call.scope)}
														<Button
															variant="outline"
															class="h-7 px-2.5 text-xs"
															title={scopeLabel !== '' ? t('Allow {scope} for this session').replace('{scope}', scopeLabel) : undefined}
															onclick={() => confirm(row, true, true)}>{t('Allow similar')}</Button
														>
													{/if}
													<Button
														class="h-7 px-2.5 text-xs"
														onclick={() => confirm(row, true)}>{t('Approve')}</Button
													>
												{/if}
												{#if busy}<span class="text-xs text-muted-foreground" role="status"
														>{approved ? t('Working on it… you can keep using the app.') : t('Saving…')}</span
													>{/if}
											</Inline>
										</div>
										{#if (call.pre_trace?.length ?? 0) > 0}
											{@const preRail = collapseScriptTrace(call.pre_trace ?? [])}
											<div
												class="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 bg-muted/25 px-3 py-1.5 text-micro text-muted-foreground"
												data-confirm-pre-trace
											>
												<span class="shrink-0 font-medium text-foreground/80">{t('Before pausing')}:</span>
												{#each preRail as step, idx (step.key)}
													{#if idx > 0}<span aria-hidden="true" class="opacity-50">→</span>{/if}
													<span class="truncate">
														{t(step.verb)}{step.target ? ` ${step.target}` : ''}{step.count > 1 ? ` ×${step.count}` : ''}
													</span>
												{/each}
											</div>
										{/if}
										<div class="border-t border-border/70">
											{#if call.name === 'act'}
												<ActInput {ctx} input={call.input} {t} flat />
											{:else if call.name === 'memory'}
												<ul class="divide-y divide-border/60" data-confirm-memory>
													{#each memoryNotes(call.input) as note (`${note.scope}:${note.title}`)}
														<li class="space-y-0.5 px-3 py-2 text-xs">
															<p class="text-muted-foreground">
																{t(
																	note.text === undefined
																		? note.scope === 'workspace' ? 'Remove from the workspace’s memory' : 'Remove from your memory'
																		: note.scope === 'workspace' ? 'Save to the workspace’s memory' : 'Save to your memory'
																)}
															</p>
															<p class="font-medium text-foreground wrap-anywhere">{note.title}</p>
															{#if note.text !== undefined}<p class="whitespace-pre-wrap text-foreground wrap-anywhere">{note.text}</p>{/if}
														</li>
													{/each}
												</ul>
											{:else if call.name === 'http' && typeof call.input === 'object' && call.input !== null && !Array.isArray(call.input)}
												{@const req = call.input as Record<string, unknown>}
												<div class="space-y-1.5 px-3 py-2 text-xs" data-confirm-http>
													<div class="flex min-w-0 items-center gap-2 font-mono">
														<Badge variant="outline" class="shrink-0">{String(req['method'] ?? 'POST')}</Badge>
														<span class="min-w-0 truncate text-foreground" title={String(req['url'] ?? '')}>{String(req['url'] ?? '')}</span>
													</div>
													{#if req['body'] !== undefined || req['headers'] !== undefined}
														<details class="group/details text-xs text-muted-foreground">
															<summary class="flex cursor-pointer list-none items-center gap-1.5 py-0.5 hover:text-foreground [&::-webkit-details-marker]:hidden">
																<Icon name="lucide:chevron-right" class="size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/details:rotate-90 motion-reduce:transition-none" />
																<span>{t('Request details')}</span>
															</summary>
															<div class="mt-1 max-h-48 min-w-0 overflow-auto">
																<StructuredData {ctx} value={call.input} name={t('HTTP Request')} frame={false} />
															</div>
														</details>
													{/if}
												</div>
											{:else}
												<div class="grid gap-1.5 px-3 py-2 text-xs">
													<div class="flex items-center gap-1.5 text-muted-foreground">
														<Icon name="lucide:zap" class="size-3.5 shrink-0" />
														<span class="font-medium text-foreground">{scopeWords(call.scope, t) || call.name}</span>
														<span class="font-mono text-tiny opacity-70">{call.name}</span>
													</div>
													<ResultView value={call.input} {t} />
												</div>
											{/if}
										</div>
										{#if confirmFailed.has(row.id)}<p
												class="border-t border-border/70 px-3 py-2 text-xs text-destructive"
												role="alert"
											>
												{confirmFailed.get(row.id)}
											</p>{/if}
									</li>
								{:else if row.role === 'assistant' && row.question !== undefined && conversation !== null}
									<li {@attach turns.measure(itemKey(at))} data-role="question">
										<Question {api} {conversation} id={row.id} question={row.question} answered={row.answered === true || rows.some((answer) => answer.answer_to === row.id && answer.state !== 'cancelled')} pending={pending_question?.id === row.id} active={writable && status !== 'running' && pending_question?.id === row.id} {t} />
									</li>
								{:else if row.role === 'assistant' && row.text}
									{@const model = dividers.get(row.id)}
									{@const reply_inputs = replying.get(row.id)}
									<!-- a reply is plain flowing Markdown, no bubble; while it is written its text grows patch by patch behind a caret -->
									<li
										{@attach turns.measure(itemKey(at))}
										data-role="assistant"
										data-outside-context={outside(row) || undefined}
										data-streaming={row.state === 'streaming' || undefined}
									>
										{#if model !== undefined}<p
												class="mb-3 flex items-center gap-2 text-xs text-muted-foreground"
												data-model-divider={model}
											>
												<span class="h-px flex-1 bg-border"></span><Icon
													name="lucide:cpu"
													class="size-3.5 shrink-0"
												/><span>{t('Switched to')} {model_label(model)}</span><span
													class="h-px flex-1 bg-border"
												></span>
											</p>{/if}
										{#if reply_inputs !== undefined}<p
												class="mb-1 truncate text-xs text-muted-foreground"
												data-replying-to
											>
												{t('Replying to')}: {reply_inputs.map(said).join(' · ')}
											</p>{/if}
										<div {@attach copyable} class="agent-reply">
											<ReadonlyMarkdown
												value={row.text}
												class="pointer-coarse:text-base pointer-coarse:leading-6 prose-pre:bg-muted prose-pre:text-foreground"
											/>
										</div>
										{#if interrupted(row)}<Badge variant="outline" class="mt-1.5 gap-1 font-normal" data-interrupted
												><Icon name="lucide:circle-pause" class="size-3 shrink-0" />{t('Interrupted')}</Badge
											>{/if}
										{#if row.detail}<p class="text-xs text-muted-foreground wrap-anywhere" data-detail>
												{row.detail}
											</p>{/if}
										{#each (row.receipts ?? []).filter((r) => r.outcome === 'pending_approval') as r, i (i)}
											<p class="mt-1 flex items-center gap-1.5 font-mono text-micro text-muted-foreground" data-receipt>
												<span class="size-1.5 shrink-0 rounded-full bg-brand"></span>
												<span>{t('Awaiting approval')}: {r.callable}</span>
											</p>
										{/each}
									</li>
								{:else if row.role === 'system'}
									<li {@attach turns.measure(itemKey(at))} data-role="note" data-tag={row.tag}>
										{#if row.tag === 'compact'}
											<!-- a checkpoint is one line across the transcript, Codex's: what came before is summarized (and dimmed);
											it opens to the summary the agent continues from -->
											<details class="group/cp">
												<summary
													class="flex cursor-pointer list-none items-center gap-2.5 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"
													data-compaction={row.compact?.origin}
												>
													<span class="h-px flex-1 bg-border"></span>
													<span class="inline-flex items-center gap-1.5 rounded-full border border-border bg-popover px-2.5 py-0.5 font-mono text-[11px]">
														<Icon name="lucide:shrink" class="size-3 shrink-0" />
														<span>{t('Context compacted')}</span>
														{#if row.compact !== undefined}<span class="opacity-70"
																>· {t(ORIGIN[row.compact.origin])}</span
															>{/if}
													</span>
													<span class="h-px flex-1 bg-border"></span>
												</summary>
												<div class="mt-2 rounded-xl border border-border bg-popover p-3.5 text-sm">
													<ReadonlyMarkdown value={checkpointSections(row.text ?? '')} />
												</div>
											</details>
										{:else}
											<details class="rounded-xl border border-border bg-popover px-3 py-2 text-xs text-muted-foreground">
												<summary class="cursor-pointer">{row.text?.split('\n')[0]}</summary>
												<div class="mt-2"><ReadonlyMarkdown value={row.text ?? ''} /></div>
											</details>
										{/if}
									</li>
								{/if}
							{/if}
						{/each}
						{#if turns.after > 0}<li aria-hidden="true" data-spacer style="height:{turns.after}px"></li>{/if}
						{#if quiet || pendingTail}
							<li
								class="flex h-7 items-center gap-1.5 text-xs text-muted-foreground pointer-coarse:h-11 {pendingTail
									? 'invisible'
									: ''}"
								aria-hidden={pendingTail || undefined}
								data-role="thinking"
								data-thinking={quiet ? '' : undefined}
							>
								<span class="size-1.5 shrink-0 rounded-full bg-brand animate-pulse motion-reduce:animate-none"></span>
								<span class="agent-shimmer font-medium">{t('Working…')}</span>
								<span class="font-mono text-[11px] tabular-nums opacity-75">{thinking}s</span>
							</li>
						{/if}
					</ol>
					</Scroll>
					{#if has_top_plan}
						<div class="pointer-events-none absolute inset-x-0 top-0 z-10 h-10 bg-gradient-to-b from-card via-card/85 to-transparent" aria-hidden="true"></div>
					{/if}
					<div class="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-7 bg-gradient-to-t from-card via-card/85 to-transparent" aria-hidden="true"></div>
					{#if !pinned}
						<div
							class="pointer-events-none absolute bottom-3 left-1/2 z-20"
							style="transform: translate3d(-50%, -{dock_height}px, 0);"
						>
							<div transition:fly={{ y: 6, duration: motion_duration(140), easing: snappy_spring }}>
								<Button
									variant="secondary"
									class="pointer-events-auto rounded-full border shadow-deep"
									aria-label={t('Jump to latest')}
									onclick={() => latest()}
									data-latest
								>
									<Icon name="lucide:arrow-down" class="size-4" />{t('Latest')}</Button
								>
							</div>
						</div>
					{/if}
<style>
	.agent-transcript {
		padding-left: max(1rem, calc((100% - var(--agent-column-width)) / 2 + 1rem), env(safe-area-inset-left));
		padding-right: max(1rem, calc((100% - var(--agent-column-width)) / 2 + 1rem), env(safe-area-inset-right));
	}
	/* the active step's words: a light band sweeping across muted text (still under reduced motion) */
	.agent-shimmer {
		background: linear-gradient(
				90deg,
				var(--color-muted-foreground) 35%,
				var(--color-foreground) 50%,
				var(--color-muted-foreground) 65%
			)
			0 0 / 250% 100%;
		-webkit-background-clip: text;
		background-clip: text;
		color: transparent;
		animation: agent-shimmer 1.8s linear infinite;
	}
	@keyframes agent-shimmer {
		from {
			background-position: 100% 0;
		}
		to {
			background-position: -150% 0;
		}
	}
	/* what the model no longer reads (summarized, or before an executed plan) stays, dimmed */
	[data-outside-context] {
		opacity: 0.5;
	}
	/* a reply being written ends in a blinking caret */
	[data-streaming] .agent-reply :global([data-markdown] > :last-child::after) {
		content: '▍';
		margin-left: 0.1em;
		animation: agent-caret 1s steps(2) infinite;
	}
	@keyframes agent-caret {
		to {
			opacity: 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.agent-shimmer {
			animation: none;
			color: var(--color-muted-foreground);
		}
		[data-streaming] .agent-reply :global([data-markdown] > :last-child::after) {
			animation: none;
		}
	}
</style>
