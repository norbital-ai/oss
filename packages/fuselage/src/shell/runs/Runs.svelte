<!--
	The command center's unified Queue: automation runs, platform jobs, Norbius sessions, envoy threads, system tasks
	and inference transcripts, chained by caller into root-grouped trees. Only root calls appear at top level; expanding
	a root reveals the exact nested execution chain. Opening a run opens its detail sheet (`?run=<id>`, with clickable
	caller breadcrumb and child activity); opening a conversation/inference opens its transcript in Norbius.
-->
<script lang="ts">
	import { watch } from '@norbital-ai/ui/behaviors';
	import { equal_json } from '@norbital-ai/store/kind';
	import { fork, observe, observe_once } from '@norbital-ai/ui/effect';
	import { Effect, Stream } from 'effect';
	import {
		automation_outcome,
		progressOf,
		progressText,
		Badge,
		Button,
		Combobox,
		confirm_action,
		Dialog,
		EmptyState,
		Form,
		Icon,
		NestedTable,
		Sheet,
		Show,
		Table,
		TableSkeleton,
		Tabs,
		toast,
		viewState,
		type Catalog,
		type NestedTableColumn,
		type Offer,
		type UiContext
	} from '@norbital-ai/ui';
	import { LogViewer } from '@norbital-ai/ui/logs';
	import { Cluster, Inline, Stack } from '@norbital-ai/ui/layout';
	import { LIMITS } from '../../engine/contracts.ts';
	import type { RunView } from '../../engine/runs/rows.ts';
	import type {
		QueueAutomationItem,
		QueueAutomationTrigger
	} from '../../protocol/shell-schemas.ts';
	import type { Act } from '../Acts.svelte';
	import Acts from '../Acts.svelte';
	import DetailSheet from '../DetailSheet.svelte';
	import type { ShellFuselage } from '../runtime.ts';
	import { ConversationsReadAnswer, RunsReadAnswer, type ShellApi } from '../api-types.ts';
	import { date_time, humanise_word, time_ago } from '../i18n.ts';
	import { automation_name } from '../logs/phrase.ts';
	import {
		applyPivotFilter,
		BACKEND_FILTER_CAPABILITIES,
		fieldOffers,
		instantRangeOffers,
		LOG_LEVELS,
		logLineToEntry
	} from '../logs/entries.ts';
	import {
		ancestorsOf,
		buildQueueTree,
		runKey,
		type QueueCategory,
		type QueueNode
	} from './queue-tree.ts';

	let {
		ctx,
		api,
		fuselage,
		t,
		admin = false,
		startable = [],
		tab = 'runs',
		run = null,
		automation = null,
		on_tab,
		on_run,
		on_automation,
		on_navigate = undefined,
		on_conversation = null
	}: {
		ctx: UiContext;
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		admin?: boolean;
		startable?: readonly {
			readonly name: string;
			readonly description: string;
			readonly needs_input?: boolean;
		}[];
		tab?: 'runs' | 'automations';
		run?: string | null;
		automation?: string | null;
		on_tab?: (tab: 'runs' | 'automations') => void;
		on_run: (id: string | null) => void;
		on_automation?: (name: string | null) => void;
		on_navigate?: ((href: string) => void) | undefined;
		/** Opens a session or inference transcript in Norbius; `null` without Norbius. */
		on_conversation?: ((id: string) => void) | null;
	} = $props();

	const automationsRead = observe_once(() => api.queue_automations());
	const jobAutomations = $derived<readonly QueueAutomationItem[]>(
		automationsRead.current?.automations ?? []
	);
	const disabledCount = $derived(automationsRead.current?.disabled_count ?? 0);
	const jobByName = (name: string): QueueAutomationItem | undefined =>
		jobAutomations.find((item) => item.name === name);
	let togglingAutomation = $state<string | null>(null);

	const runs = observe(() =>
		fuselage.observe({ read: { m: 'runs', a: [{ limit: 500, brief: true }] } }, RunsReadAnswer)
	);
	const conversations = observe(() =>
		admin && on_conversation !== null
			? fuselage.observe(
					{ read: { m: 'conversations', a: [{ scope: 'workspace' }] } },
					ConversationsReadAnswer
				)
			: null
	);

	// Run metadata follows the live row. Its external log store supplies only newly appended lines between row changes.
	const detail = observe(() => {
		if (run === null) return null;
		const id = run;
		return fuselage
			.observe({ read: { m: 'runs', a: [{ id, limit: 1, brief: true }] } }, RunsReadAnswer)
			.pipe(
				Stream.changesWith((a, b) => equal_json(a.rows, b.rows)),
				Stream.switchMap((answer) =>
					Stream.fromEffect(api.run(id)).pipe(
						Stream.flatMap((detail) => {
							const access = detail.log_access;
							if (
								!answer.rows.some((row) => row.status === 'running') ||
								detail.logs === undefined ||
								access === undefined
							)
								return Stream.succeed(detail);
							let lines = typeof detail.logs === 'string' ? [] : detail.logs;
							let after = lines.at(-1)?.id;
							const tail = Stream.tick(LIMITS.runLog.pollMs).pipe(
								Stream.drop(1),
								Stream.mapEffect(() =>
									api.run_log(id, access, after).pipe(
										Effect.map((appended) => {
											if (typeof appended === 'string') return { ...detail, logs: appended };
											after = appended.at(-1)?.id ?? after;
											lines = [...lines, ...appended].slice(-LIMITS.runLog.lines);
											return { ...detail, logs: lines };
										})
									)
								)
							);
							return Stream.succeed(detail).pipe(Stream.concat(tail));
						})
					)
				)
			);
	});

	const RUN_CAUSE_LABELS: Readonly<Record<string, string>> = {
		cron: 'Cron',
		effect: 'Effect trigger',
		write: 'Write trigger',
		time: 'Time',
		schedule: 'Schedule',
		start: 'Start',
		retry: 'Retry',
		handoff: 'Handoff',
		continue: 'Continue run',
		provider: 'Provider',
		platform: 'Platform',
		manual: 'Manual',
		direct: 'Direct'
	};
	/** A run cause in words through the shell's copy, disambiguating `continue` and `effect`/`write`. */
	const causeWord = (cause: string) => t(RUN_CAUSE_LABELS[cause] ?? humanise_word(cause));
	/** A state, cause or namespace handle in words through the shell's copy: `succeeded` → Succeeded, `cron` → Cron. */
	const words = (handle: string) => t(humanise_word(handle));
	const automationName = (name: string) => automation_name(t, name);

	// who or what started a run: a person (and Norbius when it started it for them), else the system and why
	const triggerOf = (trigger: RunView['trigger']) =>
		trigger === null
			? '—'
			: trigger.kind === 'person'
				? `${trigger.name ?? trigger.ref}${trigger.agent ? ` · ${t('via Norbius')}` : ''}`
				: `${t('System')} · ${
						trigger.cause === 'effect'
							? `${trigger.model}.${trigger.verb}`
							: trigger.cause === 'time'
								? `${trigger.model}.${trigger.field}${trigger.offset === '0' ? '' : ` (${trigger.offset})`}`
								: trigger.cause === 'schedule'
									? trigger.by === undefined
										? trigger.key === null
											? t('schedule')
											: `${t('schedule')} · ${trigger.key}`
										: 'automation' in trigger.by
											? automationName(trigger.by.automation)
											: t('Norbius')
									: trigger.cause === 'write'
										? [
												...new Set(trigger.changes.map(({ model, verb }) => `${model}.${verb}`))
											].join(', ') || words('write')
										: words(trigger.cause)
					}`;

	const CATEGORY_ICONS: Readonly<Record<QueueCategory, string>> = {
		norbius: 'lucide:monitor',
		envoy: 'lucide:send',
		system: 'lucide:bot',
		subagent: 'lucide:git-branch',
		infer: 'lucide:workflow',
		automation: 'concept:automations',
		effect: 'concept:writes',
		sync: 'concept:integrations',
		agent: 'concept:agents',
		fuselage: 'lucide:zap',
		envoys: 'lucide:send',
		notifications: 'lucide:bell',
		integrations: 'concept:integrations',
		link: 'lucide:link',
		other: 'lucide:box'
	};
	const CATEGORY_LABELS: Readonly<Record<QueueCategory, string>> = {
		norbius: 'Norbius',
		envoy: 'Envoy',
		system: 'Task',
		subagent: 'Subagent',
		infer: 'Infer',
		automation: 'Automation',
		effect: 'Effect trigger',
		sync: 'Sync',
		agent: 'Agent',
		fuselage: 'Fuselage',
		envoys: 'Envoys',
		notifications: 'Notifications',
		integrations: 'Integrations',
		link: 'Link',
		other: 'Run'
	};

	const labelOf = (node: QueueNode): string =>
		node.kind === 'run'
			? node.namespace === 'automation'
				? automationName(node.rawName)
				: node.rawName
			: (node.conversation.title ?? t('Conversation'));

	const callerOf = (node: QueueNode): string => {
		if (node.kind === 'run') return triggerOf(node.run.trigger);
		const c = node.conversation;
		if (c.peer !== null) return c.peer;
		if (c.envoy !== null || c.integration !== null)
			return [c.envoy, c.integration, c.kind].filter((part) => part !== null).join(' · ');
		if (c.run != null) {
			const parent = tree.byKey.get(runKey(c.run));
			return parent !== undefined ? labelOf(parent) : c.run;
		}
		if (c.task_run != null) {
			const parent = tree.byKey.get(runKey(c.task_run));
			return parent !== undefined ? labelOf(parent) : c.task_run;
		}
		return '—';
	};

	const causeOf = (node: QueueNode): string =>
		node.kind === 'run'
			? causeWord(node.run.cause)
			: node.category === 'norbius'
				? t('Web')
				: t(CATEGORY_LABELS[node.category]);

	type ScopeFilter = 'all' | 'ai' | 'automations' | 'system';
	let scope = $state<ScopeFilter>('all');
	let search = $state('');

	const ready = $derived(
		runs.current !== undefined &&
			(!(admin && on_conversation !== null) || conversations.current !== undefined)
	);
	const tree = $derived(
		buildQueueTree(runs.current?.rows ?? [], conversations.current?.rows ?? [])
	);

	const matchesScope = (node: QueueNode): boolean => {
		if (scope === 'all') return true;
		if (scope === 'ai')
			return (
				node.kind === 'conversation' || node.category === 'agent' || node.category === 'envoys'
			);
		if (scope === 'automations')
			return node.kind === 'run' && (node.category === 'automation' || node.category === 'effect');
		return (
			node.kind === 'run' &&
			node.category !== 'automation' &&
			node.category !== 'effect' &&
			node.category !== 'agent'
		);
	};

	const matchesSearch = (node: QueueNode, needle: string): boolean => {
		const hay = [
			CATEGORY_LABELS[node.category],
			labelOf(node),
			callerOf(node),
			causeOf(node),
			node.status,
			node.id,
			node.kind === 'run' ? (node.run.error?.code ?? '') : ''
		]
			.join(' ')
			.toLowerCase();
		return hay.includes(needle);
	};

	type NestedStepRow = {
		readonly id: string;
		readonly depth: number;
		readonly node: QueueNode;
	};
	type QueueTableRow = {
		readonly id: string;
		readonly node: QueueNode;
		readonly activity: string;
		readonly status: string;
		readonly caller: string;
		readonly cause: string;
		readonly at: string;
		readonly descendants: readonly NestedStepRow[];
		readonly autoExpand: boolean;
	};

	const collectDescendants = (
		node: QueueNode,
		predicate?: (n: QueueNode) => boolean
	): readonly NestedStepRow[] => {
		const out: NestedStepRow[] = [];
		const walk = (children: readonly QueueNode[], depth: number) => {
			for (const child of children) {
				if (predicate === undefined) {
					out.push({ id: child.key, depth, node: child });
					walk(child.children, depth + 1);
				} else {
					const matchedChildren = collectSubtree(child, depth, predicate);
					out.push(...matchedChildren);
				}
			}
		};
		const collectSubtree = (
			n: QueueNode,
			depth: number,
			pred: (x: QueueNode) => boolean
		): NestedStepRow[] => {
			const nested: NestedStepRow[] = [];
			for (const c of n.children) nested.push(...collectSubtree(c, depth + 1, pred));
			if (pred(n) || nested.length > 0) {
				return [{ id: n.key, depth, node: n }, ...nested];
			}
			return [];
		};
		walk(node.children, 1);
		return out;
	};

	const queueRows = $derived.by((): readonly QueueTableRow[] => {
		const needle = search.trim().toLowerCase();
		const hasFilter = scope !== 'all' || needle.length > 0;
		const pred = (node: QueueNode) =>
			matchesScope(node) && (needle.length === 0 || matchesSearch(node, needle));

		const rows: QueueTableRow[] = [];
		for (const root of tree.roots) {
			if (!hasFilter) {
				const descendants = collectDescendants(root);
				rows.push({
					id: root.key,
					node: root,
					activity: labelOf(root),
					status: root.status,
					caller: callerOf(root),
					cause: causeOf(root),
					at: root.latestAt,
					descendants,
					autoExpand: false
				});
				continue;
			}
			const selfMatches = pred(root);
			const matchingDescendants = collectDescendants(root, pred);
			if (!selfMatches && matchingDescendants.length === 0) continue;
			rows.push({
				id: root.key,
				node: root,
				activity: labelOf(root),
				status: root.status,
				caller: callerOf(root),
				cause: causeOf(root),
				at: root.latestAt,
				descendants:
					matchingDescendants.length > 0 ? matchingDescendants : collectDescendants(root),
				autoExpand: matchingDescendants.length > 0
			});
		}
		return rows;
	});

	const totalStepCount = $derived(queueRows.reduce((sum, r) => sum + 1 + r.descendants.length, 0));

	function openNode(node: QueueNode): void {
		if (node.kind === 'run') on_run(node.id);
		else on_conversation?.(node.id);
	}

	const one = $derived($detail ?? null);
	const oneAncestors = $derived(one === null ? [] : ancestorsOf(tree, runKey(one.id)));
	const oneChildren = $derived(
		one === null ? [] : (tree.byKey.get(runKey(one.id))?.children ?? [])
	);
	/** Fallback direct caller link when the parent fell outside the loaded window. */
	const oneFallbackCaller = $derived.by(
		(): { kind: 'conversation' | 'run'; id: string; label: string } | null => {
			if (one === null || oneAncestors.length > 0 || one.trigger === null) return null;
			if (one.trigger.kind === 'person' && one.trigger.agent !== undefined)
				return { kind: 'conversation', id: one.trigger.agent.conversation, label: t('Norbius') };
			if (one.trigger.kind === 'system' && 'by' in one.trigger && one.trigger.by !== undefined) {
				if ('conversation' in one.trigger.by)
					return { kind: 'conversation', id: one.trigger.by.conversation, label: t('Norbius') };
				if ('run' in one.trigger.by)
					return {
						kind: 'run',
						id: one.trigger.by.run,
						label: automationName(one.trigger.by.automation)
					};
			}
			return null;
		}
	);

	let mutationError = $state<string | null>(null);
	const error = $derived(
		mutationError ??
			runs.error?.message ??
			conversations.error?.message ??
			automationsRead.error?.message ??
			detail.error?.message ??
			null
	);

	const stoppable = (status: string) => status === 'queued' || status === 'running';
	const startableNames = $derived(new Set(startable.map((a) => a.name)));
	const retryable = (r: Pick<RunView, 'status' | 'automation'>) =>
		(r.status === 'failed' || r.status === 'stopped') && startableNames.has(r.automation);
	const stop = Effect.fn('Runs.stop')(function* (id: string) {
		mutationError = null;
		const r = yield* Effect.result(api.stop_run(id));
		if (r._tag === 'Failure') mutationError = r.failure.message;
	});
	const retry = Effect.fn('Runs.retry')(function* (id: string) {
		mutationError = null;
		const r = yield* Effect.result(api.run(id));
		if (r._tag === 'Failure') return void (mutationError = r.failure.message);
		const o = yield* Effect.result(
			automation_outcome(
				fuselage.run(
					r.success.automation,
					r.success.detail === 'full' ? (r.success.input ?? {}) : {}
				)
			)
		);
		if (o._tag === 'Failure') mutationError = o.failure.message;
		else if (o.success.kind === 'refused') mutationError = o.success.message;
	});
	let chosen = $state<string | null>(null);
	/** The automation whose native input form is open (one that needs a required input). */
	let entering = $state<{ readonly name: string; readonly allow_disabled: boolean } | null>(null);
	function closeAutomationDialog(): void {
		entering = null;
	}
	const openedJobAutomation = $derived(
		automation === null ? null : (jobByName(automation) ?? null)
	);
	/** Form context wrapper forwarding `allow_disabled: true` when an admin confirmed running an off job. */
	const enteringCtx = $derived.by((): UiContext => {
		if (entering === null || !entering.allow_disabled || ctx.ui.fuselage === undefined) return ctx;
		const baseFuselage = ctx.ui.fuselage;
		return {
			...ctx,
			ui: {
				...ctx.ui,
				fuselage: {
					...baseFuselage,
					run: (name, input) => fuselage.run(name, input, { allow_disabled: true })
				}
			}
		};
	});

	const formatTrigger = (trigger: QueueAutomationTrigger): string => {
		if (trigger.kind === 'cron') {
			const zone =
				typeof trigger.zone === 'string'
					? trigger.zone
					: `${trigger.zone.model}.${trigger.zone.field}`;
			return `${t('Cron')} · ${trigger.cron} (${zone})`;
		}
		if (trigger.kind === 'time') {
			const offset =
				trigger.offset === undefined
					? ''
					: Array.isArray(trigger.offset)
						? ` (${trigger.offset.join(', ')})`
						: ` (${trigger.offset})`;
			return `${t('Time')} · ${trigger.model}.${trigger.at}${offset}`;
		}
		const verbs = trigger.verbs.join(', ');
		return `${t('Write')} · ${trigger.model}${verbs ? ` (${verbs})` : ''}`;
	};

	const toggleAutomation = Effect.fn('Runs.toggleAutomation')(function* (
		item: QueueAutomationItem,
		nextEnabled: boolean
	) {
		if (!item.can_toggle || togglingAutomation !== null) return;
		mutationError = null;
		if (!nextEnabled && item.waiting_count > 0) {
			const confirmed = yield* confirm_action({
				title: t('Turn off {name}?').replace('{name}', automationName(item.name)),
				body:
					item.waiting_count === 1
						? t('Cron and triggers will stop, and 1 waiting run will be stopped.')
						: t('Cron and triggers will stop, and {count} waiting runs will be stopped.').replace(
								'{count}',
								String(item.waiting_count)
							),
				confirm_label: t('Turn off'),
				cancel_label: t('Cancel'),
				destructive: true
			});
			if (!confirmed) return;
		}
		togglingAutomation = item.name;
		const res = yield* Effect.result(api.set_automation_enabled(item.name, nextEnabled)).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					togglingAutomation = null;
				})
			)
		);
		if (res._tag === 'Failure') {
			mutationError = res.failure.message;
			return;
		}
		yield* automationsRead.refetch();
		toast.success(
			nextEnabled
				? t('{name} turned on.').replace('{name}', automationName(item.name))
				: res.success.stopped > 0
					? t('{name} turned off ({count} waiting stopped).')
							.replace('{name}', automationName(item.name))
							.replace('{count}', String(res.success.stopped))
					: t('{name} turned off.').replace('{name}', automationName(item.name))
		);
	});

	// Local filter state for the run detail sheet's <LogViewer>.
	const runLogCatalog: Catalog = {
		$run_logs: {
			label: ['event'],
			fields: {
				level: { kind: 'enum', values: [...LOG_LEVELS] },
				at: { kind: 'instant' },
				event: { kind: 'text' },
				message: { kind: 'text' }
			},
			relations: {}
		}
	};
	const runLogOffers = $derived<readonly Offer[]>([
		...fieldOffers(
			'level',
			t('Level'),
			'enum',
			[
				{ op: 'in', opLabel: t('is any of') },
				{ op: 'eq', opLabel: t('is') }
			],
			LOG_LEVELS.map((v) => ({ value: v, label: v.toUpperCase() }))
		),
		...instantRangeOffers(t('Time'), t),
		...fieldOffers('event', t('Event'), 'text', [{ op: 'eq', opLabel: t('is') }]),
		...fieldOffers('message', t('Message'), 'text', [{ op: 'like', opLabel: t('contains') }])
	]);
	const runLogView = viewState(() => ctx, {
		key: () => 'run-logs',
		model: () => '$run_logs',
		catalog: () => runLogCatalog,
		offers: () => runLogOffers,
		initial_filter: () => undefined,
		persist: () => false
	});
	const runLogEntries = $derived(
		one !== null && Array.isArray(one.logs)
			? one.logs.map((row) =>
					logLineToEntry(row, {
						t,
						locale: fuselage.locale,
						pivots: new Set(['level', 'event'])
					})
				)
			: []
	);
	const automationRows = $derived(
		jobAutomations.map((item) => ({
			id: item.name,
			name: automationName(item.name),
			handle: item.name,
			triggers:
				item.triggers.length === 0 ? t('Manual') : item.triggers.map(formatTrigger).join(' · '),
			last_run: item.last_run,
			enabled: item.enabled,
			can_toggle: item.can_toggle,
			can_run: item.can_run,
			item
		}))
	);
	type AutomationRow = (typeof automationRows)[number];
	const runNow = Effect.fn('Runs.runNow')(function* (automationNameKey: string) {
		mutationError = null;
		const job = jobByName(automationNameKey);
		const isDisabled = job !== undefined && !job.enabled;
		if (isDisabled) {
			if (!admin) {
				mutationError = t('This automation is turned off.');
				return;
			}
			const confirmed = yield* confirm_action({
				title: t('This automation is off — run once anyway?'),
				body: t(
					'{name} is currently turned off. Running it once now does not turn its schedule or triggers back on.'
				).replace('{name}', automationName(automationNameKey)),
				confirm_label: t('Run once'),
				cancel_label: t('Cancel')
			});
			if (!confirmed) return;
		}
		const needsInput =
			job?.needs_input ?? startable.find((a) => a.name === automationNameKey)?.needs_input === true;
		if (needsInput) {
			entering = { name: automationNameKey, allow_disabled: isDisabled };
			return;
		}
		const o = yield* Effect.result(
			automation_outcome(
				fuselage.run(automationNameKey, {}, isDisabled ? { allow_disabled: true } : undefined)
			)
		);
		if (o._tag === 'Failure') mutationError = o.failure.message;
		else if (o.success.kind === 'refused') mutationError = o.success.message;
		else yield* automationsRead.refetch();
	});
	const acts = (r: Pick<RunView, 'id' | 'status' | 'automation'>): Act[] => [
		...(stoppable(r.status) ? [{ label: t('Stop'), run: () => fork(stop(r.id)) }] : []),
		...(retryable(r) ? [{ label: t('Retry'), run: () => fork(retry(r.id)) }] : [])
	];
	const when = (v: string | null | undefined) => (v ? date_time(v, fuselage.locale) : '—');
	const warnings = (r: RunView) =>
		r.detail === 'full' ? r.attempts.flatMap((attempt) => attempt.warnings ?? []) : [];

	const nestedColumns = $derived<readonly NestedTableColumn<NestedStepRow>[]>([
		{
			key: 'activity',
			label: t('Activity'),
			min_width: 240,
			max_width: 520,
			cell: nestedActivityCell
		},
		{ key: 'status', label: t('Status'), width: 155, cell: nestedStatusCell },
		{ key: 'caller', label: t('Triggered by'), width: 200, cell: nestedCallerCell },
		{ key: 'cause', label: t('Cause'), width: 105, cell: nestedCauseCell },
		{ key: 'at', label: t('Activity at'), width: 215, mono: true, cell: nestedAtCell },
		{ key: 'actions', label: t('Actions'), width: 88, align: 'end', cell: nestedActionsCell }
	]);
