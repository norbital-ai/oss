<script lang="ts">
	import { attach, fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Effect, Stream } from 'effect';
	import { studio_events } from '@norbital-ai/host-api';
	import {
		Badge,
		Button,
		Checkbox,
		Combobox,
		Icon,
		Input,
		Popover,
		TableSkeleton,
		type BadgeVariant,
		type UiContext
	} from '@norbital-ai/ui';
	import { AppHeader, Bound, Inline, Stack } from '@norbital-ai/ui/layout';
	import { MediaQuery } from 'svelte/reactivity';
	import type { BulletinApi } from './api.ts';
	import {
		cardPath,
		type ImprovementsBoardResponse,
		type Status
	} from '../../protocol/bulletin.ts';
	import LocalBoard from './LocalBoard.svelte';
	import ImprovementSheet from './ImprovementSheet.svelte';
	import studioBanner from '../assets/banners/command-center.jpg';
	import { ageText, type PendingConfirmsState, type ThreadSheetState } from './api.ts';

	let {
		ctx,
		api,
		t,
		path = '',
		onNavigate,
		eventsUrl,
		onConversation = null
	}: {
		ctx?: UiContext | undefined;
		api: BulletinApi;
		t: (key: string) => string;
		path?: string;
		onNavigate: (href: string) => void;
		eventsUrl?: string | undefined;
		onConversation?: ((id: string) => void) | null;
	} = $props();

	const narrow = new MediaQuery('max-width: 47.999rem');
	const phone = $derived(narrow.current);
	const boardCtx = $derived<UiContext>(ctx ?? { ui: { kinds: {} } });

	const openThreadId = $derived(path || null);

	type AsyncResource<T> =
		| { readonly status: 'loading' }
		| { readonly status: 'ready'; readonly data: T }
		| { readonly status: 'error'; readonly message: string };
	type MutationState =
		| { readonly status: 'idle' }
		| { readonly status: 'busy' }
		| { readonly status: 'error'; readonly message: string };

	let boardState = $state<AsyncResource<ImprovementsBoardResponse>>({ status: 'loading' });
	let mutation = $state<MutationState>({ status: 'idle' });
	const board = $derived(boardState.status === 'ready' ? boardState.data : null);
	const busy = $derived(mutation.status === 'busy');
	const error = $derived(
		mutation.status === 'error'
			? mutation.message
			: boardState.status === 'error'
				? boardState.message
				: null
	);

	let threadSheet = $state<ThreadSheetState>({ status: 'closed' });
	let pendingConfirms = $state<PendingConfirmsState>({ status: 'idle' });

	// Inline Auto-Fix config popover state
	let configOpen = $state(false);
	let cfgFeedback = $state(true);
	let cfgFailures = $state(true);
	let cfgPolicies = $state<string[]>([]);
	let cfgMonthly = $state('10');
	let cfgTask = $state('1');

	function syncConfigDraft(b: ImprovementsBoardResponse): void {
		if (!b.config) return;
		cfgFeedback = b.config.triggers.feedback;
		cfgFailures = b.config.triggers.failures;
		cfgPolicies = [...b.config.policies];
		cfgMonthly = b.config.monthly_limit === null ? '' : String(b.config.monthly_limit);
		cfgTask = b.config.task_limit === null ? '' : String(b.config.task_limit);
	}

	const loadBoard = () =>
		api.improvements().pipe(
			Effect.tap((next) =>
				Effect.sync(() => {
					boardState = { status: 'ready', data: next };
					if (!configOpen) syncConfigDraft(next);
				})
			),
			Effect.catch((cause) =>
				Effect.sync(() => {
					if (boardState.status !== 'ready')
						boardState = { status: 'error', message: cause.message };
					else mutation = { status: 'error', message: cause.message };
				})
			)
		);

	const loadPendingConfirms = (id: string, conversation: string | null) =>
		conversation === null
			? Effect.sync(() => {
					if (openThreadId === id) pendingConfirms = { status: 'idle' };
				})
			: api.readPendingConfirms(conversation).pipe(
					Effect.tap((items) =>
						Effect.sync(() => {
							if (openThreadId === id) pendingConfirms = { status: 'ready', items };
						})
					),
					Effect.tapError((cause) =>
						Effect.logWarning('Failed to load pending confirmations', cause)
					),
					Effect.catch((cause) =>
						Effect.sync(() => {
							if (openThreadId === id)
								pendingConfirms = { status: 'error', message: cause.message };
						})
					)
				);

	const loadThreadDetail = (id: string) =>
		Effect.gen(function* () {
			// one read again stays in view until the answer is in
			if (threadSheet.status !== 'ready' || threadSheet.id !== id)
				threadSheet = { status: 'loading', id };
			const res = yield* Effect.result(api.improvement(id));
			if (openThreadId !== id) return;
			threadSheet =
				res._tag === 'Success'
					? { status: 'ready', id, detail: res.success }
					: { status: 'error', id, message: res.failure.message };
			if (res._tag === 'Success') yield* loadPendingConfirms(id, res.success.thread.conversation);
			else pendingConfirms = { status: 'idle' };
		});

	const observe = attach(() =>
		loadBoard().pipe(
			Effect.andThen(
				eventsUrl === undefined || typeof EventSource === 'undefined'
					? Stream.tick('4 seconds').pipe(
							Stream.runForEach(() => {
								if (
									busy ||
									!board?.threads.some(
										(thread) =>
											thread.status === 'working' ||
											(thread.id === openThreadId && thread.status === 'blocked')
									)
								)
									return Effect.void;
								const id = openThreadId;
								return loadBoard().pipe(
									Effect.andThen(() =>
										id && id === openThreadId && !busy ? loadThreadDetail(id) : Effect.void
									)
								);
							})
						)
					: studio_events(eventsUrl).pipe(
							Stream.runForEach((frame) => {
								if (frame.kind === 'host' && frame.topic === 'improvement') {
									return loadBoard().pipe(
										Effect.andThen(
											openThreadId !== null && (frame.id === undefined || frame.id === openThreadId)
												? loadThreadDetail(openThreadId)
												: Effect.void
										)
									);
								}
								return Effect.void;
							})
						)
			),
			Effect.catch((cause) =>
				Effect.sync(() => {
					mutation = { status: 'error', message: cause.message };
				})
			)
		)
	);

	watch(
		() => openThreadId,
		(id, prev) => {
			if (id === null) {
				threadSheet = { status: 'closed' };
				pendingConfirms = { status: 'idle' };
				return;
			}
			if (id === prev) return;
			pendingConfirms = { status: 'idle' };
			fork(loadThreadDetail(id));
		}
	);

	const mutate = <A,>(
		work: Effect.Effect<A, { readonly message: string }>,
		onDone?: (a: A) => void
	) =>
		Effect.gen(function* () {
			mutation = { status: 'busy' };
			const res = yield* Effect.result(work);
			if (res._tag === 'Failure') {
				mutation = { status: 'error', message: res.failure.message };
				return;
			}
			mutation = { status: 'idle' };
			onDone?.(res.success);
			yield* loadBoard();
		});

	function openThread(id: string): void {
		onNavigate(cardPath(id));
	}
	function closeThread(): void {
		if (openThreadId !== null) onNavigate('/improvements');
	}
	function toggleAutoFix(): void {
		if (!board?.config || busy) return;
		fork(
			mutate(api.setImprovementConfig({ enabled: !board.config.enabled }), (cfg) => {
				if (boardState.status === 'ready')
					boardState = { status: 'ready', data: { ...boardState.data, config: cfg } };
			})
		);
	}
	function saveConfig(event: SubmitEvent): void {
		event.preventDefault();
		if (busy) return;
		const parseLimit = (v: string) => (v.trim() === '' ? null : Math.max(0, Number(v)));
		fork(
			mutate(
				api.setImprovementConfig({
					triggers: { feedback: cfgFeedback, failures: cfgFailures },
					policies: [...cfgPolicies],
					monthly_limit: parseLimit(cfgMonthly),
					task_limit: parseLimit(cfgTask)
				}),
				(cfg) => {
					if (boardState.status === 'ready')
						boardState = { status: 'ready', data: { ...boardState.data, config: cfg } };
					configOpen = false;
				}
			)
		);
	}

	// Board lane projection
	const THREAD_STATUS: {
		readonly [status in Status]: { label: string; variant: BadgeVariant; lane: string };
	} = {
		open: { label: 'Open', variant: 'outline', lane: 'open' },
		working: { label: 'Agent working', variant: 'info', lane: 'working' },
		blocked: { label: 'Needs you', variant: 'warning', lane: 'yours' },
		merged: { label: 'Merged', variant: 'brand', lane: 'closed' },
		done: { label: 'Done', variant: 'success', lane: 'closed' },
		platform: { label: 'Platform fault', variant: 'outline', lane: 'closed' },
		dismissed: { label: 'Dismissed', variant: 'outline', lane: 'closed' }
	};
	const LANES = [
		{ value: 'open', label: 'Open', dot: 'bg-muted-foreground/60' },
		{
			value: 'working',
			label: 'Agent working',
			dot: 'bg-info animate-pulse motion-reduce:animate-none'
		},
		{ value: 'yours', label: 'Needs you', dot: 'bg-warning' },
		{ value: 'closed', label: 'Closed', dot: 'bg-muted-foreground/30' }
	] as const;
	const boardLanes = $derived(
		LANES.map((lane) => ({ value: lane.value, label: t(lane.label), dot: lane.dot }))
	);
	const KIND = {
		feedback: 'Feedback',
		request: 'Request',
		failure: 'Failure',
		upgrade: 'Fuselage update'
	} as const;
	let originFilter = $state<'all' | 'ticket' | 'system'>('all');
	const threadRows = $derived(
		(board?.threads ?? [])
			.filter((thread) => originFilter === 'all' || thread.origin === originFilter)
			.map((thread) => {
				const status = THREAD_STATUS[thread.status];
				return {
					...thread,
					kindLabel: t(KIND[thread.kind]),
					statusLabel: t(status?.label ?? thread.status),
					variant: status?.variant ?? ('outline' as const),
					lane: status?.lane ?? 'open',
					updated: ageText(thread.updated_at, Date.now(), t)
				};
			})
	);
