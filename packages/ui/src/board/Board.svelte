<!--
@component
A live kanban board of a model's records in lanes by a state, enum or relation field; dropping a card on another lane updates that field, and a refusal rolls it back.
@example
<Board {ctx} of="job" by="status" card={['title', 'assignee']} />
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import type {
		ModelKey,
		FieldOf,
		OrderByOf,
		PolicyFieldOf,
		PolicyModelRowOf,
		PolicyOf,
		PolicyReadModelOf,
		PolicyRecordFieldOf,
		PolicyWhereOf,
		RecordFieldOf,
		RowOf,
		Values,
		WhereOf
	} from '../model/types.js';
	import type { Json } from '../client/contract.js';
	import type { Toolbar, ToolbarItem } from '../model/ViewToolbar.svelte';

	/** A lane: its `by` value (for a relation, the target id), a label, and for a relation its `Where` (default `eq`). */
	export type Lane =
		| import('@norbital-ai/store/kind').Value
		| { value: import('@norbital-ai/store/kind').Value; label: string; where?: Json };
	/** The props of `Board`, typed by the model `of` and policy context `ctx`. */
	export type BoardProps<
		C = ModelKey,
		F = FieldOf<C>,
		K = RecordFieldOf<C>,
		Ctx extends UiContext = UiContext
	> = {
		/** The page context (`ctx`), passed whole. */
		ctx: Ctx;
		/** The model whose records are the cards, read in the viewer's query (`default` when held, else the first named query they hold): a card holds only that query's fields. */
		of: PolicyReadModelOf<C, PolicyOf<Ctx>>;
		/** The lane field: a `state`, an `enum` or a relation. */
		by: F;
		/** At most four fields (a heavy one is then read), or a snippet. */
		card:
			| readonly []
			| readonly [K]
			| readonly [K, K]
			| readonly [K, K, K]
			| readonly [K, K, K, K]
			| Snippet<[{ row: PolicyModelRowOf<C, PolicyOf<Ctx>> }]>;
		/** Required for a relation `by`; otherwise the lanes the aggregate finds, in value order. */
		lanes?: readonly Lane[];
		/**
		 * A lane's title in its header, in place of its dot, label and count (`null` while searching or recounting); the
		 * select and expand controls stay.
		 */
		lane_header?: Snippet<
			[{ value: import('@norbital-ai/store/kind').Value; label: string; count: number | null }]
		>;
		/** Opening a card (a card that stands for another record); default its own record. */
		on_open?: (id: string) => void;
		/**
		 * Desktop lanes per row. Unset is a horizontal reel. Phones always page one lane at a time,
		 * including boards with an explicit desktop grid.
		 */
		columns?: number;
		/** The author's fixed scope (never clearable); the viewer's filter is ANDed under it. */
		where?: WhereOf<C> & PolicyWhereOf<C, PolicyOf<Ctx>>;
		/** Seed rows of the view popover the viewer may edit or clear. */
		initial_filter?: WhereOf<C> & PolicyWhereOf<C, PolicyOf<Ctx>>;
		/** The cards' order within each lane; a viewer's sort replaces it (lane order stays the lanes'). */
		order_by?: OrderByOf<C>;
		/** Cards each lane loads per page (default 25); the next page loads as the lane scrolls near its end. */
		page_size?: number;
		/** The chrome (`ViewToolbar`): title, description, search, filter and sort (a sort orders the cards within each lane), actions, New. */
		toolbar?: Toolbar<RowOf<C>>;
		/** The URL parameter prefix; defaults to `of`. */
		key?: string;
		/** The view's walkthrough landmark; its New button is `<landmark>:new` and its actions menu `<landmark>:actions`. */
		landmark?: string;
	};
</script>