</script>

{#snippet nodeStatus(node: QueueNode)}
	{@const ratio = node.kind === 'run' ? progressOf(node.run) : null}
	{@const stage = node.kind === 'run' ? progressText(node.run) : null}
	<span class="flex min-w-0 items-center gap-1.5" data-status={node.status}>
		<span
			class={node.status === 'failed'
				? 'font-medium text-destructive'
				: node.status === 'running'
					? 'font-medium text-foreground'
					: 'text-muted-foreground'}
		>
			{words(node.status)}
		</span>
		{#if node.status === 'running' && ratio !== null}
			<progress class="h-1 w-14" max="1" value={ratio}></progress>
		{/if}
		{#if stage}
			<span class="max-w-28 truncate text-muted-foreground" title={stage}>{stage}</span>
		{/if}
		{#if node.kind === 'run' && node.run.error?.code}
			<span class="max-w-28 truncate text-destructive" title={node.run.error.code}>
				{node.run.error.code}
			</span>
		{/if}
	</span>
{/snippet}

{#snippet nodeActions(node: QueueNode)}
	<div
		class="flex justify-end"
		role="presentation"
		onclick={(event) => event.stopPropagation()}
		onkeydown={(event) => event.stopPropagation()}
	>
		{#if node.kind === 'run'}
			<Acts acts={acts(node.run)} more={t('More actions')} />
		{:else if on_conversation !== null}
			<Button variant="ghost" class="h-6 px-2 text-xs" onclick={() => on_conversation?.(node.id)}>
				{t('Open')}
			</Button>
		{/if}
	</div>
{/snippet}

{#snippet queueActivityCell({ row }: { row: QueueTableRow; value: unknown })}
	{@const node = row.node}
	{@const isBrand = node.category === 'norbius' || node.category === 'automation'}
	<span
		class="flex min-w-0 items-center gap-1.5"
		data-queue-row={node.key}
		data-category={node.category}
		data-depth="0"
	>
		<Badge
			variant={isBrand ? 'brand' : 'outline'}
			class="inline-flex h-5 shrink-0 items-center gap-1 px-1.5 py-0 whitespace-nowrap text-micro"
			data-namespace={node.category}
		>
			<Icon name={CATEGORY_ICONS[node.category]} class="size-3" />
			{t(CATEGORY_LABELS[node.category])}
		</Badge>
		<span class="min-w-0 truncate font-medium text-foreground" title={row.activity}>
			{row.activity}
		</span>
		{#if row.descendants.length > 0}
			<span
				class="shrink-0 rounded-full bg-muted px-1.5 py-0 text-tiny font-medium tabular-nums text-muted-foreground"
				title={t('Nested steps')}
			>
				+{row.descendants.length}
			</span>
		{/if}
	</span>
{/snippet}

{#snippet queueStatusCell({ row }: { row: QueueTableRow; value: unknown })}
	{@render nodeStatus(row.node)}
{/snippet}

{#snippet queueCallerCell({ row }: { row: QueueTableRow; value: unknown })}
	<span class="block truncate text-muted-foreground" title={row.caller}>{row.caller}</span>
{/snippet}

{#snippet queueCauseCell({ row }: { row: QueueTableRow; value: unknown })}
	<span class="text-muted-foreground">{row.cause}</span>
{/snippet}

{#snippet queueAtCell({ row }: { row: QueueTableRow; value: unknown })}
	<time class="font-mono text-xs tabular-nums text-muted-foreground">{when(row.at)}</time>
{/snippet}

{#snippet queueActionsCell({ row }: { row: QueueTableRow; value: unknown })}
	{@render nodeActions(row.node)}
{/snippet}

{#snippet nestedActivityCell({
	row: step
}: {
	readonly row: NestedStepRow;
	readonly index: number;
})}
	{@const node = step.node}
	{@const isBrand = node.category === 'norbius' || node.category === 'automation'}
	<span
		class="flex min-w-0 items-center gap-1.5"
		style={step.depth > 1 ? `padding-left: ${(step.depth - 1) * 0.875}rem` : undefined}
		data-queue-row={node.key}
		data-category={node.category}
		data-depth={step.depth}
	>
		{#if step.depth > 1}
			<span aria-hidden="true" class="text-muted-foreground/50">└</span>
		{/if}
		<Badge
			variant={isBrand ? 'brand' : 'outline'}
			class="inline-flex h-4.5 shrink-0 items-center gap-1 px-1.5 py-0 whitespace-nowrap text-tiny"
			data-namespace={node.category}
		>
			<Icon name={CATEGORY_ICONS[node.category]} class="size-2.5" />
			{t(CATEGORY_LABELS[node.category])}
		</Badge>
		<span class="min-w-0 truncate font-medium text-foreground" title={labelOf(node)}>
			{labelOf(node)}
		</span>
	</span>
{/snippet}

{#snippet nestedStatusCell({ row: step }: { readonly row: NestedStepRow; readonly index: number })}
	{@render nodeStatus(step.node)}
{/snippet}

{#snippet nestedCallerCell({ row: step }: { readonly row: NestedStepRow; readonly index: number })}
	<span class="block truncate text-muted-foreground" title={callerOf(step.node)}>
		{callerOf(step.node)}
	</span>
{/snippet}

{#snippet nestedCauseCell({ row: step }: { readonly row: NestedStepRow; readonly index: number })}
	<span class="text-muted-foreground">{causeOf(step.node)}</span>
{/snippet}

{#snippet nestedAtCell({ row: step }: { readonly row: NestedStepRow; readonly index: number })}
	<time class="text-muted-foreground">{when(step.node.at)}</time>
{/snippet}

{#snippet nestedActionsCell({ row: step }: { readonly row: NestedStepRow; readonly index: number })}
	{@render nodeActions(step.node)}
{/snippet}

{#snippet queueNestedDetail(row: QueueTableRow)}
	<NestedTable
		columns={nestedColumns}
		rows={row.descendants}
		max_rows={8}
		on_row_click={(step) => openNode(step.node)}
	/>
{/snippet}

{#snippet runsHeader()}
	<div
		class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card px-2 py-1.5"
	>
		<div
			class="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-sm bg-surface-track p-0.5 text-xs"
			role="group"
			aria-label={t('Filter queue')}
		>
			{#each ['all', 'ai', 'automations', 'system'] as const as item (item)}
				<button
					type="button"
					aria-pressed={scope === item}
					class="inline-flex h-full items-center rounded-[3px] px-2 font-medium transition-colors {scope ===
					item
						? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
						: 'text-content-secondary hover:text-foreground'}"
					onclick={() => (scope = item)}
				>
					{item === 'all'
						? t('All')
						: item === 'ai'
							? t('AI')
							: item === 'automations'
								? t('Automations')
								: t('System')}
				</button>
			{/each}
		</div>

		<div
			class="flex h-8 min-w-36 flex-1 items-center gap-1.5 rounded-sm border border-border-control bg-surface-input px-2 focus-within:border-ring/70"
		>
			<Icon name="lucide:search" class="size-3.5 shrink-0 text-muted-foreground" />
			<input
				type="search"
				bind:value={search}
				placeholder={t('Search queue…')}
				aria-label={t('Search queue')}
				class="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground [@media(pointer:coarse)]:text-base"
			/>
			{#if search !== ''}
				<button
					type="button"
					class="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
					aria-label={t('Clear')}
					onclick={() => (search = '')}
				>
					<Icon name="lucide:x" class="size-3" />
				</button>
			{/if}
		</div>

		{#if startable.length > 0}
			<Cluster gap="xs" class="shrink-0" data-run-now>
				<Combobox
					class="w-48"
					options={startable.map((a) => ({
						value: a.name,
						label: automationName(a.name),
						description: a.description ? t(a.description) : ''
					}))}
					value={chosen}
					placeholder={t('Choose an automation')}
					on_change={(next) => (chosen = next)}
				/>
				<Button
					class="h-8 px-2.5 text-xs"
					disabled={chosen === null}
					onclick={() => chosen !== null && fork(runNow(chosen))}
				>
					{t('Run now')}
				</Button>
			</Cluster>
		{/if}
	</div>
{/snippet}

{#snippet runsFooter()}
	<div
		class="flex w-full items-center justify-between gap-2 text-micro text-muted-foreground tabular-nums"
	>
		<span>
			{queueRows.length}
			{queueRows.length === 1 ? t('root') : t('roots')}
			·
			{totalStepCount}
			{totalStepCount === 1 ? t('row') : t('rows')}
		</span>
	</div>
{/snippet}

{#snippet runsBody()}
	<div class="flex h-full min-h-0 flex-1 flex-col gap-2">
		{#if error !== null}
			<p
				role="alert"
				class="shrink-0 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
			>
				{error}
			</p>
		{/if}

		{#if !ready}
			<div role="status" aria-busy="true" aria-label={t('Loading…')}>
				<TableSkeleton />
			</div>
		{:else}
			<Table
				{ctx}
				of={queueRows}
				key="command-center-queue"
				chrome="integrated"
				toolbar={false}
				header={runsHeader}
				footer={runsFooter}
				controlled
				row_detail={queueNestedDetail}
				has_row_detail={(row) => row.descendants.length > 0}
				collapsible_detail
				default_detail_collapsed
				detail_open={(row) => row.autoExpand}
				on_open={(row) => openNode(row.node)}
				columns={[
					{ field: 'activity', label: t('Activity'), cell: queueActivityCell },
					{ field: 'status', label: t('Status'), cell: queueStatusCell, width: 155 },
					{ field: 'caller', label: t('Triggered by'), cell: queueCallerCell, width: 200 },
					{ field: 'cause', label: t('Cause'), cell: queueCauseCell, width: 105 },
					{ field: 'at', label: t('Activity at'), cell: queueAtCell, width: 215 },
					{
						field: 'id',
						label: t('Actions'),
						align: 'end',
						hide: 'narrow',
						cell: queueActionsCell,
						width: 88
					}
				]}
			>
				{#snippet empty()}
					<EmptyState
						variant="inset"
						icon="play"
						title={t('No queue activity yet.')}
						hint={t(
							'Automation runs, Norbius sessions, envoy threads and inference transcripts appear here.'
						)}
					/>
				{/snippet}
			</Table>
		{/if}
	</div>
{/snippet}

{#snippet automationNameCell({ row }: { row: AutomationRow; value: unknown })}
	<div class="min-w-0">
		<div class="truncate font-medium text-foreground">{row.name}</div>
		{#if row.item.description}
			<div class="truncate text-meta">{t(row.item.description)}</div>
		{/if}
	</div>
{/snippet}

{#snippet automationLastRunCell({ row }: { row: AutomationRow; value: unknown })}
	{#if row.last_run === null}
		<span class="text-muted-foreground">—</span>
	{:else}
		{@const last = row.last_run}
		<button
			type="button"
			onclick={(event) => {
				event.stopPropagation();
				on_run(last.id);
			}}
			class="inline-flex items-center gap-1.5 text-xs underline-offset-4 hover:underline"
		>
			<span
				class={last.status === 'failed'
					? 'font-medium text-destructive'
					: last.status === 'succeeded'
						? 'font-medium text-tone-success-text'
						: 'text-muted-foreground'}
			>
				{words(last.status)}
			</span>
			<span class="text-muted-foreground tabular-nums">
				· {time_ago(last.finished_at ?? last.due_at, fuselage.locale)}
			</span>
		</button>
	{/if}
{/snippet}

{#snippet automationStatusCell({ row }: { row: AutomationRow; value: unknown })}
	{#if row.can_toggle}
		<button
			type="button"
			role="switch"
			aria-checked={row.enabled}
			aria-label={t('Toggle {name}').replace('{name}', row.name)}
			disabled={togglingAutomation === row.handle}
			data-automation-toggle={row.handle}
			onclick={(event) => {
				event.stopPropagation();
				fork(toggleAutomation(row.item, !row.enabled));
			}}
			class="inline-flex items-center gap-2 rounded-md text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
		>
			<span
				class={[
					'relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full transition-colors',
					row.enabled ? 'bg-primary' : 'bg-muted-foreground/30'
				]}
			>
				<span
					class={[
						'inline-block size-3 rounded-full bg-background transition-transform',
						row.enabled ? 'translate-x-4' : 'translate-x-0.5'
					]}
				></span>
			</span>
			<span class={row.enabled ? 'text-foreground' : 'text-muted-foreground'}>
				{row.enabled ? t('On') : t('Off')}
			</span>
		</button>
	{:else}
		<Badge variant="outline" class={row.enabled ? '' : 'text-muted-foreground'}>
			{row.enabled ? t('On') : t('Off')}
		</Badge>
	{/if}
{/snippet}

{#snippet automationActionsCell({ row }: { row: AutomationRow; value: unknown })}
	{#if row.can_run}
		<Button
			variant="outline"
			class="h-7 px-2.5 text-xs"
			data-automation-run={row.handle}
			onclick={(event: MouseEvent) => {
				event.stopPropagation();
				fork(runNow(row.handle));
			}}
		>
			{t('Run now')}
		</Button>
	{/if}
{/snippet}

{#snippet automationsBody()}
	<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-queue-automations>
		{#if error !== null}
			<p
				role="alert"
				class="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
			>
				{error}
			</p>
		{/if}
		{#if automationsRead.loading && automationsRead.current === undefined}
			<div role="status" aria-busy="true" aria-label={t('Loading…')}>
				<TableSkeleton />
			</div>
		{:else}
			<Table
				{ctx}
				of={automationRows}
				key="queue_automations"
				chrome="integrated"
				on_open={(row) => {
					if (on_automation !== undefined) on_automation(row.handle);
				}}
				toolbar={{
					title: t('Automations'),
					description: t(
						'Job automations declared in workspace source. Administrators can turn scheduled and event-triggered jobs off without a release.'
					)
				}}
				columns={[
					{ field: 'name', label: t('Automation'), cell: automationNameCell },
					{ field: 'triggers', label: t('Triggers') },
					{ field: 'last_run', label: t('Last run'), cell: automationLastRunCell },
					{ field: 'enabled', label: t('Status'), cell: automationStatusCell },
					{ field: 'id', label: t('Actions'), hide: 'narrow', cell: automationActionsCell }
				]}
			>
				{#snippet empty()}
					<EmptyState
						variant="inset"
						icon="play"
						title={t('No job automations')}
						hint={t('Scheduled, event-triggered, and manual job automations appear here.')}
					/>
				{/snippet}
			</Table>
		{/if}
	</div>
{/snippet}

{#snippet disabledPill()}
	{#if disabledCount > 0}
		<div class="shrink-0" data-queue-disabled-pill>
			<button
				type="button"
				onclick={() => on_tab?.('automations')}
				class="inline-flex h-7 items-center gap-1.5 rounded-full border border-tone-warning-border bg-tone-warning-bg px-2.5 text-xs font-medium text-tone-warning-text tabular-nums transition-colors hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
			>
				<Icon name="lucide:triangle-alert" class="size-3.5 shrink-0" />
				<span>
					{disabledCount === 1
						? t('1 automation turned off')
						: t('{n} automations turned off').replace('{n}', String(disabledCount))}
				</span>
			</button>
		</div>
	{/if}
{/snippet}

<div class="flex h-full min-h-0 flex-1 flex-col gap-2">
	{#if on_tab !== undefined}
		<Tabs
			level={2}
			value={tab}
			{...disabledCount > 0 ? { trailing: disabledPill } : {}}
			on_value_change={(next) => {
				if (next === 'runs' || next === 'automations') on_tab(next);
			}}
			class="min-h-0 flex-1"
			tabs={[
				{ name: 'runs', title: t('Runs'), icon: 'lucide:play', body: runsBody },
				{
					name: 'automations',
					title:
						jobAutomations.length > 0
							? `${t('Automations')} (${jobAutomations.length})`
							: t('Automations'),
					icon: 'concept:automations',
					body: automationsBody
				}
			]}
		/>
	{:else}
		{@render runsBody()}
	{/if}
</div>

{#if run !== null && one !== null}
	{@const w = warnings(one)}
	{@const input = fuselage.automations?.[one.automation]?.input}
	<DetailSheet
		{ctx}
		memory="run"
		title={`${automationName(one.automation)} · ${words(one.status)}`}
		acts={acts(one)}
		on_close={() => on_run(null)}
		fields={[
			{ label: t('Triggered by'), value: triggerOf(one.trigger) },
			{ label: t('Cause'), value: causeWord(one.cause) },
			{ label: t('Status'), value: words(one.status) },
			{ label: t('Due'), value: when(one.due_at) },
			{
				label: t('Last seen running'),
				value: one.alive_at === null ? undefined : when(one.alive_at)
			},
			{ label: t('Attempts'), value: one.attempt_count },
			{
				label: t('Error'),
				value:
					one.error === null
						? undefined
						: `${one.error.code}${'message' in one.error && one.error.message ? `: ${one.error.message}` : ''}`
			},
			{ label: t('Warnings'), value: w.length === 0 ? undefined : w.join('\n') },
			{ label: t('Progress'), value: one.progress ?? undefined },
			{
				label: t('Input'),
				value: one.detail === 'full' ? one.input : undefined,
				kind: input === undefined ? { kind: 'json' } : { kind: 'object', fields: input }
			},
			{
				label: t('Result'),
				value: one.detail === 'full' ? one.result : undefined,
				kind: { kind: 'json' }
			}
		]}
	>
		{#snippet summary()}
			{#if oneAncestors.length > 0 || oneFallbackCaller !== null}
				<div class="grid gap-1.5" data-run-caller-chain>
					<p class="text-meta">{t('Called by')}</p>
					<div class="flex flex-wrap items-center gap-1 text-xs">
						{#if oneAncestors.length > 0}
							{#each oneAncestors as ancestor, index (ancestor.key)}
								{#if index > 0}
									<Icon name="lucide:chevron-right" class="size-3 text-muted-foreground" />
								{/if}
								<button
									type="button"
									class="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-foreground hover:bg-muted"
									onclick={() => openNode(ancestor)}
								>
									<Icon name={CATEGORY_ICONS[ancestor.category]} class="size-3" />
									<span class="max-w-44 truncate">{labelOf(ancestor)}</span>
								</button>
							{/each}
						{:else if oneFallbackCaller !== null}
							<button
								type="button"
								class="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-foreground hover:bg-muted"
								onclick={() =>
									oneFallbackCaller.kind === 'run'
										? on_run(oneFallbackCaller.id)
										: on_conversation?.(oneFallbackCaller.id)}
							>
								<Icon
									name={oneFallbackCaller.kind === 'run' ? 'concept:automations' : 'lucide:monitor'}
									class="size-3"
								/>
								<span>{oneFallbackCaller.label}</span>
							</button>
						{/if}
					</div>
				</div>
			{/if}
			{#if oneChildren.length > 0}
				<div class="grid gap-1.5" data-run-children>
					<p class="text-meta">{t('Child activity')}</p>
					<ul class="grid gap-1">
						{#each oneChildren as child (child.key)}
							<li>
								<button
									type="button"
									class="flex w-full items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-left text-xs hover:bg-muted/40"
									onclick={() => openNode(child)}
								>
									<span class="flex min-w-0 items-center gap-1.5">
										<Icon name={CATEGORY_ICONS[child.category]} class="size-3.5 shrink-0" />
										<span class="truncate font-medium">{labelOf(child)}</span>
									</span>
									<span class="shrink-0 text-muted-foreground">{words(child.status)}</span>
								</button>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
			{#if one?.files?.length}
				<div class="grid gap-2" data-run-output-files>
					<p class="text-meta">{t('Files')}</p>
					<Show
						{ctx}
						kind={{ kind: 'file', accept: ['*/*'], max: '1024GiB', many: true }}
						value={one.files}
						readonly
					/>
				</div>
			{/if}
		{/snippet}
		{#if one.logs !== undefined}
			<div class="grid gap-2" data-run-logs>
				<p class="text-meta">{t('Logs')}</p>
				{#if typeof one.logs === 'string'}
					<p class="text-meta text-destructive">{one.logs}</p>
				{:else if one.logs.length === 0}
					<p class="text-meta">{t('No log lines')}</p>
				{:else}
					<LogViewer
						{ctx}
						rows={runLogEntries}
						columns={[{ key: 'event', label: t('Event'), width: '9rem', hide_narrow: true }]}
						filter={{
							view: runLogView,
							catalog: runLogCatalog,
							model: '$run_logs',
							capabilities: BACKEND_FILTER_CAPABILITIES,
							local: true
						}}
						histogram={false}
						{...one.status === 'running' ? { live: true } : {}}
						on_pivot={(pivot) => applyPivotFilter(runLogView, pivot)}
						export_name={`run-${one.id}`}
						class="max-h-96"
					/>
				{/if}
			</div>
		{/if}
	</DetailSheet>
{/if}

<!-- Automation detail sheet (`/workspace/command-center/queue/automations/<name>`) -->
<Sheet
	open={openedJobAutomation !== null}
	title={openedJobAutomation === null ? t('Automation') : automationName(openedJobAutomation.name)}
	memory="queue-automation"
	on_open_change={(next) => {
		if (!next && openedJobAutomation !== null) on_automation?.(null);
	}}
>
	{#if openedJobAutomation !== null}
		{@const item = openedJobAutomation}
		<Stack gap="lg" class="pb-6 text-sm" data-automation-detail={item.name}>
			<div class="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
				<div class="min-w-0 flex-1">
					<code class="font-mono text-xs text-muted-foreground">{item.name}</code>
					{#if item.description}
						<p class="mt-1 text-meta">{t(item.description)}</p>
					{/if}
				</div>
				<Inline gap="sm" align="center" class="shrink-0">
					{#if item.can_toggle}
						<button
							type="button"
							role="switch"
							aria-checked={item.enabled}
							aria-label={t('Toggle {name}').replace('{name}', automationName(item.name))}
							disabled={togglingAutomation === item.name}
							data-automation-detail-toggle
							onclick={() => fork(toggleAutomation(item, !item.enabled))}
							class="inline-flex items-center gap-2 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
						>
							<span
								class={[
									'relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full transition-colors',
									item.enabled ? 'bg-primary' : 'bg-muted-foreground/30'
								]}
							>
								<span
									class={[
										'inline-block size-3 rounded-full bg-background transition-transform',
										item.enabled ? 'translate-x-4' : 'translate-x-0.5'
									]}
								></span>
							</span>
							<span>{item.enabled ? t('On') : t('Off')}</span>
						</button>
					{:else}
						<Badge variant="outline">{item.enabled ? t('On') : t('Off')}</Badge>
					{/if}
					{#if item.can_run}
						<Button onclick={() => fork(runNow(item.name))} data-automation-detail-run>
							{t('Run now')}
						</Button>
					{/if}
				</Inline>
			</div>

			{#if !item.enabled}
				<div
					role="status"
					class="flex items-start gap-2 rounded-md border border-tone-warning-border bg-tone-warning-bg px-3 py-2 text-xs text-tone-warning-text"
				>
					<Icon name="lucide:pause-circle" class="mt-0.5 size-4 shrink-0" />
					<span>
						{t(
							'This automation is turned off. Scheduled runs, timers, and record triggers will not pick it up.'
						)}
					</span>
				</div>
			{/if}

			<Stack gap="xs">
				<h3 class="text-overline">{t('Triggers')}</h3>
				{#if item.triggers.length === 0}
					<p class="text-meta">{t('Manual start only.')}</p>
				{:else}
					<ul class="space-y-1.5 text-xs text-foreground">
						{#each item.triggers as trigger, idx (`${trigger.kind}-${idx}`)}
							<li class="rounded-md border border-border bg-card px-3 py-2 font-mono">
								{formatTrigger(trigger)}
							</li>
						{/each}
					</ul>
				{/if}
			</Stack>

			<Stack gap="xs">
				<h3 class="text-overline">{t('Queue state')}</h3>
				<Inline gap="md" class="text-xs tabular-nums">
					<span>
						<span class="text-muted-foreground">{t('Waiting')}:</span>
						<strong class="font-medium text-foreground">{item.waiting_count}</strong>
					</span>
					<span>
						<span class="text-muted-foreground">{t('Running')}:</span>
						<strong class="font-medium text-foreground">{item.running_count}</strong>
					</span>
				</Inline>
			</Stack>

			<Stack gap="xs">
				<h3 class="text-overline">{t('Policies')}</h3>
				{#if item.policies.length === 0}
					<p class="text-meta">—</p>
				{:else}
					<div class="flex flex-wrap gap-1.5">
						{#each item.policies as policy (policy)}
							{#if admin && on_navigate !== undefined}
								<button
									type="button"
									data-policy-chip={policy}
									onclick={() =>
										on_navigate(`/workspace/organization/policies/${encodeURIComponent(policy)}`)}
									class="inline-flex items-center gap-1 rounded-badge border border-border bg-muted/50 px-2 py-0.5 font-mono text-micro text-foreground transition-colors hover:border-border-active hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
								>
									<span>{policy}</span>
									<Icon name="lucide:arrow-up-right" class="size-3 text-muted-foreground" />
								</button>
							{:else}
								<Badge variant="outline" class="font-mono text-micro">{policy}</Badge>
							{/if}
						{/each}
					</div>
				{/if}
			</Stack>

			{#if item.last_run !== null}
				{@const last = item.last_run}
				<Stack gap="xs">
					<h3 class="text-overline">{t('Last run')}</h3>
					<button
						type="button"
						onclick={() => on_run(last.id)}
						class="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-left text-xs transition-colors hover:bg-surface-hover"
					>
						<span class="font-medium text-foreground">
							{words(last.status)} · {causeWord(last.cause)}
						</span>
						<span class="text-muted-foreground tabular-nums">
							{when(last.finished_at ?? last.due_at)}
						</span>
					</button>
				</Stack>
			{/if}
		</Stack>
	{/if}
</Sheet>

{#if entering !== null}
	<Dialog.Root
		open
		on_open_change={(next) => {
			if (!next) closeAutomationDialog();
		}}
	>
		<Dialog.Content class="max-w-xl" data-run-automation-form>
			<Dialog.Header>
				<Dialog.Title>{t('Run')} {automationName(entering.name)}</Dialog.Title>
				<Dialog.Description>
					{t('Fill in this automation’s input before it runs.')}
				</Dialog.Description>
			</Dialog.Header>
			<Form
				ctx={enteringCtx}
				of={{ automation: entering.name }}
				submit={t('Run')}
				on_outcome={() => {
					closeAutomationDialog();
					fork(automationsRead.refetch());
				}}
			/>
		</Dialog.Content>
	</Dialog.Root>
{/if}
