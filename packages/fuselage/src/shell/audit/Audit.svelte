<!--
	The command center's audit trail: a bounded, server-filtered view of the environment's separate
	host audit store, driven by the standard capability-restricted `ViewPopover` + `FilterSummary`
	(flat AND conditions, literal operands only, strict backend-supported operators, sort on `at`),
	keeping `<Table>` and the `<StructuredData mode="diff">` `DetailSheet` at `/workspace/command-center/audit/<id>`.
-->
<script lang="ts">
	import {
		Badge,
		Button,
		Combobox,
		complete,
		fieldHumanizer,
		FilterSummary,
		filterText,
		Icon,
		label,
		localizedOp,
		nodeParts,
		StructuredData,
		Table,
		ViewPopover,
		viewState,
		type Catalog,
		type Kind,
		type ModelExposure,
		type Offer,
		type UiContext
	} from '@norbital-ai/ui';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { Effect, Result, Schema } from 'effect';
	import { create_clipboard, Debounced } from '@norbital-ai/ui/behaviors';
	import { onDestroy, untrack } from 'svelte';
	import {
		AUDIT_ACTOR_KINDS,
		AUDIT_CATEGORIES,
		AUDIT_STATUSES,
		type AuditQuery
	} from '@norbital-ai/host-api';
	import type { AuditLine } from '../../decl/workspace-client.ts';
	import type { ShellApi } from '../api-types.ts';
	import AutoRefresh from '../AutoRefresh.svelte';
	import DetailSheet from '../DetailSheet.svelte';
	import { date_time } from '../i18n.ts';
	import {
		BACKEND_FILTER_CAPABILITIES,
		extractWherePredicates,
		fieldOffers,
		instantRangeOffers
	} from '../logs/entries.ts';
	import { phrase, verbOf } from '../logs/phrase.ts';

	let {
		ctx,
		api,
		admin,
		locale,
		catalog,
		audit_id = null,
		on_select,
		t
	}: {
		ctx: UiContext;
		api: Pick<ShellApi, 'audit' | 'settings'>;
		admin: boolean;
		locale: string;
		catalog: Readonly<Record<string, ModelExposure>>;
		/** Audit event id deep-linked from `/workspace/command-center/audit/<id>`. */
		audit_id?: string | null;
		on_select?: (id: string | null) => void;
		t: (key: string) => string;
	} = $props();

	const SIZES = [25, 50, 100, 200] as const;

	const statusName = (value: AuditLine['status']) =>
		t(
			value === 'pending_approval'
				? 'Pending approval'
				: value.charAt(0).toUpperCase() + value.slice(1)
		);
	const actorName = (value: AuditLine['actor']['kind']) =>
		t(value === 'api_key' ? 'API key' : value.charAt(0).toUpperCase() + value.slice(1));

	const auditCatalog = $derived<Catalog>({
		$audit: {
			label: ['action'],
			fields: {
				at: { kind: 'instant' },
				category: { kind: 'enum', values: [...AUDIT_CATEGORIES] },
				status: { kind: 'enum', values: [...AUDIT_STATUSES] },
				actor_kind: { kind: 'enum', values: [...AUDIT_ACTOR_KINDS] },
				actor_id: { kind: 'text' },
				action: { kind: 'text' },
				model: { kind: 'text' },
				record: { kind: 'text' },
				invocation: { kind: 'text' },
				run: { kind: 'text' }
			},
			relations: {}
		}
	});

	const auditOffers = $derived.by((): readonly Offer[] => {
		const eq = [{ op: 'eq', opLabel: t('is') }] as const;
		return [
			...instantRangeOffers(t('When'), t),
			...fieldOffers(
				'category',
				t('Category'),
				'enum',
				eq,
				AUDIT_CATEGORIES.map((v) => ({ value: v, label: t(v) }))
			),
			...fieldOffers(
				'status',
				t('Outcome'),
				'enum',
				eq,
				AUDIT_STATUSES.map((v) => ({ value: v, label: statusName(v) }))
			),
			...fieldOffers(
				'actor_kind',
				t('Actor type'),
				'enum',
				eq,
				AUDIT_ACTOR_KINDS.map((v) => ({ value: v, label: actorName(v) }))
			),
			...fieldOffers('actor_id', t('Actor ID'), 'text', eq),
			...fieldOffers('action', t('Action'), 'text', eq),
			...fieldOffers(
				'model',
				t('Model'),
				'text',
				eq,
				Object.keys(catalog)
					.toSorted()
					.map((m) => ({ value: m, label: label({ t }, m) }))
			),
			...fieldOffers('record', t('Record ID'), 'text', eq),
			...fieldOffers('invocation', t('Invocation ID'), 'text', eq),
			...fieldOffers('run', t('Run ID'), 'text', eq)
		];
	});

	const view = viewState(() => ctx, {
		key: () => 'audit',
		model: () => '$audit',
		catalog: () => auditCatalog,
		offers: () => auditOffers,
		initial_filter: () => ({
			at: { gte: { var: 'today - days(7)' }, lt: { var: 'today + days(1)' } }
		})
	});

	let text = $state('');
	let limit = $state<(typeof SIZES)[number]>(50);
	let copyState = $state<'idle' | 'copied' | { readonly error: string }>('idle');
	const words = new Debounced(() => text.trim(), 300);
	onDestroy(words.cancel);

	const query = $derived.by((): AuditQuery => {
		let since: string | undefined;
		let until: string | undefined;
		let category: AuditQuery['category'];
		let status: AuditQuery['status'];
		let actor_kind: AuditQuery['actor_kind'];
		let actor_id: string | undefined;
		let action: string | undefined;
		let model: string | undefined;
		let record: string | undefined;
		let invocation: string | undefined;
		let run: string | undefined;

		for (const [field, pred] of extractWherePredicates(view.where)) {
			if (field === 'at') {
				if (typeof pred['gte'] === 'string') since = pred['gte'];
				else if (typeof pred['gt'] === 'string') since = pred['gt'];
				if (typeof pred['lte'] === 'string') until = pred['lte'];
				else if (typeof pred['lt'] === 'string') until = pred['lt'];
			} else if (typeof pred['eq'] === 'string' && pred['eq'] !== '') {
				const val = pred['eq'];
				if (field === 'category') category = AUDIT_CATEGORIES.find((v) => v === val);
				else if (field === 'status') status = AUDIT_STATUSES.find((v) => v === val);
				else if (field === 'actor_kind') actor_kind = AUDIT_ACTOR_KINDS.find((v) => v === val);
				else if (field === 'actor_id') actor_id = val;
				else if (field === 'action') action = val;
				else if (field === 'model') model = val;
				else if (field === 'record') record = val;
				else if (field === 'invocation') invocation = val;
				else if (field === 'run') run = val;
			}
		}

		const order: 'newest' | 'oldest' = view.order[0]?.dir === 'asc' ? 'oldest' : 'newest';
		return {
			order,
			limit,
			...(since === undefined ? {} : { since }),
			...(until === undefined ? {} : { until }),
			...(category === undefined ? {} : { category }),
			...(status === undefined ? {} : { status }),
			...(actor_kind === undefined ? {} : { actor_kind }),
			...(actor_id === undefined ? {} : { actor_id }),
			...(action === undefined ? {} : { action }),
			...(model === undefined ? {} : { model }),
			...(record === undefined ? {} : { record }),
			...(invocation === undefined ? {} : { invocation }),
			...(run === undefined ? {} : { run }),
			...(words.current === '' ? {} : { text: words.current })
		};
	});

	const filterKey = $derived(JSON.stringify(query));
	let cursor = $state<{
		key: string;
		after: string | null;
		back: readonly (string | null)[];
	} | null>(null);
	const position = $derived(
		cursor?.key === filterKey ? cursor : { key: filterKey, after: null, back: [] }
	);
	const request = $derived({
		key: JSON.stringify([filterKey, position.after]),
		query: { ...query, ...(position.after === null ? {} : { after: position.after }) }
	});
	const requestKey = $derived(request.key);
	const page = observe_once(() => {
		const key = requestKey;
		const req = untrack(() => request.query);
		return !admin ? null : api.audit.list(req).pipe(Effect.map((page) => ({ key, page })));
	});

	const directory = observe_once(() => (admin ? api.settings() : null));
	const peopled = $derived(directory.current !== undefined || directory.error !== undefined);
	const answer = $derived(page.current?.key === request.key ? page.current.page : undefined);

	// URL-driven or local selection fallback (supports direct deep-links `/workspace/command-center/audit/<id>`).
	let localSelectedId = $state<string | null>(null);
	const activeId = $derived(on_select !== undefined ? audit_id : localSelectedId);
	const opened = observe_once(() => {
		const id = activeId;
		return !admin || id === null
			? null
			: api.audit.get(id).pipe(Effect.map((record) => ({ id, record })));
	});
	const detail = $derived(opened.current?.id === activeId ? opened.current?.record : undefined);
	const selected = $derived<AuditLine | null>(
		activeId === null ? null : (answer?.rows.find((item) => item.id === activeId) ?? detail ?? null)
	);

	const names = $derived(
		new Map(
			(directory.current?.members ?? []).map((member) => [
				member.id,
				member.name || member.email || member.phone || actorName('member')
			])
		)
	);
	const nameOf = (actor: AuditLine['actor']) =>
		(actor.kind === 'member' ? names.get(actor.id ?? '') : undefined) ||
		actor.label ||
		actorName(actor.kind);
	const error = $derived(page.error?.message ?? null);
	const when = (value: string) => date_time(value, locale);
	const named = (handle: string) => label({ t }, handle);
	const whatOf = (e: Pick<AuditLine, 'model' | 'action'>) =>
		e.model !== null
			? named(e.model)
			: [
					...new Set(
						e.action
							.split(', ')
							.filter((one) => one.includes('.'))
							.map((one) => named(one.slice(0, one.lastIndexOf('.'))))
					)
				].join(', ');
	const rows = $derived(
		(answer?.rows ?? []).map((row) => ({
			id: row.id,
			at: row.at,
			action: row.action,
			event: phrase(t, row.action),
			category: row.category,
			status: row.status,
			actor: peopled || row.actor.kind !== 'member' || row.actor.label ? nameOf(row.actor) : null,
			actor_kind: actorName(row.actor.kind),
			what: whatOf(row)
		}))
	);
	type AuditRow = (typeof rows)[number];

	const SYSTEM = new Set([
		'id',
		'revision',
		'created_at',
		'created_by',
		'updated_at',
		'updated_by',
		'fus_search',
		'fus_embedding',
		'fus_i18n'
	]);
	const Change = Schema.Struct({
		model: Schema.String,
		op: Schema.String,
		old: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
		new: Schema.NullOr(Schema.Record(Schema.String, Schema.Json))
	});
	const Payload = Schema.Struct({
		change: Schema.optionalKey(Change),
		records: Schema.optionalKey(Schema.Array(Change)),
		request: Schema.optionalKey(Schema.Json)
	});
	const Given = Schema.Struct({
		input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
	});
	type Change = typeof Change.Type;
	type Given = typeof Given.Type;
	const changed = (change: Change, given: Given | undefined) => {
		const declared = catalog[change.model]?.fields;
		const keep = (field: string) =>
			!SYSTEM.has(field) &&
			!declared?.[field]?.hidden &&
			(change.op !== 'create' || given?.input === undefined || Object.hasOwn(given.input, field));
		const before = Object.fromEntries(
			Object.entries(change.old ?? {})
				.filter(([field]) => keep(field))
				.map(([field, value]) => [field, value])
		);
		const after = Object.fromEntries(
			Object.entries(change.new ?? {})
				.filter(([field]) => keep(field))
				.map(([field, value]) => [field, value])
		);
		const kindOf = (field: string): Kind => declared?.[field] ?? { kind: 'json' };
		const fields = Object.fromEntries(
			[...new Set([...Object.keys(before), ...Object.keys(after)])].map((field) => [
				field,
				kindOf(field)
			])
		);
		const verb = verbOf(change.op);
		return {
			heading: t(`${verb} {what}`).replace('{what}', named(change.model)),
			before,
			after,
			kind: { kind: 'object' as const, fields }
		};
	};
	const changes = $derived.by(() => {
		if (detail === undefined || detail === null) return [];
		const decoded = Result.match(Schema.decodeUnknownResult(Payload)(detail.payload), {
			onSuccess: (payload) => payload,
			onFailure: () => null
		});
		if (decoded === null) return [];
		const given = Result.match(Schema.decodeUnknownResult(Given)(decoded.request), {
			onSuccess: (value) => value,
			onFailure: () => undefined
		});
		const list = [
			...(decoded.change === undefined ? [] : [decoded.change]),
			...(decoded.records ?? [])
		];
		return list.map((change) => changed(change, list.length === 1 ? given : undefined));
	});

	const selectId = (id: string | null) => {
		copyState = 'idle';
		if (on_select !== undefined) on_select(id);
		else localSelectedId = id;
	};
	const choose = (row: AuditRow) => selectId(row.id);
	const previous = () => {
		cursor = {
			key: filterKey,
			after: position.back.at(-1) ?? null,
			back: position.back.slice(0, -1)
		};
	};
	const next = () => {
		if (answer?.next !== null && answer?.next !== undefined)
			cursor = { key: filterKey, after: answer.next, back: [...position.back, position.after] };
	};
	const refresh = () => {
		cursor = null;
		fork(page.refetch());
	};
	const clipboard = create_clipboard({
		text: () => (detail === null || detail === undefined ? '' : JSON.stringify(detail, null, 2)),
		on_copy: (ok) => {
			copyState = ok
				? 'copied'
				: { error: t('Could not copy. Select and copy the payload below.') };
		}
	});
	const copy = Effect.fn('Audit.copy')(function* () {
		if (detail === null || detail === undefined) return;
		copyState = 'idle';
		yield* Effect.promise(() => clipboard.copy());
	});
	const auditChips = $derived.by(() => {
		const words = ctx.ui.fuselage ?? { t };
		const text = filterText(words);
		const human = fieldHumanizer(words);
		const opLabel = (op: string) => localizedOp(words, op);
		return view.rows.flatMap((node, index) =>
			complete(node)
				? [
						{
							index,
							parts: nodeParts(
								auditCatalog,
								'$audit',
								node,
								human,
								(_target, id) => id,
								opLabel,
								locale,
								text
							)
						}
					]
				: []
		);
	});