</script>

<span hidden {@attach observe}></span>

{#snippet headerActions()}
	{#if error !== null}
		<Inline
			role="alert"
			gap="xs"
			class="max-w-[24rem] rounded-md border border-destructive/40 bg-background/90 px-2.5 py-1 text-xs text-destructive"
		>
			<Icon name="lucide:circle-alert" class="size-3.5 shrink-0" />
			<span class="min-w-0 truncate" title={error}>{error}</span>
		</Inline>
	{/if}
{/snippet}

{#snippet autoFixWidget()}
	{#if board?.config && eventsUrl !== undefined}
		{@const cfg = board.config}
		<div class="flex min-w-0 flex-wrap items-center gap-2 max-md:w-[100cqi] max-md:max-w-full max-md:justify-between max-md:gap-1">
			<div
				class="inline-flex h-8 items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5 text-xs"
				role="group"
				aria-label={t('Filter by source')}
			>
				{#each [['all', 'All'], ['ticket', 'Tickets'], ['system', 'System']] as const as [val, label] (val)}
					<button
						type="button"
						class="inline-flex h-full items-center rounded-badge px-2.5 font-medium transition-colors max-md:px-1.5 {originFilter ===
						val
							? 'bg-background text-foreground shadow-xs'
							: 'text-muted-foreground hover:text-foreground'}"
						onclick={() => (originFilter = val)}
					>
						{t(label)}
					</button>
				{/each}
			</div>
			<div
				class="inline-flex min-h-8 max-w-full flex-wrap items-center gap-2 rounded-md border border-border bg-card px-2.5 text-xs max-md:gap-1 max-md:px-1"
				data-autofix-widget
			>
				<button
					type="button"
					role="switch"
					aria-checked={cfg.enabled}
					aria-label={t('Auto-fix')}
					disabled={busy}
					onclick={toggleAutoFix}
					class="inline-flex items-center gap-2 font-medium text-foreground max-md:gap-1 outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
				>
					<span>{t('Auto-fix')}</span>
					<span
						class="relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors {cfg.enabled
							? 'bg-brand'
							: 'bg-muted-foreground/30'}"
					>
						<span
							class="inline-block size-3 rounded-full bg-background transition-transform {cfg.enabled
								? 'translate-x-3.5'
								: 'translate-x-0.5'}"
						></span>
					</span>
					<span class="text-micro max-md:sr-only {cfg.enabled ? 'text-brand-text' : 'text-muted-foreground'}">
						{cfg.enabled ? t('On') : t('Off')}
					</span>
				</button>
				{#snippet usage()}
					<span class="text-meta tabular-nums">
						{board.active_count}/{board.max_open}
						{t('active')}
					</span>
					<span class="h-3.5 w-px bg-border" aria-hidden="true"></span>
					<span class="text-meta tabular-nums">
						{cfg.monthly_limit !== null
							? t('{spent} / {limit} / mo')
									.replace('{spent}', `$${board.monthly_spent.toFixed(2)}`)
									.replace('{limit}', `$${cfg.monthly_limit}`)
							: t('{spent} / mo').replace('{spent}', `$${board.monthly_spent.toFixed(2)}`)}
					</span>
				{/snippet}
				{#if !phone}
					<span class="h-3.5 w-px bg-border" aria-hidden="true"></span>
					{@render usage()}
				{/if}
				<Popover.Root bind:open={configOpen}>
					<Popover.Trigger>
						{#snippet child({ props })}
							<Button
								{...props}
								variant="ghost"
								class="h-6 px-1.5 text-xs max-md:size-8 max-md:p-0"
								aria-label={t('Configure')}
							>
								<Icon name="lucide:settings-2" class="size-3.5" />
								<span class="max-md:sr-only">{t('Configure')}</span>
							</Button>
						{/snippet}
					</Popover.Trigger>
					<Popover.Content align="end" class="w-[min(20rem,calc(100vw-1rem))] p-3">
						<form class="flex flex-col gap-3 text-xs" onsubmit={saveConfig}>
							<div class="flex flex-col gap-0.5">
								<h3 class="text-sm font-medium text-foreground">{t('Autonomous fixing')}</h3>
								{#if phone}
									<Inline gap="sm">{@render usage()}</Inline>
								{/if}
								<p class="text-meta">
									{t(
										'System agents pick up clustered issues and prepare verified changes for your review.'
									)}
								</p>
							</div>
							<div class="flex flex-col gap-1.5">
								<span class="text-label">{t('Auto-start triggers')}</span>
								<label class="flex items-center gap-2 text-foreground">
									<Checkbox bind:checked={cfgFeedback} />
									<span>{t('Member feedback')}</span>
								</label>
								<label class="flex items-center gap-2 text-foreground">
									<Checkbox bind:checked={cfgFailures} />
									<span>{t('Failing automations and integrations (3+ failures)')}</span>
								</label>
							</div>
							<label class="flex flex-col gap-1">
								<span class="text-label">{t('Data access (workspace policies)')}</span>
								<Combobox
									multiple
									aria-label={t('Data access (workspace policies)')}
									placeholder={t('No records: source only')}
									options={board.policies.map((p) => ({ value: p, label: p }))}
									value={cfgPolicies}
									on_change={(next) => (cfgPolicies = [...next])}
								/>
							</label>
							<div class="grid grid-cols-2 gap-2">
								<label class="flex flex-col gap-1">
									<span class="text-label">{t('Monthly limit (USD)')}</span>
									<Input
										class="h-8"
										type="number"
										min="0"
										step="0.5"
										placeholder={t('No limit')}
										bind:value={cfgMonthly}
									/>
								</label>
								<label class="flex flex-col gap-1">
									<span class="text-label">{t('Per-task limit (USD)')}</span>
									<Input
										class="h-8"
										type="number"
										min="0"
										step="0.1"
										placeholder={t('No limit')}
										bind:value={cfgTask}
									/>
								</label>
							</div>
							<Inline gap="xs" justify="end">
								<Button type="button" variant="ghost" onclick={() => (configOpen = false)}>
									{t('Cancel')}
								</Button>
								<Button type="submit" disabled={busy}>{t('Save')}</Button>
							</Inline>
						</form>
					</Popover.Content>
				</Popover.Root>
			</div>
		</div>
	{/if}
{/snippet}

{#snippet boardTab()}
	<Bound size="fill" inset data-improvement-board>
		{#if boardState.status === 'loading'}
			<TableSkeleton />
		{:else if boardState.status === 'error'}
			<Stack gap="sm" align="center" justify="center" size="fill" class="p-6 text-center">
				<p role="alert" class="text-sm text-destructive">{boardState.message}</p>
			</Stack>
		{:else}
			<LocalBoard
				ctx={boardCtx}
				of={threadRows}
				by="lane"
				lanes={boardLanes}
				columns={4}
				fields={[
					{ field: 'title', label: t('Subject') },
					{ field: 'kindLabel', label: t('Source') },
					{ field: 'statusLabel', label: t('Status') },
					{ field: 'last', label: t('Latest') }
				]}
				key="workspace-improvements"
				toolbar={{
					title: t('Bulletin'),
					description: t('Handle requests yourself or assign them to Norbius.'),
					trailing: autoFixWidget
				}}
				can_open={() => true}
				on_open={(row) => openThread(row.id)}
			>
				{#snippet card({ row, lane })}
					<div class="contents" data-improvement={row.id}>
						<span class="flex items-center justify-between gap-2">
							<span class="flex min-w-0 items-center gap-1">
								<Badge variant="outline">{row.kindLabel}</Badge>
								{#if lane.value === 'yours' || lane.value === 'closed'}
									<Badge variant={row.variant}>{row.statusLabel}</Badge>
								{/if}
							</span>
							{#if row.change_id !== null}
								<span
									class="rounded-badge border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-micro text-foreground tabular-nums"
								>
									!{row.change_id}
								</span>
							{/if}
						</span>
						<span class="line-clamp-2 text-sm font-medium text-foreground">{row.title}</span>
						{#if row.route !== null}
							<code class="truncate font-mono text-micro text-muted-foreground">{row.route}</code>
						{/if}
						{#if row.last !== null}
							<span class="text-meta line-clamp-2">{row.last}</span>
						{/if}
						<span
							class="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/50 pt-1.5 text-micro text-muted-foreground"
						>
							<span class="inline-flex items-center gap-1 tabular-nums">
								<Icon name="lucide:layers" class="size-3" />
								{row.report_count}
								{t(row.report_count === 1 ? 'report' : 'reports')}
								{#if row.reporters > 1}
									· {row.reporters} {t('people')}
								{/if}
							</span>
							<span>{row.updated}</span>
						</span>
					</div>
				{/snippet}
			</LocalBoard>
		{/if}
	</Bound>
{/snippet}

<Stack gap="none" size="fill" class="bg-background">
	{#if !phone}
		<AppHeader
			src={studioBanner}
			icon="lucide:message-square-text"
			title={t('Bulletin')}
			description={t('Track feedback and requests from your workspace.')}
			actions={headerActions}
			class="md:h-24"
		/>
	{/if}
	{@render boardTab()}
</Stack>

<ImprovementSheet
	ctx={boardCtx}
	{error}
	sheet={threadSheet}
	{pendingConfirms}
	{busy}
	hosted={eventsUrl !== undefined}
	otherThreads={board?.threads ?? []}
	onClose={closeThread}
	onRename={(title) => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.renameImprovement(id, title), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onSteer={(text) => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.steerImprovement(id, text), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onReply={(text) => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.replyImprovement(id, text), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onComment={(text) => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.commentImprovement(id, text), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onAssign={() => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.assignImprovement(id), (next) => {
				if (next !== null && openThreadId === id) {
					threadSheet = { status: 'ready', id, detail: next };
					fork(loadPendingConfirms(id, next.thread.conversation));
				}
			})
		);
	}}
	onConfirm={(messageId, approve) => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.confirmMessage(messageId, approve), () => {
				if (openThreadId === id) fork(loadThreadDetail(id));
			})
		);
	}}
	onDone={() => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.doneImprovement(id), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onPause={() => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.pauseImprovement(id), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onDismiss={() => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.dismissImprovement(id), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onReopen={() => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.reopenImprovement(id), (next) => {
				if (next !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: next };
			})
		);
	}}
	onSplit={(reportId) => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.splitReport(id, reportId), (res) => {
				if (res.detail !== null && openThreadId === id)
					threadSheet = { status: 'ready', id, detail: res.detail };
			})
		);
	}}
	onMergeInto={(targetId) => {
		const id = openThreadId;
		if (id === null) return;
		fork(
			mutate(api.mergeThreads(id, targetId), () => {
				openThread(targetId);
			})
		);
	}}
	onFoundry={(id) => onNavigate(`/studio/change/${encodeURIComponent(id)}`)}
	{onConversation}
	{t}
/>
