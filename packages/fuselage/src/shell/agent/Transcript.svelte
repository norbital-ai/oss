<!--
	The conversation as its reader sees it, turn by turn, from its latest messages up. It follows its tail unless the reader
	scrolled up; then their place holds whatever arrives below.
-->
<script lang="ts">
	import { Badge, Button, Icon, StructuredData, virtual_list } from '@norbital-ai/ui';
	import { motion_duration, snappy_spring, watch } from '@norbital-ai/ui/behaviors';
	import { NorbiusStrip } from '@norbital-ai/ui/brand';
	import { fork } from '@norbital-ai/ui/effect';
	import { Scroll } from '@norbital-ai/ui/layout';
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { fly } from 'svelte/transition';
	import AgentCards from './AgentCards.svelte';
	import Aside from './Aside.svelte';
	import type { Chat } from './chat.svelte.ts';
	import { code_copy } from './code-copy.ts';
	import ConfirmCard from './ConfirmCard.svelte';
	import { Confirmations } from './confirmations.svelte.ts';
	import ConnectCard from './ConnectCard.svelte';
	import { decision_log } from './decision-log.svelte.ts';
	import Decisions from './Decisions.svelte';
	import DecisionToggle from './DecisionToggle.svelte';
	import { message_edit } from './message-edit.ts';
	import { is_local } from './outbox.svelte.ts';
	import Question from './Question.svelte';
	import ReplyText from './ReplyText.svelte';
	import Shimmer from './Shimmer.svelte';
	import type { SidePanel } from './side-panel.svelte.ts';
	import SystemNote from './SystemNote.svelte';
	import { keep_items, replying_to, transcript_items, type Item } from './transcript-items.ts';
	import UserMessage from './UserMessage.svelte';
	import { contextView, held_agents, modelDividers, waiting_question } from './view.ts';
	import WorkGroup from './WorkGroup.svelte';
	import WorkingLine from './WorkingLine.svelte';

	let {
		chat,
		side,
		port = $bindable(null),
		pinned = $bindable(true),
		dock_height = 0,
		has_top_plan = false
	}: {
		chat: Chat;
		side: SidePanel;
		port?: HTMLElement | null;
		pinned?: boolean;
		/** Height in px of the floating composer dock above the composer, used for bottom clearance & Latest pill offset. */
		dock_height?: number;
		/** Whether a floating current-plan strip is rendered over the top of the transcript. */
		has_top_plan?: boolean;
	} = $props();
	const { ctx, t } = $derived(chat.props);

	// svelte-ignore state_referenced_locally
	const edit = message_edit(chat),
		log = decision_log(chat),
		confirmations = new Confirmations(chat),
		copyable = code_copy(chat.acts, (key) => t(key));
	const { open, rows } = $derived(chat);
	/** Open decisions, tool rows and step groups. */
	const expanded = new SvelteSet<string>();
	watch(
		() => open.id,
		() => {
			expanded.clear();
			edit.cancel();
		}
	);

	let kept: readonly Item[] = [];
	const items = $derived((kept = keep_items(kept, transcript_items(rows, log.decided))));
	// a long conversation windows its items (measured, keyed by their first row) inside the transcript's scroll port
	const turns = virtual_list({
		count: () => items.length,
		key: (index) => {
			const item = items[index];
			if (item === undefined)
				throw new RangeError('Transcript item index is outside its measured range.');
			return item.key;
		},
		estimate: 56,
		tail: () => pinned
	});
	// the context view: what the model no longer reads stays in the transcript, folded and dimmed
	const view = $derived(contextView(rows, open.current?.plan));
	const dividers = $derived(modelDividers(rows));
	const replying = $derived(open.thread ? replying_to(rows) : undefined);
	const question = $derived(waiting_question(rows)?.id);
	const answered = $derived(
		new Set(
			rows.flatMap(({ answer_to, state }) =>
				answer_to === undefined || state === 'cancelled' ? [] : [answer_to]
			)
		)
	);
	const holding = $derived(open.writable ? held_agents(rows) : []);
	const last_pending = $derived(rows.findLast((row) => row.state === 'pending')?.id);
	/** The first call that asked for each approval carries its card. */
	const asking = $derived.by(() => {
		const calls = new Map<string, string>();
		for (const { id, tool } of open.writable ? rows : [])
			if (tool?.approval !== undefined && !calls.has(tool.approval)) calls.set(tool.approval, id);
		return new Set(calls.values());
	});
	/** Whether the transcript ends in a message with nothing after it yet, and that message is still being read or worked on. */
	const tail = $derived.by((): 'answered' | 'reading' | 'working' => {
		const last = items.at(-1);
		if (last?.kind !== 'message' || last.row.role !== 'user' || chat.steers(last.row))
			return 'answered';
		const { state } = last.row;
		if (state === 'pending') return 'reading';
		return open.status === 'running' || state === 'queued' || is_local(last.row)
			? 'working'
			: 'answered';
	});

	const atTail = (el: HTMLElement) => el.scrollTop >= -1;
	const load_older = () => open.load_earlier();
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
</script>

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
		style:--agent-top={has_top_plan ? '3.5rem' : '0px'}
		aria-live="polite"
		{@attach keep_place}
	>
		{#if rows.length === 0 && open.id === null}
			<li
				class="flex min-h-[min(45dvh,25rem)] flex-col items-center justify-center gap-2 text-center"
				data-agent-empty
			>
				<NorbiusStrip size={48} label={t('Norbius')} />
				<h2 class="text-xl font-medium tracking-tight text-balance">
					{t('What would you like to work on?')}
				</h2>
				<p class="max-w-xs text-sm text-balance text-muted-foreground">
					{t('Ask a question, attach a file or type @ to reference a record.')}
				</p>
			</li>
		{:else if rows.length === 0 && open.failed}
			<li
				class="flex min-h-56 flex-col items-center justify-center gap-3 text-center"
				data-agent-error
				role="alert"
			>
				<p class="max-w-sm text-sm text-destructive">{t('The conversation could not load.')}</p>
				<Button variant="outline" onclick={() => fork(open.retry())}>{t('Retry')}</Button>
			</li>
		{/if}
		{#if open.before !== null}
			<li class="flex justify-center" data-older>
				<button
					type="button"
					class="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-60"
					disabled={open.loading_earlier}
					onclick={load_older}
					>{open.loading_earlier ? t('Loading…') : t('Earlier messages')}</button
				>
			</li>
		{/if}
		{#if turns.on}<li
				aria-hidden="true"
				data-spacer
				style="height:{turns.before}px"
				{@attach turns.anchor}
			></li>{/if}
		{#each turns.slice(items) as item (item.key)}
			{@const measure = turns.measure(item.key)}
			{#if item.kind === 'work'}
				<WorkGroup
					{chat}
					{side}
					id={item.key}
					steps={item.steps}
					latest={item === items.at(-1)}
					outside={item.steps.every((step) => view.outside.has(step.id))}
					{asking}
					opened={expanded}
					{measure}
				/>
			{:else if item.kind === 'aside'}
				<Aside
					rows={item.rows}
					decision={item.decision}
					opened={expanded}
					file_href={chat.file_href}
					{measure}
					{t}
				/>
			{:else if item.kind === 'decision'}
				{@const { decision, awaiting } = item}
				<!-- the decider's call on the message above: a small mark under it, opening to the matrix it answered -->
				<li
					{@attach measure}
					data-role="decision"
					data-decision={decision.event.id}
					data-action={decision.d.action}
					data-awaiting={awaiting || undefined}
				>
					<div class="flex items-center justify-end gap-2 text-xs text-muted-foreground">
						{#if awaiting}<Shimmer data-reply-pending>{t('reply pending')}</Shimmer>{/if}
						<DecisionToggle {decision} opened={expanded} {t} />
					</div>
					{#if expanded.has(decision.event.id)}<Decisions {decision} {t} />{/if}
				</li>
			{:else}
				{@const { row } = item}
				{@const held = row.state === 'confirm' || row.state === 'approved' ? row.call : undefined}
				{#if row.role === 'user'}
					<UserMessage
						{chat}
						{row}
						{edit}
						superseded={view.superseded.has(row.id)}
						outside={view.outside.has(row.id)}
						last_pending={row.id === last_pending}
						{copyable}
						{measure}
					/>
				{:else if row.call !== undefined && !open.writable}
					<li class="rounded-md border border-border/70 bg-background p-3" {@attach measure}>
						<p class="text-sm font-medium">{row.call.name}</p>
						<StructuredData {ctx} value={row.call.input} name={t('Input')} />
					</li>
				{:else if held?.name === 'connect'}
					<li
						{@attach measure}
						class="rounded-xl border border-border bg-popover p-3.5 shadow-xs"
						data-role="connect"
					>
						<ConnectCard
							api={chat.props.api}
							input={held.input}
							busy={confirmations.busy(row)}
							problem={confirmations.problem(row)}
							answer={(done) => confirmations.answer(row, done)}
							{t}
							integration_ui={chat.props.fuselage.integration_ui}
							locale={chat.props.fuselage.locale}
						/>
					</li>
				{:else if held !== undefined}
					<li
						{@attach measure}
						class="overflow-clip rounded-xl border border-border bg-popover"
						data-role="confirm"
					>
						<ConfirmCard
							{ctx}
							call={held}
							approved={row.state === 'approved'}
							busy={confirmations.busy(row)}
							problem={confirmations.problem(row)}
							answer={(approve, approval) => confirmations.answer(row, approve, approval)}
							{t}
						/>
					</li>
				{:else if row.role === 'assistant' && row.question !== undefined && open.id !== null}
					{@const waiting = row.id === question}
					<li {@attach measure} data-role="question">
						<Question
							api={chat.props.api}
							conversation={open.id}
							id={row.id}
							question={row.question}
							answered={row.answered === true || answered.has(row.id)}
							pending={waiting}
							active={waiting && open.writable && open.status !== 'running'}
							{t}
						/>
					</li>
				{:else if row.role === 'assistant' && row.text}
					{@const model = dividers.get(row.id)}
					{@const answers = replying?.get(row.id)}
					<!-- a reply is plain flowing Markdown, no bubble; while it is written its text grows steadily behind a caret -->
					<li
						{@attach measure}
						data-role="assistant"
						data-outside-context={view.outside.has(row.id) || undefined}
						data-streaming={row.state === 'streaming' || undefined}
					>
						{#if model !== undefined}<p
								class="mb-3 flex items-center gap-2 text-xs text-muted-foreground"
								data-model-divider={model}
							>
								<span class="h-px flex-1 bg-border"></span><Icon
									name="lucide:cpu"
									class="size-3.5 shrink-0"
								/><span>{t('Switched to')} {chat.models.label(model)}</span><span
									class="h-px flex-1 bg-border"
								></span>
							</p>{/if}
						{#if answers !== undefined}<p
								class="mb-1 truncate text-xs text-muted-foreground"
								data-replying-to
							>
								{t('Replying to')}: {answers}
							</p>{/if}
						<div {@attach copyable} class="agent-reply">
							<ReplyText text={row.text} writing={row.state === 'streaming'} />
						</div>
						{#if row.tag === 'cut' && open.status !== 'running'}<Badge
								variant="outline"
								class="mt-1.5 gap-1 font-normal"
								data-interrupted
								><Icon name="lucide:circle-pause" class="size-3 shrink-0" />{t(
									'Interrupted'
								)}</Badge
							>{/if}
						{#if row.detail}<p class="text-xs text-muted-foreground wrap-anywhere" data-detail>
								{row.detail}
							</p>{/if}
						{#each (row.receipts ?? []).filter((r) => r.outcome === 'pending_approval') as r, i (i)}
							<p
								class="mt-1 flex items-center gap-1.5 font-mono text-micro text-muted-foreground"
								data-receipt
							>
								<span class="size-1.5 shrink-0 rounded-full bg-brand"></span>
								<span>{t('Awaiting approval')}: {r.callable}</span>
							</p>
						{/each}
					</li>
				{:else if row.role === 'system'}
					<li {@attach measure} data-role="note" data-tag={row.tag}><SystemNote {row} {t} /></li>
				{/if}
			{/if}
		{/each}
		{#if turns.after > 0}<li
				aria-hidden="true"
				data-spacer
				style="height:{turns.after}px"
			></li>{/if}
		{#each holding as id (id)}<li class="empty:hidden" data-role="agent-cards">
				<AgentCards {chat} {id} named />
			</li>{/each}
		{#if tail !== 'answered'}<WorkingLine working={tail === 'working'} {t} />{/if}
	</ol>
</Scroll>
{#if has_top_plan}
	<div
		class="pointer-events-none absolute inset-x-0 top-0 z-10 h-10 bg-gradient-to-b from-card via-card/85 to-transparent"
		aria-hidden="true"
	></div>
{/if}
<div
	class="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-7 bg-gradient-to-t from-card via-card/85 to-transparent"
	aria-hidden="true"
></div>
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
				onclick={() => open.latest()}
				data-latest
			>
				<Icon name="lucide:arrow-down" class="size-4" />{t('Latest')}</Button
			>
		</div>
	</div>
{/if}

<style>
	.agent-transcript {
		padding-left: max(
			1rem,
			calc((100% - var(--agent-column-width)) / 2 + 1rem),
			env(safe-area-inset-left)
		);
		padding-right: max(
			1rem,
			calc((100% - var(--agent-column-width)) / 2 + 1rem),
			env(safe-area-inset-right)
		);
	}
	/* what the model no longer reads (summarized, or before an executed plan) stays, dimmed */
	.agent-transcript :global([data-outside-context]) {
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
		[data-streaming] .agent-reply :global([data-markdown] > :last-child::after) {
			animation: none;
		}
	}
</style>