</script>

{#snippet at({ row }: { row: AuditRow })}
	<time datetime={row.at} title={when(row.at)} class="tabular-nums">{when(row.at)}</time>
{/snippet}
{#snippet event({ row }: { row: AuditRow })}
	<span class="flex min-w-0 items-center gap-2">
		<span class="truncate font-medium" title={row.action}>{row.event}</span>
		<Badge variant="outline" class="shrink-0" data-audit-category={row.category}
			>{t(row.category)}</Badge
		>
	</span>
{/snippet}
{#snippet what({ row }: { row: AuditRow })}
	<span class="truncate">{row.what === '' ? '—' : row.what}</span>
{/snippet}
{#snippet state({ row }: { row: AuditRow })}
	<span
		data-audit-status={row.status}
		class={['refused', 'failed', 'conflict'].includes(row.status)
			? 'text-destructive'
			: 'text-muted-foreground'}>{statusName(row.status)}</span
	>
{/snippet}
{#snippet actor({ row }: { row: AuditRow })}
	{#if row.actor === null}
		<span
			class="block h-3 w-24 animate-pulse rounded bg-muted motion-reduce:animate-none"
			aria-busy="true"
		></span>
	{:else}
		<span class="flex min-w-0 items-baseline gap-1.5" title={`${row.actor} (${row.actor_kind})`}>
			<span class="truncate">{row.actor}</span>
			{#if row.actor !== row.actor_kind}<span class="shrink-0 text-meta">{row.actor_kind}</span
				>{/if}
		</span>
	{/if}
{/snippet}
{#snippet empty()}
	<div class="flex flex-col items-center gap-1 px-4 py-12 text-center" aria-live="polite">
		<p class="text-sm font-medium">
			{page.loading
				? t('Loading audit events…')
				: error !== null
					? t('Audit events could not be loaded')
					: t('No events match these filters')}
		</p>
		{#if !page.loading && error === null}<p class="text-meta">
				{t('Try a wider date range or clear a filter.')}
			</p>{/if}
	</div>
{/snippet}
{#snippet pager()}
	<div class="flex w-full flex-wrap items-center justify-between gap-2" data-audit-pager>
		<span class="px-1 tabular-nums" aria-live="polite">
			{page.loading
				? ''
				: error !== null
					? t('Events unavailable')
					: t('{n} events · Page {page}')
							.replace('{n}', String(rows.length))
							.replace('{page}', String(position.back.length + 1))}
		</span>
		<div class="flex items-center gap-1">
			<Combobox
				variant="ghost"
				class="w-28"
				searchable={false}
				aria-label={t('Events per page')}
				options={SIZES.map((n) => ({
					value: String(n),
					label: t('{n} / page').replace('{n}', String(n))
				}))}
				value={String(limit)}
				on_change={(value) => {
					limit = SIZES.find((n) => String(n) === value) ?? 50;
				}}
			/>
			<Button
				size="icon"
				variant="ghost"
				aria-label={t('Previous page')}
				hint={t('Previous page')}
				disabled={page.loading || position.back.length === 0}
				onclick={previous}
			>
				<Icon name="lucide:chevron-left" class="size-4" />
			</Button>
			<Button
				size="icon"
				variant="ghost"
				aria-label={t('Next page')}
				hint={t('Next page')}
				disabled={page.loading || answer === undefined || answer.next === null}
				onclick={next}
			>
				<Icon name="lucide:chevron-right" class="size-4" />
			</Button>
		</div>
	</div>
{/snippet}

{#snippet auditHeader()}
	<div class="flex flex-col" data-audit-toolbar>
		<div
			class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card px-2 py-1.5"
		>
			<ViewPopover
				{ctx}
				{view}
				catalog={auditCatalog}
				model="$audit"
				sortable={['at']}
				capabilities={BACKEND_FILTER_CAPABILITIES}
			/>
			<div
				class="flex h-8 min-w-36 flex-1 items-center gap-1.5 rounded-sm border border-border-control bg-surface-input px-2 focus-within:border-ring/70"
			>
				<Icon name="lucide:search" class="size-3.5 shrink-0 text-muted-foreground" />
				<input
					type="search"
					bind:value={text}
					placeholder={t('Search audit events and payloads')}
					aria-label={t('Search audit events and payloads')}
					class="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground [@media(pointer:coarse)]:text-base"
					data-audit-search
				/>
				{#if text !== ''}
					<button
						type="button"
						class="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
						aria-label={t('Clear')}
						onclick={() => (text = '')}
					>
						<Icon name="lucide:x" class="size-3" />
					</button>
				{/if}
			</div>
			<div class="flex shrink-0 items-center gap-1.5">
				<AutoRefresh {t} on_refresh={refresh} />
				<button
					type="button"
					class="grid size-8 shrink-0 place-items-center rounded-sm border border-border bg-card text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-45"
					aria-label={t('Refresh audit events')}
					title={t('Refresh audit events')}
					disabled={page.loading}
					onclick={refresh}
					data-audit-refresh
				>
					<Icon
						name="lucide:refresh-cw"
						class={page.loading ? 'size-3.5 animate-spin' : 'size-3.5'}
					/>
				</button>
			</div>
		</div>
		{#if auditChips.length > 0}
			<div
				class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-2.5 py-1.5 text-xs"
			>
				{#each auditChips as chip (chip.index)}
					<span
						class="inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-card px-2 py-0.5 text-xs"
					>
						<FilterSummary parts={chip.parts} />
						<button
							type="button"
							class="text-muted-foreground transition-colors hover:text-foreground"
							aria-label={t('Remove filter')}
							onclick={() => view.setRows(view.rows.filter((_, idx) => idx !== chip.index))}
						>
							×
						</button>
					</span>
				{/each}
				<button
					type="button"
					class="text-xs text-muted-foreground transition-colors hover:text-foreground"
					onclick={() => view.clear()}
				>
					{t('Clear')}
				</button>
			</div>
		{/if}
	</div>
{/snippet}

<div class="flex h-full min-h-0 flex-1 flex-col gap-2">
	{#if (admin ? error : t('Administrator access required.')) !== null}<p
			role="alert"
			class="shrink-0 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
		>
			{admin ? error : t('Administrator access required.')}
		</p>{/if}
	{#if admin}
		<div class="flex min-h-0 min-w-0 flex-1 flex-col" aria-busy={page.loading} data-audit-table>
			<Table
				{ctx}
				of={rows}
				key="audit-events"
				chrome="integrated"
				toolbar={false}
				header={auditHeader}
				controlled
				{empty}
				footer={pager}
				columns={[
					{ field: 'event', label: t('Event'), cell: event },
					{ field: 'at', label: t('When'), cell: at, width: 205 },
					{ field: 'what', label: t('What'), cell: what, width: 210 },
					{ field: 'actor', label: t('Who'), cell: actor, width: 220 },
					{ field: 'status', label: t('Outcome'), cell: state, width: 130 }
				]}
				on_open={choose}
			/>
		</div>
	{/if}
</div>

{#if admin && activeId !== null}
	<DetailSheet
		{ctx}
		memory="audit"
		title={selected !== null ? phrase(t, selected.action) : t('Audit event')}
		on_close={() => selectId(null)}
		fields={selected === null
			? []
			: [
					{ label: t('When'), value: when(selected.at) },
					{ label: t('Outcome'), value: statusName(selected.status) },
					{
						label: t('Who'),
						value: `${nameOf(selected.actor)} (${actorName(selected.actor.kind)})`
					},
					{ label: t('What'), value: whatOf(selected) || undefined },
					{ label: t('Category'), value: t(selected.category) },
					{ label: t('Recorded'), value: when(selected.recorded_at) }
				]}
	>
		<section class="flex min-w-0 flex-col gap-3" aria-label={t('Changes')}>
			<h2 class="text-sm font-medium">{t('Changes')}</h2>
			{#if opened.error}<p role="alert" class="text-sm text-destructive">{opened.error.message}</p>
				<Button variant="outline" class="self-start" onclick={() => fork(opened.refetch())}
					>{t('Retry')}</Button
				>
			{:else if detail === undefined}<p role="status" class="text-meta">{t('Loading changes…')}</p>
			{:else if detail === null}<p role="status" class="text-meta">
					{t('This audit event is no longer available.')}
				</p>
			{:else if changes.length === 0}<p role="status" class="text-meta">
					{t('No field changes were recorded for this event.')}
				</p>
			{:else}
				{#each changes as change}
					<div class="flex min-w-0 flex-col gap-1" data-audit-change>
						<p class="text-sm font-medium">{change.heading}</p>
						{#if Object.keys(change.before).length === 0 && Object.keys(change.after).length === 0}<p
								class="text-meta"
							>
								{t('No field changes were recorded for this event.')}
							</p>
						{:else}
							<StructuredData
								{ctx}
								before={change.before}
								kind={change.kind}
								value={change.after}
								mode="diff"
								changes_only
								name={change.heading}
							/>
						{/if}
					</div>
				{/each}
			{/if}
			{#if detail !== null && detail !== undefined && selected !== null}
				<details class="rounded-md border bg-muted/20 px-3 py-2" data-audit-raw>
					<summary class="cursor-pointer text-xs font-medium"
						>{t('Event details and payload')}</summary
					>
					<div class="mt-2 flex flex-col gap-2">
						<dl class="grid grid-cols-1 gap-1 text-xs sm:grid-cols-2">
							{#each [{ label: t('Event ID'), value: selected.id }, { label: t('Operation ID'), value: selected.operation_id }, { label: t('Invocation ID'), value: selected.invocation }, { label: t('Transaction ID'), value: selected.transaction }, { label: t('Run ID'), value: selected.run }, { label: t('Approval ID'), value: selected.approval }, { label: t('Record ID'), value: selected.record }, { label: t('Revision'), value: selected.revision }, { label: t('Payload bytes'), value: selected.payload_bytes }] as entry (entry.label)}
								{#if entry.value !== undefined && entry.value !== null}
									<div class="flex min-w-0 gap-2">
										<dt class="shrink-0 text-meta">{entry.label}</dt>
										<dd class="min-w-0 wrap-anywhere font-mono">{entry.value}</dd>
									</div>
								{/if}
							{/each}
						</dl>
						<div class="flex items-center justify-between gap-2">
							<span class="text-meta">{t('Payload')}</span>
							<Button variant="outline" onclick={() => fork(copy())}>
								<Icon
									name={copyState === 'copied' ? 'lucide:check' : 'lucide:copy'}
									class="size-3.5"
								/>{copyState === 'copied' ? t('Copied') : t('Copy event JSON')}
							</Button>
						</div>
						<div aria-label={t('Full event payload')} class="max-h-[50dvh] overflow-auto">
							<StructuredData {ctx} value={detail.payload} name={t('Payload')} />
						</div>
					</div>
				</details>
			{/if}
			{#if typeof copyState === 'object'}<p role="alert" class="text-xs text-destructive">
					{copyState.error}
				</p>{/if}
		</section>
	</DetailSheet>
{/if}