<script lang="ts" generics="C extends ModelKey, Ctx extends UiContext = UiContext">
	import { format_value as show } from '../kinds/kind.js';
	import { Effect, Predicate, Queue, Stream } from 'effect';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';

	import { fork } from '../effect/index.js';
	import { Button } from '../primitives/button/index.js';
	import Checkbox from '../primitives/checkbox/checkbox.svelte';
	import { watch as watchRead } from '../read/live.svelte.js';
	// Each lane loads infinitely: live keyset pages read by its lane condition, the next one as the lane scrolls near its end
	//; lane counts are one aggregate. A drop is one generated `update` of `by`,
	// painted optimistically and rolled back by a refusal, which shows on the board.
	import {
		create_auto_scroll,
		create_lane_pager,
		create_selection,
		Debounced,
		register_shortcut_scope,
		watch
	} from '../behaviors/index.js';
	import { onDestroy, untrack } from 'svelte';
	import TabStrip from '../primitives/tabs/tab-strip.svelte';
	import Combobox from '../primitives/combobox/combobox.svelte';
	import { currentSearchParams, replaceSearchParams } from '../utilities/url.js';
	import { edgesFrom, tone } from '../kinds/kind.js';
	import { provide_model, use_enum_text } from '../model/context.js';
	import { fuselage_of } from '../client/context.js';
	import { orderOf, sortable } from '../filter/order.js';
	import { actOutcome, notify } from '../actions/outcome.js';
	import { toast } from '../toast/toast.svelte.js';
	import { and } from '../filter/scope.js';
	import { flat } from '../read/aggregate.js';
	import { label, lowerLead, msg } from '../text/messages.js';
	import { frozen } from '../approval/row.js';
	import { listRequest } from '../relations/select.js';
	import { page_of, READ_LIMIT, request_json } from '../read/request.js';
	import { type ReadState } from '../read/state.js';
	import { viewState } from '../filter/view-state.svelte.js';
	import ViewToolbar, { selectionEnabled } from '../model/ViewToolbar.svelte';
	import BulkActions from '../model/BulkActions.svelte';
	import SelectionBar from '../table/SelectionBar.svelte';
	import BoardLane from './BoardLane.svelte';
	import BoardLaneDialog from './BoardLaneDialog.svelte';
	import ReadGate from '../read/ReadGate.svelte';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import * as Dialog from '../primitives/dialog/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { open_record } from '../record/navigation.js';
	import { matchesDraftPartition, type LocalDraft } from '../form/local-drafts.kernel.js';
	import { localCreateDrafts } from '../form/local-drafts.svelte.js';

	let {
		ctx,
		of,
		by,
		card,
		lanes,
		lane_header,
		on_open,
		columns,
		where,
		initial_filter,
		order_by,
		page_size = 25,
		toolbar = {},
		key,
		landmark
	}: BoardProps<
		C,
		PolicyFieldOf<C, PolicyOf<Ctx>>,
		PolicyRecordFieldOf<C, PolicyOf<Ctx>>,
		Ctx
	> = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	provide_model(() => of);
	const words = use_enum_text(() => ctx);
	// a lane of an enum or state value is named in its words
	const laneText = (v: import('@norbital-ai/store/kind').Value) =>
		typeof v === 'string' && ['enum', 'state'].includes(kinds.catalog?.[of]?.fields[by]?.kind ?? '')
			? words(v, by)
			: show(v, fuselage.locale);
	const catalog = $derived(kinds.catalog ?? {});
	const selectable = $derived(selectionEnabled(toolbar, catalog[of]));
	const urlKey = $derived(key ?? of);
	const view = viewState(() => ctx, {
		key: () => urlKey,
		model: () => of,
		catalog: () => catalog,
		initial_filter: () => initial_filter
	});
	const scope = $derived(and(where, view.where));
	const order = $derived(view.order.length > 0 ? orderOf(view.order) : order_by);
	// the search is the lanes' (aggregate counts have none, so a searching board hides them); persisted in URL as `?<key>.q`
	let q = $state(untrack(() => currentSearchParams().get(`${key ?? of}.q`) ?? ''));
	const debouncedSearch = new Debounced(() => q, 300);
	onDestroy(debouncedSearch.cancel);
	const search = $derived(debouncedSearch.current.trim());
	watch(
		() => ({ k: urlKey, text: search }),
		({ k, text }) => {
			const params = currentSearchParams();
			const paramKey = `${k}.q`;
			const existing = params.get(paramKey) ?? '';
			if (existing === text) return;
			const next = new URLSearchParams(params);
			if (text === '') next.delete(paramKey);
			else next.set(paramKey, text);
			replaceSearchParams(next);
		}
	);
	type SelectedId = RowOf<C>['id'] & Parameters<ToolbarItem<RowOf<C>>['run']>[0][number];
	const recordId = (id: RowOf<C>['id']): id is SelectedId =>
		typeof id === 'string' && id.trim() !== '';
	const selected = new SvelteSet<SelectedId>();
	const loaded = new SvelteMap<
		symbol,
		{ lane: string; ids: readonly SelectedId[]; rows: readonly (RowOf<C> & Values)[] }
	>();
	const loadedIds = $derived([...new Set([...loaded.values()].flatMap((entry) => entry.ids))]);
	const cardSelection = create_selection({
		order: () => loadedIds,
		mode: 'multiple',
		selected: () => [...selected],
		on_change: (keys) => {
			selected.clear();
			for (const id of keys) {
				const foundId = loadedIds.find((candidate) => candidate === id);
				if (foundId !== undefined) selected.add(foundId);
			}
		}
	});
	const laneIds = (lane: string) => [
		...new Set(
			[...loaded.values()].filter((entry) => entry.lane === lane).flatMap((entry) => entry.ids)
		)
	];
	const laneSelection = (lane: string) => {
		const ids = laneIds(lane);
		return {
			empty: ids.length === 0,
			all: ids.length > 0 && ids.every((id) => selected.has(id)),
			some: ids.some((id) => selected.has(id))
		};
	};
	type SelectionFetchState =
		| { readonly kind: 'idle' }
		| { readonly kind: 'selecting'; readonly revision: number }
		| { readonly kind: 'error'; readonly message: string };
	let selectionFetch = $state<SelectionFetchState>({ kind: 'idle' });
	let selectionRevision = 0;
	const clearSelection = () => {
		selectionRevision++;
		cardSelection.clear();
		selectionFetch = { kind: 'idle' };
	};
	const toggle = (id: SelectedId, on: boolean) => {
		if (selectionFetch.kind !== 'idle') {
			if (selectionFetch.kind === 'selecting') selectionRevision++;
			selectionFetch = { kind: 'idle' };
		}
		if (on !== selected.has(id)) cardSelection.toggle(id);
	};
	const toggleLane = (lane: string, on: boolean) => {
		for (const id of laneIds(lane)) toggle(id, on);
	};
	const selectCard = (id: RowOf<C>['id'], on: boolean) => {
		if (recordId(id)) toggle(id, on);
	};
	const registerRows = (lane: string, page: symbol, rows: readonly (RowOf<C> & Values)[]) => {
		loaded.set(page, { lane, rows, ids: rows.map((row) => row.id).filter(recordId) });
		return () => loaded.delete(page);
	};
	const laneStructure = $derived(JSON.stringify({ of, by, lanes }));
	const selectionScope = $derived(JSON.stringify({ of, by, where: scope, order, search, lanes }));
	watch(() => [selectionScope, q, selectable], clearSelection, { lazy: true });
	const fields = $derived(typeof card === 'function' ? [] : card);
	const exporter = $derived({
		fields,
		labels: fields.map((f) => label(fuselage, of, f)),
		read: () =>
			fuselage
				.query(
					request_json(
						listRequest(
							kinds.catalog,
							of,
							{ where: scope, order_by: order, search: search || undefined, limit: READ_LIMIT },
							fields,
							fields,
							true
						)
					)
				)
				.pipe(Effect.map((answer) => page_of(answer, of)?.rows ?? []))
	});

	// lane values and counts: one aggregate by `by` (the one-shot count applies per lane)
	let countsInvalid = $state(false);
	let countsRevision = 0;
	let refreshCounts = () => {};
	const countsRead = watchRead(() => {
		const model = of,
			field = by,
			where = scope;
		const read = () => {
			const revision = countsRevision;
			return fuselage
				.aggregate(model, {
					by: [field],
					count: true,
					all: true,
					...(where === undefined ? {} : { where })
				})
				.pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							countsInvalid = revision !== countsRevision;
						})
					)
				);
		};
		const changes = Stream.callback<void>(
			(queue) =>
				Effect.acquireRelease(
					Effect.sync(() => {
						const refresh = () => {
							Queue.offerUnsafe(queue, undefined);
						};
						refreshCounts = refresh;
						return refresh;
					}),
					(refresh) =>
						Effect.sync(() => {
							if (refreshCounts === refresh) refreshCounts = () => {};
						})
				),
			{ bufferSize: 1, strategy: 'sliding' }
		);
		// The first count loads immediately. A burst of live lane changes triggers one recount.
		return Stream.concat(
			Stream.succeed(undefined),
			changes.pipe(Stream.debounce('30 seconds'))
		).pipe(Stream.mapEffect(read));
	});
	const found = $derived.by<
		ReadState<
			{
				value: import('@norbital-ai/store/kind').Value;
				label: string;
				where?: Json;
				count: number | null;
			}[]
		>
	>(() => {
		const countsReady = countsRead.state.kind === 'ready';
		// Declared lanes are known at mount: render them immediately so card pages load in parallel with counts.
		if (!countsReady && lanes === undefined) return countsRead.state;
		const rows = countsReady ? countsRead.state.value.rows.map(flat) : [];
		const counts = new Map(
			rows.map((row) => [JSON.stringify(row[by] ?? null), Number(String(row['count'] ?? 0))])
		);
		const configured = (
			lane: Lane
		): lane is {
			value: import('@norbital-ai/store/kind').Value;
			label: string;
			where?: Json;
		} => Predicate.isObject(lane) && 'value' in lane && typeof lane['label'] === 'string';
		const list =
			lanes === undefined
				? rows.map((row) => ({ value: row[by] ?? null, label: '' }))
				: lanes.map((lane) =>
						configured(lane)
							? {
									value: lane['value'],
									label: lane['label'],
									...(lane['where'] === undefined ? {} : { where: lane['where'] })
								}
							: { value: lane, label: '' }
					);
		return {
			kind: 'ready',
			value: list.map((lane) => ({
				...lane,
				label: lane.label || laneText(lane.value) || msg(fuselage, 'board.none'),
				count: !countsReady || countsInvalid ? null : (counts.get(JSON.stringify(lane.value)) ?? 0)
			}))
		};
	});
	const pager = create_lane_pager(
		() => (found.kind === 'ready' ? found.value.map((lane) => JSON.stringify(lane.value)) : []),
		() =>
			found.kind === 'ready'
				? JSON.stringify(found.value.find((lane) => (lane.count ?? 0) > 0)?.value)
				: undefined
	);
	// Preloaded lanes must never add unseen cards to the current page's bulk action.
	const pageIds = $derived(pager.active === undefined ? loadedIds : laneIds(pager.active));
	const loadedAll = $derived(pageIds.length > 0 && pageIds.every((id) => selected.has(id)));
	const matching = $derived(
		search === '' &&
			found.kind === 'ready' &&
			found.value.every((lane) => lane.count !== null) &&
			!lanes?.some((lane) => Predicate.isObject(lane) && lane['where'] !== undefined)
			? found.value.reduce((total, lane) => total + (lane.count ?? 0), 0)
			: null
	);
	function selectMatching() {
		if (selectionFetch.kind === 'selecting' || found.kind !== 'ready') return;
		const revision = ++selectionRevision;
		const current = selectionScope;
		const queryText = q;
		// Authored lanes can hide records outside the board, including through a relation's custom condition.
		const laneScope: Json | undefined =
			lanes === undefined
				? undefined
				: {
						or: found.value.map(
							(lane): Json =>
								lane.where ?? {
									[by]: lane.value === null ? { is_null: true } : { eq: lane.value }
								}
						)
					};
		selectionFetch = { kind: 'selecting', revision };
		const isCurrent = () =>
			selectionFetch.kind === 'selecting' &&
			selectionFetch.revision === revision &&
			current === selectionScope &&
			queryText === q;
		fork(
			// ids only: a plain read, not a model view (which reads every list field)
			fuselage
				.query(
					request_json({
						[of]: {
							where: and(scope, laneScope),
							search: search || undefined,
							fields: [],
							limit: READ_LIMIT
						}
					})
				)
				.pipe(
					Effect.tap((answer) =>
						Effect.sync(() => {
							if (!isCurrent()) return;
							for (const row of page_of(answer, of)?.rows ?? [])
								if (recordId(row.id)) selected.add(row.id);
							selectionFetch = { kind: 'idle' };
						})
					),
					Effect.catch((error) =>
						Effect.sync(() => {
							if (isCurrent()) selectionFetch = { kind: 'error', message: error.message };
						})
					)
				)
		);
	}
	const invalidateCounts = () => {
		countsRevision++;
		countsInvalid = true;
		refreshCounts();
	};
	// a lane's cards: the board's scope AND the lane's own condition (a relation lane's `where`, else `by` is its value)
	const laneWhere = (lane: { value: import('@norbital-ai/store/kind').Value; where?: Json }) =>
		and(
			scope,
			lane.where ?? {
				[by]: lane.value === null ? { is_null: true } : { eq: lane.value }
			}
		);
	// the lane expanded in the dialog, by its key; the button that opened it takes the focus back
	let expanded = $state<string | null>(null);
	let laneDialog = $state<HTMLDivElement | null>(null);
	let opener: HTMLElement | null = null;
	const expandedLane = $derived(
		found.kind === 'ready'
			? found.value.find((lane) => JSON.stringify(lane.value) === expanded)
			: undefined
	);

	watch(
		() => search,
		(current, previous) => {
			if (current === '' && previous !== undefined && previous !== '') invalidateCounts();
		}
	);

	// the drag in flight: the card(s) being dragged, its lane, and the lane under the pointer
	let dragged = $state<{
		card: HTMLElement;
		ids: readonly string[];
		from: string;
		fromValue: import('@norbital-ai/store/kind').Value;
		over: string | null;
	} | null>(null);
	const boardExposure = $derived(catalog[of]);
	const laneFieldKind = $derived(boardExposure?.fields[by]);
	const draftsByLane = $derived.by((): ReadonlyMap<string, readonly LocalDraft[]> => {
		if (found.kind !== 'ready' || found.value.length === 0) return new Map();
		const all = localCreateDrafts(fuselage.actor, of).filter((draft) =>
			matchesDraftPartition(draft, where)
		);
		if (all.length === 0) return new Map();
		const initialVal = laneFieldKind?.kind === 'state' ? laneFieldKind.initial : undefined;
		const validKeys = new Set(found.value.map((lane) => JSON.stringify(lane.value)));
		const fallbackKey =
			initialVal !== undefined && validKeys.has(JSON.stringify(initialVal))
				? JSON.stringify(initialVal)
				: JSON.stringify(found.value[0]?.value);
		const map = new Map<string, LocalDraft[]>();
		for (const draft of all) {
			const raw = draft.values[by] ?? draft.prefill[by] ?? initialVal;
			const candidate = raw !== undefined ? JSON.stringify(raw) : undefined;
			const targetKey =
				candidate !== undefined && validKeys.has(candidate) ? candidate : fallbackKey;
			if (targetKey === undefined) continue;
			const bucket = map.get(targetKey);
			if (bucket === undefined) map.set(targetKey, [draft]);
			else bucket.push(draft);
		}
		return map;
	});
	const boardReadonly = $derived(
		boardExposure?.grants !== undefined &&
			boardExposure.grants.update === 'unsupported' &&
			boardExposure.grants.create === 'unsupported' &&
			boardExposure.grants.delete === 'unsupported'
	);
	const canMoveLaneField = $derived.by(() => {
		const grant = boardExposure?.grants?.update;
		if (grant === 'denied' || grant === 'unsupported') return false;
		if (boardExposure?.update !== undefined && !boardExposure.update.columns.includes(by))
			return false;
		return true;
	});
	const laneMoveConditional = $derived(
		boardExposure?.grants?.update === 'conditional' ||
			(boardExposure?.grants?.conditional_columns?.includes(by) ?? false)
	);
	const createGrant = $derived(
		boardExposure?.grants !== undefined
			? boardExposure.grants.create
			: boardExposure?.create !== undefined
				? 'allow'
				: 'unsupported'
	);
	const createAllowed = $derived(createGrant === 'allow' || createGrant === 'conditional');
	const quickAddField = $derived.by<string | null>(() => {
		// Lane creation sends only a title and the lane. Respect a custom create flow and every required input.
		if (
			!createAllowed ||
			boardExposure === undefined ||
			(toolbar !== false && typeof toolbar.new === 'function')
		)
			return null;
		const createSpec = boardExposure.create;
		const writable = createSpec?.columns;
		if (!writable?.includes(by)) return null;
		const filled = new Set(createSpec?.filled ?? []);
		const isCandidate = (name: string): boolean =>
			name !== by &&
			!filled.has(name) &&
			writable.includes(name) &&
			boardExposure.fields[name]?.kind === 'text';
		const ordered = [
			...(typeof card === 'function' ? [] : card),
			...boardExposure.label,
			...Object.keys(boardExposure.fields)
		];
		for (const field of ordered) {
			if (!isCandidate(field)) continue;
			if (
				writable.every(
					(name) =>
						name === field ||
						name === by ||
						filled.has(name) ||
						(boardExposure.relations?.[name] ?? boardExposure.fields[name])?.optional === true
				)
			)
				return field;
		}
		return null;
	});
	const canQuickAdd = $derived(quickAddField !== null);
	type QuickAddState =
		| { readonly kind: 'closed' }
		| { readonly kind: 'editing'; readonly lane: string; readonly text: string }
		| { readonly kind: 'submitting'; readonly lane: string; readonly text: string };
	let quickAdd = $state<QuickAddState>({ kind: 'closed' });
	function openQuickAdd(laneKey: string): void {
		if (!canQuickAdd) return;
		quickAdd = { kind: 'editing', lane: laneKey, text: '' };
	}
	function cancelQuickAdd(): void {
		quickAdd = { kind: 'closed' };
	}
	function submitQuickAdd(laneValue: import('@norbital-ai/store/kind').Value): void {
		const titleField = quickAddField;
		if (titleField === null || quickAdd.kind !== 'editing') return;
		const text = quickAdd.text.trim();
		if (text === '') return;
		const laneKey = quickAdd.lane;
		quickAdd = { kind: 'submitting', lane: laneKey, text: quickAdd.text };
		fork(
			actOutcome(
				fuselage.act({
					[`${of}.create`]: [{ [titleField]: text, [by]: laneValue }]
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (outcome.kind === 'committed') {
							if (quickAdd.kind === 'submitting' && quickAdd.lane === laneKey) {
								quickAdd = { kind: 'closed' };
							}
							invalidateCounts();
						} else {
							notify(fuselage, outcome);
							if (
								outcome.kind === 'pending_approval' &&
								quickAdd.kind === 'submitting' &&
								quickAdd.lane === laneKey
							) {
								quickAdd = { kind: 'closed' };
							}
						}
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (quickAdd.kind === 'submitting' && quickAdd.lane === laneKey) {
							quickAdd = { kind: 'editing', lane: quickAdd.lane, text: quickAdd.text };
						}
					})
				)
			),
			(error) => toast.error(fuselage.t(error.message))
		);
	}
	register_shortcut_scope(
		'board',
		() => msg(fuselage, 'board.shortcuts'),
		() => [
			...(canMoveLaneField
				? [
						{ keys: 'shift+ArrowLeft', label: msg(fuselage, 'board.keyMovePrev') },
						{ keys: 'shift+ArrowRight', label: msg(fuselage, 'board.keyMoveNext') }
					]
				: []),
			...(canQuickAdd ? [{ keys: 'n', label: msg(fuselage, 'board.keyQuickAdd') }] : []),
			...(selectable ? [{ keys: 'Escape', label: msg(fuselage, 'table.clearSelection') }] : [])
		]
	);
	function laneDropState(
		fromValue: import('@norbital-ai/store/kind').Value,
		toValue: import('@norbital-ai/store/kind').Value
	): 'allow' | 'conditional' | 'forbidden' {
		if (!canMoveLaneField) return 'forbidden';
		if (JSON.stringify(fromValue) === JSON.stringify(toValue)) return 'allow';
		const k = laneFieldKind;
		if (k?.kind === 'state' && typeof fromValue === 'string' && typeof toValue === 'string') {
			const legal = edgesFrom(k, fromValue);
			if (!legal.includes(toValue)) return 'forbidden';
			const grantMoves = boardExposure?.grants?.moves?.[by];
			if (
				grantMoves !== undefined &&
				grantMoves !== 'all' &&
				!grantMoves.includes(`${fromValue}->${toValue}`)
			) {
				return 'forbidden';
			}
		}
		return laneMoveConditional ? 'conditional' : 'allow';
	}
	const isCardSelected = (id: string) => [...selected].some((s) => s === id);
	function dragStart(e: DragEvent) {
		if (e.defaultPrevented) return;
		if (!canMoveLaneField) {
			e.preventDefault();
			return;
		}
		if (!(e.target instanceof Element)) return;
		const el = e.target.closest<HTMLElement>('[draggable=true]'),
			from = el?.closest<HTMLElement>('[data-lane]')?.dataset['lane'],
			cardId = el?.dataset['boardCard'];
		if (!el || from === undefined || cardId === undefined) return;
		const laneObj =
			found.kind === 'ready'
				? found.value.find((l) => JSON.stringify(l.value) === from)
				: undefined;
		const ids = isCardSelected(cardId) && selected.size > 1 ? [...selected] : [cardId];
		dragged = { card: el, ids, from, fromValue: laneObj?.value ?? null, over: null };
		// dimmed after the browser has taken its drag image
		requestAnimationFrame(() => {
			if (dragged?.card === el) el.dataset['dragging'] = '';
		});
	}
	function dragEnd() {
		if (dragged) delete dragged.card.dataset['dragging'];
		dragged = null;
	}
	const placeholder = (host: HTMLElement) => {
		if (!dragged) return;
		const copy = dragged.card.cloneNode(true);
		if (!(copy instanceof HTMLElement)) return;
		copy.removeAttribute('draggable');
		copy.removeAttribute('tabindex');
		copy.removeAttribute('role');
		delete copy.dataset['dragging'];
		if (dragged.ids.length > 1) {
			const badge = document.createElement('span');
			badge.textContent = msg(fuselage, 'board.cardsCount', { n: dragged.ids.length });
			badge.className =
				'bg-brand text-brand-foreground pointer-events-none absolute top-2 right-2 rounded-full px-2 py-0.5 text-micro font-medium';
			copy.append(badge);
		}
		host.replaceChildren(copy);
	};

	const moveMany = (ids: readonly string[], lane: import('@norbital-ai/store/kind').Value) => {
		if (!canMoveLaneField || ids.length === 0) return;
		const allRows = [...loaded.values()].flatMap((page) => page.rows);
		const seen = new Set<string>();
		const targets = ids.flatMap((id) => {
			if (seen.has(id)) return [];
			seen.add(id);
			const row = allRows.find((r) => r.id === id);
			if (row === undefined || frozen(row)) return [];
			const curVal = row[by];
			if (JSON.stringify(curVal) === JSON.stringify(lane)) return [];
			if (laneDropState(curVal ?? null, lane) === 'forbidden') return [];
			return [row];
		});
		if (targets.length === 0) return;
		fork(
			actOutcome(
				fuselage.act({
					[`${of}.update`]: targets.map((target) => ({ target, set: { [by]: lane } }))
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (outcome.kind === 'committed') {
							if (targets.length > 1) {
								clearSelection();
								toast.success(msg(fuselage, 'board.movedCards', { n: targets.length }));
							}
						} else {
							notify(fuselage, outcome);
						}
					})
				)
			),
			(error) => toast.error(fuselage.t(error.message))
		);
	};
	const move = (id: string, lane: import('@norbital-ai/store/kind').Value) => moveMany([id], lane);
	const autoScroll = create_auto_scroll({ edge: 80, speed: 24 });
	onDestroy(autoScroll.stop);
	function drop(event: DragEvent, lane: import('@norbital-ai/store/kind').Value) {
		event.preventDefault();
		autoScroll.stop();
		const activeDrag = dragged;
		dragEnd();
		if (activeDrag !== null) {
			if (laneDropState(activeDrag.fromValue, lane) === 'forbidden') return;
			moveMany(activeDrag.ids, lane);
			return;
		}
		const id = event.dataTransfer?.getData('text/x-fuselage-id');
		if (id) moveMany(isCardSelected(id) && selected.size > 1 ? [...selected] : [id], lane);
	}
	// a lane's dot: a state or enum value's tone (the badge's colour); a relation's lanes have none
	const DOT = {
		neutral: 'bg-muted-foreground/60',
		info: 'bg-info',
		success: 'bg-success',
		warning: 'bg-warning',
		danger: 'bg-destructive'
	} as const;
	const byKind = $derived(catalog[of]?.fields[by]?.kind);
	const dotOf = (v: import('@norbital-ai/store/kind').Value) =>
		(byKind === 'state' || byKind === 'enum') && typeof v === 'string' ? DOT[tone(v)] : null;
	function edgeScroll(e: DragEvent) {
		e.preventDefault();
		autoScroll.update(e.clientX, e.clientY);
	}
</script>

<!-- like Table: fills a bounded parent; each lane scrolls inside itself, the board never grows its parent -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<section
	class="@container relative flex h-full min-h-72 min-w-0 flex-1 flex-col gap-2"
	{@attach ctx.ui.landmarks?.anchor(landmark)}
	data-view="board"
	data-selecting={selected.size > 0 ? 'true' : undefined}
	onkeydown={(e) => {
		if (e.key === 'Escape' && quickAdd.kind !== 'closed') {
			e.preventDefault();
			cancelQuickAdd();
			return;
		}
		if (e.key === 'Escape' && selected.size > 0) {
			e.preventDefault();
			clearSelection();
			return;
		}
		if (
			e.key === 'n' &&
			!e.metaKey &&
			!e.ctrlKey &&
			!e.altKey &&
			canQuickAdd &&
			!(
				e.target instanceof Element &&
				e.target.closest('input, textarea, select, [contenteditable]')
			)
		) {
			const laneEl =
				e.target instanceof Element ? e.target.closest<HTMLElement>('[data-lane]') : null;
			const laneKey = laneEl?.dataset['lane'];
			if (laneKey !== undefined) {
				e.preventDefault();
				openQuickAdd(laneKey);
				return;
			}
		}
		if (
			e.shiftKey &&
			(e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
			found.kind === 'ready' &&
			canMoveLaneField
		) {
			const cardEl =
				e.target instanceof Element ? e.target.closest<HTMLElement>('[data-board-card]') : null;
			const laneEl = cardEl?.closest<HTMLElement>('[data-lane]');
			const cardId = cardEl?.dataset['boardCard'];
			const laneKey = laneEl?.dataset['lane'];
			if (cardId !== undefined && laneKey !== undefined) {
				const list = found.value;
				const idx = list.findIndex((l) => JSON.stringify(l.value) === laneKey);
				if (idx >= 0) {
					const currentLane = list[idx];
					const step = e.key === 'ArrowRight' ? 1 : -1;
					for (let nextIdx = idx + step; nextIdx >= 0 && nextIdx < list.length; nextIdx += step) {
						const candidate = list[nextIdx];
						if (
							candidate !== undefined &&
							currentLane !== undefined &&
							laneDropState(currentLane.value, candidate.value) !== 'forbidden'
						) {
							e.preventDefault();
							moveMany(
								isCardSelected(cardId) && selected.size > 1 ? [...selected] : [cardId],
								candidate.value
							);
							break;
						}
					}
				}
			}
		}
	}}
>
	<ViewToolbar
		{ctx}
		{landmark}
		config={toolbar}
		model={of}
		{view}
		{catalog}
		author={where}
		sortable={sortable(catalog[of], true, catalog)}
		bind:q
		searchable={(catalog[of]?.search?.length ?? 0) > 0}
		selected={selectable ? [...selected] : undefined}
		on_settled={clearSelection}
		{exporter}
		locked={boardReadonly ? msg(fuselage, 'table.readonly') : false}
	/>
	{#key laneStructure}
		<ReadGate {ctx} state={found} what={label(fuselage, of)}>
			{#snippet skeleton()}
				<div class="flex gap-3 overflow-hidden pb-2">
					{#each [3, 2, 4] as n, i (i)}
						<div
							class="flex w-72 max-w-sm grow shrink-0 flex-col gap-2 rounded-control border border-border-lane bg-surface-lane p-[10px]"
						>
							<div
								class="bg-muted mx-[13px] h-4 w-24 animate-pulse rounded motion-reduce:animate-none"
							></div>
							{#each { length: n } as _, j (j)}<div
									class="bg-card h-20 animate-pulse rounded-sm border motion-reduce:animate-none"
								></div>{/each}
						</div>
					{/each}
				</div>
			{/snippet}
			{#snippet children(list)}
				{#if list.length === 0}
					<EmptyState
						variant="card"
						title={msg(fuselage, 'table.empty', { what: lowerLead(label(fuselage, of)) })}
					/>
				{:else}
					{@const mobileTabs = pager.paged && list.length > 1}
					{#if mobileTabs && lane_header}
						<TabStrip
							label={label(fuselage, of, by)}
							items={list.map((lane) => ({
								name: JSON.stringify(lane.value),
								title: lane.label,
								...(search === '' && lane.count !== null ? { count: lane.count } : {})
							}))}
							value={pager.active}
							on_value_change={pager.choose}
							class="shrink-0"
						/>
					{/if}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						{@attach pager.attach}
						data-lane-reel={pager.paged || undefined}
						class={pager.paged
							? 'min-h-0 flex-1 gap-3 pb-2'
							: columns === undefined
								? 'flex min-h-0 flex-1 snap-x gap-3 overflow-x-auto pb-2'
								: 'grid min-h-0 flex-1 auto-rows-fr snap-x gap-3 overflow-auto pb-2'}
						style:grid-template-columns={pager.grid(columns)}
						ondragover={edgeScroll}
						ondragstart={dragStart}
						ondragend={() => {
							autoScroll.stop();
							dragEnd();
						}}
					>
						{#each list as lane, position (JSON.stringify(lane.value))}
							{@const dot = dotOf(lane.value)}
							{@const laneKey = JSON.stringify(lane.value)}
							{@const picked = laneSelection(laneKey)}
							{@const dropState =
								dragged !== null && dragged.from !== laneKey
									? laneDropState(dragged.fromValue, lane.value)
									: null}
							{@const forbidden = dropState === 'forbidden'}
							{@const target =
								dragged !== null &&
								dragged.over === laneKey &&
								dragged.from !== laneKey &&
								!forbidden}
							<div
								role="list"
								class={[
									'group/lane flex min-h-0 flex-col gap-2 rounded-control border border-border-lane p-[10px] max-md:rounded-overlay max-md:pt-0 max-md:gap-1 ring-inset transition-[background-color,border-color,opacity,box-shadow] duration-[var(--motion-fast)] motion-reduce:transition-none',
									forbidden
										? 'bg-surface-lane opacity-45'
										: target
											? dropState === 'conditional'
												? 'border-dashed border-brand/70 bg-brand-muted/25 ring-brand/35 ring-1'
												: 'border-brand/60 bg-brand-muted/30 ring-brand/40 ring-1'
											: 'bg-surface-lane',
									pager.paged
										? ''
										: columns === undefined
											? 'w-72 max-w-sm grow shrink-0 snap-start'
											: 'min-w-0 snap-start'
								]}
								data-lane={laneKey}
								inert={pager.paged && pager.active !== laneKey}
								data-drop-target={target || undefined}
								data-drop-forbidden={forbidden || undefined}
								data-drop-conditional={(target && dropState === 'conditional') || undefined}
								ondragover={(e) => {
									if (forbidden) return;
									e.preventDefault();
									if (dragged !== null && dragged.over !== laneKey)
										dragged = { ...dragged, over: laneKey };
								}}
								ondragleave={(e) => {
									if (
										dragged !== null &&
										dragged.over === laneKey &&
										!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))
									)
										dragged = { ...dragged, over: null };
								}}
								ondrop={(e) => {
									if (forbidden) return;
									drop(e, lane.value);
								}}
							>
								{#if pager.render(laneKey, position)}
									<!-- Exact CSS box parity with card: 1px border + 12px horizontal padding keeps lane & card checkboxes pixel-aligned at every DPR -->
									<header
										class="flex min-h-6 items-center justify-between gap-2 border border-transparent px-[12px] text-[13px] font-medium"
									>
										{#if mobileTabs && !lane_header}
											<div class="flex min-w-0 items-center gap-1.5">
												{#if dot}<span
														class={['size-2 shrink-0 rounded-full', dot]}
														aria-hidden="true"
													></span>{/if}
												<Combobox
													variant="ghost"
													class="min-w-0 px-1 text-sm font-medium"
													aria-label={label(fuselage, of, by) + ', ' + lane.label}
													value={laneKey}
													options={list.map((item) => ({
														value: JSON.stringify(item.value),
														label: item.label,
														...(search === '' && item.count !== null
															? { suffix: String(item.count) }
															: {})
													}))}
													searchable={list.length > 8}
													readonly={false}
													on_change={(next) => {
														if (next !== null) pager.choose(next);
													}}
												/>
											</div>
										{:else if lane_header}{@render lane_header({
												value: lane.value,
												label: lane.label,
												count: search === '' ? lane.count : null
											})}{:else}<span class="flex min-w-0 items-center gap-1.5">
												{#if dot}<span
														class={['size-2 shrink-0 rounded-full', dot]}
														aria-hidden="true"
													></span>{/if}<span class="max-w-56 wrap-anywhere whitespace-normal">
													{lane.label}
												</span>{#if search === ''}<span
														class="text-muted-foreground shrink-0 text-xs tabular-nums"
														data-lane-count
													>
														{lane.count}
													</span>{/if}
											</span>{/if}
										<span class="flex shrink-0 items-center gap-1.5 pointer-coarse:gap-3.5">
											<Button
												size="icon"
												variant="ghost"
												class="size-6 text-muted-foreground opacity-0 transition-opacity group-hover/lane:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
												hint={msg(fuselage, 'board.expand', { lane: lane.label })}
												aria-label={msg(fuselage, 'board.expand', { lane: lane.label })}
												aria-haspopup="dialog"
												onclick={(e) => {
													opener = e.currentTarget;
													expanded = laneKey;
												}}
												data-lane-expand={laneKey}
											>
												<Glyph name="expand" class="size-3.5 pointer-coarse:size-4" />
											</Button>
											{#if selectable && !picked.empty}
												<Checkbox
													class="m-0 opacity-0 transition-opacity group-hover/lane:opacity-100 focus-visible:opacity-100 in-data-[selecting=true]:opacity-100 motion-reduce:transition-none"
													checked={picked.all}
													indeterminate={picked.some && !picked.all}
													aria-label={msg(fuselage, 'board.selectLane', {
														lane: lane.label
													})}
													on_checked_change={(on) => toggleLane(laneKey, on)}
													data-select-lane={laneKey}
												/>
											{/if}
										</span>
									</header>
									<div
										class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto [overflow-anchor:none]"
										data-lane-scroll
									>
										{#if target}<div
												class="pointer-events-none -mb-2 opacity-50 saturate-50"
												aria-hidden="true"
												data-drop-placeholder
												{@attach placeholder}
											></div>{/if}
										<BoardLane
											{ctx}
											{of}
											{card}
											{selectable}
											{selected}
											on_select={selectCard}
											on_rows={(page, rows) => registerRows(laneKey, page, rows)}
											lane={lane.label}
											order_by={order}
											search={search || undefined}
											{page_size}
											where={laneWhere(lane)}
											drafts={draftsByLane.get(laneKey) ?? []}
											on_change={() => invalidateCounts()}
											{on_open}
											moves={list
												.filter(
													(other) =>
														other !== lane && laneDropState(lane.value, other.value) !== 'forbidden'
												)
												.map((other) => ({
													label: other.label,
													move: (id) => move(id, other.value)
												}))}
										/>
									</div>
									{#if canQuickAdd && quickAddField !== null}
										<div class="shrink-0 pt-1">
											{#if quickAdd.kind !== 'closed' && quickAdd.lane === laneKey}
												<form
													class="flex flex-col gap-1.5"
													onsubmit={(e) => {
														e.preventDefault();
														submitQuickAdd(lane.value);
													}}
												>
													<input
														type="text"
														enterkeyhint="done"
														value={quickAdd.text}
														oninput={(e) => {
															if (quickAdd.kind === 'editing') {
																quickAdd = {
																	kind: 'editing',
																	lane: quickAdd.lane,
																	text: e.currentTarget.value
																};
															}
														}}
														disabled={quickAdd.kind === 'submitting'}
														placeholder={label(fuselage, of, quickAddField)}
														aria-label={label(fuselage, of, quickAddField)}
														data-lane-quick-add={laneKey}
														data-grant={createGrant === 'conditional' ? 'conditional' : undefined}
														class={[
															'border-border-control bg-card text-foreground placeholder:text-muted-foreground focus-visible:ring-ring h-7 min-w-0 w-full rounded-control border px-2 text-xs focus-visible:ring-2 focus-visible:outline-none disabled:opacity-50',
															createGrant === 'conditional' && 'border-dashed'
														]}
														{@attach (node) => {
															node.focus();
														}}
														onkeydown={(e) => {
															if (e.key === 'Escape') {
																e.preventDefault();
																e.stopPropagation();
																cancelQuickAdd();
															}
														}}
													/>
													<div class="flex items-center justify-end gap-1">
														<Button
															type="button"
															variant="ghost"
															class="h-7 px-2 text-xs pointer-coarse:min-h-9"
															disabled={quickAdd.kind === 'submitting'}
															data-lane-quick-add-cancel={laneKey}
															onclick={cancelQuickAdd}
														>
															{msg(fuselage, 'record.cancel')}
														</Button>
														<Button
															type="submit"
															variant="default"
															class="h-7 px-2.5 text-xs pointer-coarse:min-h-9"
															disabled={quickAdd.kind === 'submitting' ||
																quickAdd.text.trim() === ''}
															data-lane-quick-add-submit={laneKey}
														>
															{msg(fuselage, 'view.add')}
														</Button>
													</div>
												</form>
											{:else}
												<button
													type="button"
													onclick={() => openQuickAdd(laneKey)}
													data-lane-add={laneKey}
													data-grant={createGrant === 'conditional' ? 'conditional' : undefined}
													class={[
														'text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:ring-ring flex h-7 w-full cursor-pointer items-center gap-1 rounded-control border px-2 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none',
														createGrant === 'conditional'
															? 'border-border-control border-dashed'
															: 'border-transparent'
													]}
												>
													<Glyph name="plus" class="size-3.5 shrink-0" />
													<span>{msg(fuselage, 'view.add')}</span>
												</button>
											{/if}
										</div>
									{/if}
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			{/snippet}
		</ReadGate>
	{/key}
	<!-- Give the size-contained selection bar a definite width. On phones keep the last card above it. -->
	{#if selectable && selected.size > 0}
		<div
			class="bg-popover border-border-control text-muted-foreground shadow-deep absolute bottom-3 left-1/2 z-30 flex w-[min(38rem,calc(100%-1.5rem))] -translate-x-1/2 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2 py-1.5 text-xs max-md:static max-md:max-h-[35dvh] max-md:w-full max-md:shrink-0 max-md:translate-x-0 max-md:overflow-y-auto max-md:rounded-overlay max-md:shadow-none"
		>
			<SelectionBar
				{ctx}
				count={selected.size}
				all={loadedAll}
				{matching}
				busy={selectionFetch.kind === 'selecting'}
				range=""
				ask={{ model: of, ids: [...selected] }}
				on_page={(on) => {
					if (on) {
						for (const id of pageIds) toggle(id, true);
					} else {
						clearSelection();
					}
				}}
				on_matching={selectMatching}
				on_clear={clearSelection}
			>
				{#snippet actions()}
					<BulkActions
						{ctx}
						model={of}
						{catalog}
						config={toolbar}
						selected={[...selected]}
						waiting={[...loaded.values()].flatMap(({ rows }) =>
							rows.filter((row) => recordId(row.id) && selected.has(row.id) && frozen(row))
						).length}
						on_settled={clearSelection}
					/>
				{/snippet}
			</SelectionBar>
			{#if selectionFetch.kind === 'error'}<p
					role="alert"
					class="text-destructive basis-full px-1 text-xs"
					data-select-error
				>
					{selectionFetch.message}
				</p>{/if}
		</div>
	{/if}
	<!-- a lane expanded: its cards as a grid in a modal; Escape and the backdrop close it, and the focus goes back to its button -->
	<Dialog.Root
		open={expandedLane !== undefined}
		on_open_change={(open) => {
			if (!open) expanded = null;
		}}
	>
		<Dialog.Content
			bind:ref={laneDialog}
			class="flex h-[min(90dvh,56rem)] max-w-[min(72rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden bg-background p-0 outline-none [--dialog-pad:0px]"
			on_open_auto_focus={(e) => {
				e.preventDefault();
				laneDialog?.focus({ preventScroll: true });
			}}
			on_close_auto_focus={(e) => {
				e.preventDefault();
				opener?.focus();
			}}
			data-lane-dialog={expanded}
		>
			{#if expandedLane !== undefined}
				<BoardLaneDialog
					{ctx}
					{of}
					{card}
					label={expandedLane.label}
					dot={dotOf(expandedLane.value)}
					count={expandedLane.count}
					where={laneWhere(expandedLane)}
					drafts={draftsByLane.get(JSON.stringify(expandedLane.value)) ?? []}
					order_by={order}
					{search}
					{page_size}
					view_key={key ?? of}
					{selectable}
					{selected}
					on_select={selectCard}
					on_change={invalidateCounts}
					on_open={(id) => {
						// the record sheet layers under a modal: the dialog closes first, then the card opens as on the board
						expanded = null;
						if (on_open) on_open(id);
						else open_record(of, id);
					}}
				/>
			{/if}
		</Dialog.Content>
	</Dialog.Root>
</section>
