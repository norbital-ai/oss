<!--
@component
A paged, searchable, filterable grid of a model's records, a read's rows or a local array, with its toolbar; on a phone it becomes a card list.
@example
<Table {ctx} of="invoice" columns={['number', 'customer', 'total']} />
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import { Effect } from 'effect';
	import type {
		OrderByOf,
		Row,
		SourceColumns,
		SourceData,
		SourceRow,
		Values,
		ViewSource,
		WhereOf
	} from '../model/types.js';
	import type { Json } from '../client/contract.js';
	import type { OrderBy } from '../filter/order.js';
	import type { Where } from '@norbital-ai/store/kind';
	import type { Toolbar, ToolbarItem } from '../model/ViewToolbar.svelte';
	import type { Kind } from '../kinds/kind.js';

	type TableData<R extends Values> = SourceData<R>;
	/** A table's source: a model name, a native `fuselage.query` read request of one root, or a local row array. */
	export type TableSource<R extends Values = Values> = ViewSource<R>;
	/** The row a source yields: the model's caller row, the read's rows, or the array's element. */
	export type RowIn<S> = SourceRow<S>;
	/** The fields a column may name: a model's whole record (a heavy field is then read) and its many-relations (the
	 * related records, each `{ id, …label }`), else the row's. */
	export type ColumnsIn<S> = SourceColumns<S>;
	type ColumnOptions = {
		/** The value's declared kind, including numeric scale, for authored value columns. */
		kind?: Kind;
		/** The header text. Default: the field's catalogue label, else the humanized name. */
		label?: string;
		/** A tooltip on the header. */
		description?: string;
		/** The initial width in pixels; the viewer may resize it, and the layout remembers their width. */
		width?: number;
		/** `'narrow'` leaves the column out of the phone's card layout. */
		hide?: 'narrow';
		/** An inline input in each cell, for a local array with `on_change` and no custom `cell`. */
		edit?: true;
		/** `'end'` right-aligns in tabular figures; numeric kinds already do. */
		align?: 'start' | 'end';
	};
	type ColumnDefinition<R, K, F extends keyof K & string> = ColumnOptions & {
		/** The row field the column shows. */
		field: F;
		/** A custom cell, given the row, the field's value and its name; replaces the kind renderer. */
		cell?: Snippet<[{ row: R; value: K[F] | undefined; field: F }]>;
	};
	/** Catalogue columns have dynamic names and no authored, statically typed cell. */
	type AutomaticColumn = ColumnOptions & { field: string; cell?: never };
	/**
	 * A column's field name or configuration, preserving that field's type in a custom cell snippet.
	 * Without a custom cell, the kind renderer shows scalar values and relations show their target labels.
	 */
	export type Col<R = Row, K = R> = {
		[F in keyof K & string]-?: F | ColumnDefinition<R, K, F>;
	}[keyof K & string];
	/** A row's labelled native handler, optionally confirmed before it runs. */
	export type RowAction<R = Row> = {
		/** The button text in the row's action menu. */
		label: string;
		/** A confirmation question asked first; declining runs nothing. */
		confirm?: string;
		/** The handler; a returned Effect is run, and its failure is toasted. */
		run: (row: R) => Effect.Effect<unknown, Error> | void;
	};
	/** Typed by the source `of` names, including the native row and authored column field types. */
	export type TableProps<S = TableSource, R extends Values = RowIn<S>, K = ColumnsIn<S>> = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The rows: a model name (paged, filtered and sorted by the host, read in the viewer's output: `default` when held, else the first named output they hold), a `fuselage.query` read, or a local array. */
		of: S & TableSource<R & Partial<K>>;
		/** The columns in order. Default: every field the model exposes to the viewer. */
		columns?: readonly Col<R, K>[];
		/** The author's fixed scope: ANDed under every viewer filter, shown read-only in the view popover, never clearable. */
		where?: S extends string ? WhereOf<S> : Where;
		/** A fixed scope ANDed under every reader filter like `where`, but not shown in the view popover. */
		hidden_where?: S extends string ? WhereOf<S> : Where;
		/** Seed rows of the view popover the viewer may edit or clear; a cleared choice is kept in the URL. */
		initial_filter?: S extends string ? WhereOf<S> : Where;
		/** The initial sort; a viewer's sort replaces it and clearing restores it. */
		order_by?: S extends string ? OrderByOf<S> : OrderBy;
		/** Rows per page (default 25); the viewer's choice in the footer replaces it and is remembered. */
		page_size?: 10 | 25 | 50 | 100 | 200;
		/** Financial reports retain a horizontally scrollable grid on narrow screens. */
		layout?: 'responsive' | 'grid';
		/** The chrome: title, description, search, filter and sort, the actions menu and New (`ViewToolbar`). */
		toolbar?: Toolbar<R>;
		/** A host-backed page may supply its own cursor controls in place of the default range and pager. */
		footer?: Snippet;
		/** For a supplied row array, the caller owns filtering, sorting and paging; display those rows verbatim. */
		controlled?: S extends readonly Values[] ? boolean : never;
		/** A controlled local matrix inside another surface: content height, no card, toolbar or footer. */
		embedded?: S extends readonly Values[] ? boolean : never;
		/** Semantic row treatment, shared by the grid and narrow layout. */
		row_class?: (row: R) => string | undefined;
		/** An overlay at the row's right edge, sticky while scrolling; revealed on hover or keyboard focus. */
		row_trailing?: Snippet<[R]>;
		/** Per-row actions, in a menu at the row's end when there is more than one. */
		actions?: readonly RowAction<R>[];
		/** The URL parameter prefix; defaults to the source's name. */
		key?: string;
		/** Replaces the default empty state (which offers New when the viewer may create). */
		empty?: Snippet;
		/** A row click. Default: a model row opens its record sheet; other rows do not open. */
		on_open?: (row: R) => void;
		/** Local arrays only: editable when given; each change is a fresh array. */
		on_change?: S extends readonly Values[] ? (next: R[]) => void : never;
		/** Local arrays with `on_change`: the New button appends the row this returns. */
		add?: S extends readonly Values[] ? () => R : never;
		/** Local arrays with `on_change`: each row gets a Remove action. */
		remove?: S extends readonly Values[] ? boolean : never;
	};
	const localSource = <R extends Values>(value: TableSource<R>): value is readonly R[] =>
		Array.isArray(value);
	const tableInput = <R extends Values>(value: TableSource<R>) => {
		if (typeof value === 'string') return { _tag: 'model' as const, name: value };
		if (localSource(value)) return { _tag: 'local' as const, rows: value };
		return { _tag: 'read' as const, read: value };
	};
	const tableRows = <R extends Values>(value: TableData<R>): readonly R[] => {
		const array = (value: TableData<R>): value is readonly R[] => Array.isArray(value);
		return array(value) ? value : value.rows;
	};
</script>

<script lang="ts" generics="S extends TableSource">
	import { format_value as show, recordText } from '../kinds/kind.js';
	import { fork } from '../effect/index.js';
	import { getAllContexts, onDestroy, untrack } from 'svelte';
	import { MediaQuery, SvelteSet } from 'svelte/reactivity';
	import {
		create_selection,
		create_swipe_actions,
		create_table_columns,
		Debounced,
		register_control,
		rubber_band,
		watch as onChange_,
		type ReorderDragState
	} from '../behaviors/index.js';
	import { motion_duration } from '../behaviors/motion.js';
	import { currentSearchParams, replaceSearchParams } from '../utilities/url.js';
	import { Button } from '../primitives/button/index.js';
	import { confirm_action } from '../primitives/dialog/confirm.js';
	import Tooltip from '../primitives/tooltip/tooltip.svelte';
	import { virtual_list } from '../primitives/virtual/virtual.svelte.js';
	import { narrowViewport } from '../primitives/utils.js';
	import { likeWhere } from '../kinds/kind.js';
	import { KINDS } from '../kinds/registry.js';
	import { open_record } from '../record/navigation.js';
	import { provide_model } from '../model/context.js';
	import { optional_fuselage_of } from '../client/context.js';
	import type { ViewFuselage } from '../client/contract.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import ColumnMenu from './ColumnMenu.svelte';
	import ColumnResizeHandle from './ColumnResizeHandle.svelte';
	import RowCard from './RowCard.svelte';
	import RowMenu from './RowMenu.svelte';
	import SelectionBar from './SelectionBar.svelte';
	import TablePager from './TablePager.svelte';
	import { toast } from '../toast/toast.svelte.js';
	import { localExposure, matches, sortRows } from '../filter/local.js';
	import { orderOf, sortable } from '../filter/order.js';
	import { and, compact } from '../filter/scope.js';
	import { pageRead } from '../read/paging.js';
	import { like, valueAt } from '../cell/value.js';
	import { humanize, label, lowerLead, msg, catalogText } from '../text/messages.js';
	import { label_wave, labelled, listRequest, refOf, unref } from '../relations/select.js';
	import { page_of, READ_LIMIT, request_json, roots_of } from '../read/request.js';
	import {
		rangeText,
		readTableState,
		searchRows,
		writeTableState,
		type TableState
	} from './model.js';
	import { mapped, queryState, type Reading, type ReadState } from '../read/state.js';
	import { viewState } from '../filter/view-state.svelte.js';
	import ViewToolbar, { selectionEnabled } from '../model/ViewToolbar.svelte';
	import BulkActions from '../model/BulkActions.svelte';
	import ReadGate from '../read/ReadGate.svelte';
	import Value from '../cell/Value.svelte';
	import Overflow from '../cell/Overflow.svelte';
	import ApprovalAccent from '../approval/ApprovalAccent.svelte';
	import { approvalOf, approvalText } from '../approval/row.js';
	import Badge from '../primitives/badge/badge.svelte';

	let {
		ctx,
		of,
		columns: authoredColumns = [],
		where,
		hidden_where,
		initial_filter,
		order_by,
		page_size = 25,
		layout = 'responsive',
		toolbar = {},
		footer: customFooter,
		controlled: rawControlled,
		embedded: rawEmbedded,
		row_class,
		row_trailing,
		actions = [],
		key,
		empty,
		on_open,
		on_change: rawOnChange,
		add: rawAdd,
		remove: rawRemove
	}: TableProps<S, RowIn<S>, ColumnsIn<S>> = $props();
	const client = $derived(optional_fuselage_of(ctx));
	if (untrack(() => client === undefined && !localSource(of)))
		throw new Error('A view needs the shell: pass the page ctx with its ui.fuselage.');
	const host = () => {
		if (client === undefined) throw new Error('A remote table needs the shell.');
		return client;
	};
	const text: Pick<ViewFuselage, 't'> = $derived(client ?? { t: (key) => key });
	const kinds = $derived(ctx.ui.kinds);

	type ReadRow = RowIn<S> & Partial<ColumnsIn<S>>;
	// Keep the actual input's type alongside the tagged presentation; deriving only its name loses S.
	const input = $derived<S>(of);
	const tableSource = $derived(tableInput<ReadRow>(of));
	const kind = $derived(tableSource._tag === 'read' ? 'q' : tableSource._tag);
	const controlled = $derived(kind === 'local' && rawControlled === true);
	const embedded = $derived(kind === 'local' && rawEmbedded === true);
	const on_change = $derived<((next: RowIn<S>[]) => void) | undefined>(
		kind === 'local' ? rawOnChange : undefined
	);
	const add = $derived<(() => RowIn<S>) | undefined>(kind === 'local' ? rawAdd : undefined);
	const remove = $derived(kind === 'local' && rawRemove === true);
	const name = $derived(tableSource._tag === 'model' ? tableSource.name : '');
	const model = $derived(
		tableSource._tag === 'model'
			? tableSource.name
			: tableSource._tag === 'read'
				? (roots_of(tableSource.read.read)[0] ?? '')
				: ''
	);
	/** The columns as authored; a page may name only `of`, and every field the model exposes becomes a column. */
	type Column = Col<RowIn<S>, ColumnsIn<S>> | AutomaticColumn;
	const columns = $derived<readonly Column[]>(
		authoredColumns.length > 0
			? authoredColumns
			: Object.keys(kinds.catalog?.[model]?.fields ?? {}).map((field) => ({ field }))
	);

	const urlKey = $derived(key ?? (name || model || 'rows'));
	const fields = $derived([
		...new Set([
			...columns.map((c) => (typeof c === 'string' ? c : c.field)),
			...(kinds.catalog?.[model]?.record_label === undefined
				? []
				: (kinds.catalog?.[model]?.label_paths ?? kinds.catalog?.[model]?.label ?? []))
		])
	]);
	const colOf = <F extends keyof ColumnsIn<S> & string>(
		c: F | ColumnDefinition<RowIn<S>, ColumnsIn<S>, F> | AutomaticColumn
	): ColumnDefinition<RowIn<S>, ColumnsIn<S>, F> | AutomaticColumn =>
		typeof c === 'string' ? { field: c } : c;
	// a relation column (a FK or a many-relation) without an authored `cell` shows its targets' labels, read with the page
	// in the same statement (kind `model` only)
	const refs = $derived(
		kind === 'model'
			? columns.filter((c) => colOf(c).cell === undefined).map((c) => colOf(c).field)
			: []
	);
	// Authored row consumers keep their full row contract; ordinary cells need only their visible data.
	const projection = $derived.by(() => {
		if (
			!kinds.catalog?.[model] ||
			row_class ||
			row_trailing ||
			actions.length ||
			on_open ||
			columns.some((column) => colOf(column).cell !== undefined) ||
			fields.some(
				(field) => field.includes('.') || kinds.catalog?.[model]?.fields[field]?.kind === 'custom'
			)
		)
			return undefined;
		return [
			...new Set([
				...(kinds.catalog[model]?.fields['revision'] === undefined ? [] : ['revision']),
				...fields,
				...fields.flatMap((field) => {
					const kind = kinds.catalog?.[model]?.fields[field];
					return kind?.kind === 'money' &&
						typeof kind.currency === 'string' &&
						kinds.catalog?.[model]?.fields[kind.currency]
						? [kind.currency]
						: [];
				})
			])
		];
	});
	const tb = $derived(toolbar === false ? {} : toolbar);
	// search where the model declares search fields, else `like` over its label's text fields, or over a
	// local array's columns, or through `search.semantic` or a search index (the toolbar's `/<name>`)
	const exposed = $derived(kinds.catalog?.[model]);
	const indexed = $derived((exposed?.search?.length ?? 0) > 0);
	const byLabel = (q: string) =>
		indexed ? undefined : likeWhere(exposed, exposed?.label ?? [], q);
	const canSearch = $derived(
		!controlled &&
			(kind === 'local' ||
				(kind === 'model' &&
					(indexed ||
						byLabel('x') !== undefined ||
						exposed?.semantic === true ||
						exposed?.indexes !== undefined)))
	);
	const colByField = $derived(new Map(columns.map((c) => [colOf(c).field, c])));
	const kindOf = (f: string) => {
		const column = colByField.get(f);
		return (
			(column === undefined ? undefined : colOf(column).kind) ?? kinds.catalog?.[model]?.fields[f]
		);
	};
	const columnKinds = $derived.by(() => {
		const declared: Record<string, Kind> = {};
		for (const field of fields) {
			const kind = kindOf(field);
			if (kind !== undefined) declared[field] = kind;
		}
		return declared;
	});
	/** A number column reads right-aligned in tabular figures . */
	const numeric = (f: string) => {
		const column = colByField.get(f),
			fieldKind = kindOf(f);
		return (
			(column !== undefined && colOf(column).align === 'end') ||
			(fieldKind !== undefined && KINDS[fieldKind.kind].numeric)
		);
	};
	const colLabel = (c: Column) => colOf(c).label ?? fieldLabel(colOf(c).field);
	const fieldLabel = (f: string) =>
		model === '' ? (kindOf(f)?.label ?? humanize(f)) : label(text, model, f, kindOf(f)?.label);
	// the cells' enum and state words read this model's catalog keys
	provide_model(() => model);
	const canFilter = $derived(!controlled && (kind === 'model' || kind === 'local'));
	// the view popover's catalog: the caller's exposure, or a local array's columns (kinds from its values)
	const LOCAL = '$local';
	const source = $derived(kind === 'local' ? LOCAL : model);
	const catalog = $derived(
		kind === 'local'
			? {
					[LOCAL]: localExposure(
						tableSource._tag === 'local' ? tableSource.rows : [],
						fields,
						(f) => {
							const column = colByField.get(f);
							return column === undefined ? fieldLabel(f) : colLabel(column);
						}
					)
				}
			: kinds.catalog?.[model] !== undefined
				? kinds.catalog
				: {
						...kinds.catalog,
						[model]: localExposure([], fields, (f) => {
							const column = colByField.get(f);
							return column === undefined ? fieldLabel(f) : colLabel(column);
						})
					}
	);
	const sorts = $derived(
		!controlled && (kind === 'model' || kind === 'local')
			? sortable(catalog[source], kind !== 'local', catalog)
			: []
	);
	const vs = viewState(() => ctx, {
		key: () => urlKey,
		model: () => source,
		catalog: () => catalog,
		initial_filter: () => initial_filter,
		enabled: () => !controlled
	});
	// Local projections can drive bulk actions only when each row names a distinct, stable record.
	const localIds = $derived(
		kind === 'local'
			? (tableSource._tag === 'local' ? tableSource.rows : []).map((row) => row['id'])
			: []
	);
	const identified = $derived(
		kind !== 'local' ||
			(localIds.every((id) => typeof id === 'string' && id.trim() !== '') &&
				new Set(localIds).size === localIds.length)
	);
	const selectable = $derived(identified && selectionEnabled(toolbar, exposed));
	const contexts = getAllContexts(); // a New's sheet mounts outside the page; the page's create scope rides along
	const canNew = $derived(
		tb.new !== false &&
			kind === 'model' &&
			(typeof tb.new === 'function' || kinds.catalog?.[model]?.create !== undefined)
	);

	// ── the viewer's columns : order, widths, hidden and pinned columns, and the page size, managed by
	// `create_table_columns` (persisted per table in this browser, with fixed-layout width locking) ──
	const SIZES = [10, 25, 50, 100, 200] as const;
	const hasActions = $derived(actions.length > 0 || (kind === 'local' && !!on_change && !!remove));
	/** A finger scrolls wide tables sideways: touch moves columns from ColumnMenu rather than dragging headers. */
	const touch = new MediaQuery('pointer: coarse');
	let scrollPortEl = $state.raw<HTMLElement | null>(null);
	let tableEl = $state.raw<HTMLTableElement | null>(null);
	type ColumnDragState =
		| {
				readonly kind: 'dragging';
				readonly el: HTMLDivElement;
				visualX: number;
				visualY: number;
		  }
		| {
				readonly kind: 'settling';
				readonly field: string;
				readonly el: HTMLDivElement;
		  };
	let columnDrag = $state.raw<ColumnDragState | null>(null);
	const flipPrevLeft = new Map<string, number>();
	const flipAnims = new Map<string, Animation[]>();
	// Matches `--ease-spring-snappy` in base.css (WAAPI easing rejects CSS var() tokens).
	const FLIP_EASE =
		'linear(0, 0.0987, 0.2846, 0.4696, 0.6231, 0.7399, 0.8243, 0.8832, 0.9234, 0.9502, 0.9679, 0.9795, 0.987, 0.9918, 0.9948, 0.9967, 1)';

	function cancelFlipAnims(field: string) {
		const list = flipAnims.get(field);
		if (list === undefined) return;
		for (const anim of list) anim.cancel();
		flipAnims.delete(field);
	}

	function clearDragOverlay() {
		if (columnDrag !== null) {
			columnDrag.el.remove();
			columnDrag = null;
		}
		if (typeof document !== 'undefined') document.body.style.cursor = '';
	}

	function captureFlipPositions(_next: readonly string[], draggingField: string | null) {
		flipPrevLeft.clear();
		if (motion_duration(170) === 0) return;
		for (const field of cols.order) {
			if (field === draggingField) continue;
			const th = cols.header_el(field);
			if (th !== undefined) flipPrevLeft.set(field, th.getBoundingClientRect().left);
		}
		for (const field of cols.order) {
			if (field === draggingField) continue;
			cancelFlipAnims(field);
		}
	}

	function runFlipAnimation(next: readonly string[], draggingField: string | null) {
		const duration = motion_duration(170);
		if (duration === 0 || tableEl === null) {
			flipPrevLeft.clear();
			return;
		}
		for (const field of next) {
			if (field === draggingField) continue;
			const before = flipPrevLeft.get(field);
			const th = cols.header_el(field);
			if (before === undefined || th === undefined) continue;
			const deltaX = before - th.getBoundingClientRect().left;
			if (Math.abs(deltaX) < 0.5) continue;
			const cells = tableEl.querySelectorAll<HTMLElement>(
				`tbody td[data-column-cell="${CSS.escape(field)}"]`
			);
			const targets: HTMLElement[] = [th, ...cells];
			const anims: Animation[] = [];
			for (const el of targets) {
				if (typeof el.animate !== 'function') continue;
				anims.push(
					el.animate(
						[
							{ transform: `translate3d(${deltaX}px, 0, 0)` },
							{ transform: 'translate3d(0, 0, 0)' }
						],
						{ duration, easing: FLIP_EASE }
					)
				);
			}
			if (anims.length > 0) {
				flipAnims.set(field, anims);
				const last = anims.at(-1);
				if (last !== undefined) {
					last.onfinish = () => {
						if (flipAnims.get(field) === anims) flipAnims.delete(field);
					};
				}
			}
		}
		flipPrevLeft.clear();
	}

	function buildColumnOverlay(state: ReorderDragState, th: HTMLElement): HTMLDivElement | null {
		if (typeof document === 'undefined' || tableEl === null) return null;
		const scrollRect = scrollPortEl?.getBoundingClientRect();
		const tableRect = tableEl.getBoundingClientRect();
		const width = Math.max(64, Math.round(state.width || th.getBoundingClientRect().width));
		const maxHeight =
			scrollRect !== undefined ? Math.min(tableRect.height, scrollRect.height) : tableRect.height;

		const overlay = document.createElement('div');
		overlay.setAttribute('data-column-drag-overlay', state.key);
		overlay.className =
			'pointer-events-none fixed top-0 left-0 z-[9999] overflow-hidden rounded-none border border-[color-mix(in_oklab,var(--color-brand)_50%,var(--color-border))] bg-card text-xs text-foreground shadow-deep will-change-transform';
		overlay.style.width = `${width}px`;
		if (maxHeight > 0) overlay.style.maxHeight = `${Math.round(maxHeight)}px`;

		const head = document.createElement('div');
		head.className =
			'flex h-8 items-center border-b border-border bg-surface-table-header px-3 font-medium text-foreground';
		const labelWrap = th.firstElementChild?.cloneNode(true);
		if (labelWrap instanceof HTMLElement) {
			labelWrap.classList.add('w-full');
			head.append(labelWrap);
		} else {
			head.textContent = th.querySelector('[data-column-label]')?.textContent ?? th.textContent ?? '';
		}
		overlay.append(head);

		const cells = tableEl.querySelectorAll<HTMLElement>(
			`tbody td[data-column-cell="${CSS.escape(state.key)}"]`
		);
		let added = 0;
		for (const cellEl of cells) {
			if (added >= 30) break;
			const cellRect = cellEl.getBoundingClientRect();
			if (scrollRect !== undefined && (cellRect.bottom < scrollRect.top || cellRect.top > scrollRect.bottom)) {
				continue;
			}
			const item = document.createElement('div');
			const rowEl = cellEl.closest('tr');
			const rowSelected = rowEl?.hasAttribute('data-selected') ?? false;
			item.className = [
				'flex items-center border-b border-border/70 px-3 last:border-b-0',
				numeric(state.key) ? 'justify-end font-mono tabular-nums' : '',
				rowSelected ? 'bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))]' : 'bg-card'
			]
				.filter(Boolean)
				.join(' ');
			item.style.height = `${Math.max(28, Math.round(cellRect.height || 36))}px`;
			const inner = cellEl.firstElementChild?.cloneNode(true);
			if (inner instanceof HTMLElement) {
				inner.classList.add('min-w-0', 'w-full');
				item.append(inner);
			} else {
				item.textContent = cellEl.textContent?.trim() ?? '';
			}
			overlay.append(item);
			added++;
		}

		document.body.append(overlay);
		overlay.style.transform = `translate3d(${Math.round(state.origin_left)}px, ${Math.round(state.origin_top)}px, 0)`;
		return overlay;
	}

	const cols = create_table_columns({
		storage_key: () => `ui.table.${urlKey}`,
		columns: () =>
			columns.map((c) => {
				const def = colOf(c);
				return { field: def.field, label: colLabel(c), width: def.width };
			}),
		sizes: SIZES,
		default_size: () => page_size,
		selectable: () => selectable,
		has_actions: () => hasActions,
		active: () => grid && shownRows.length > 0,
		drag_disabled: () => touch.current,
		on_before_swap: captureFlipPositions,
		on_after_swap: runFlipAnimation,
		on_drag_start: (state, th) => {
			clearDragOverlay();
			const el = buildColumnOverlay(state, th);
			if (el === null) return;
			if (typeof document !== 'undefined') document.body.style.cursor = 'grabbing';
			columnDrag = {
				kind: 'dragging',
				el,
				visualX: state.origin_left,
				visualY: state.origin_top
			};
		},
		on_drag_move: (state) => {
			const active = columnDrag;
			if (active === null || active.kind !== 'dragging') return;
			const { min_x, max_x } = cols.partition_bounds(state.key);
			const rawX = state.pointer_x - state.grab_offset_x;
			let visualX = rawX;
			if (rawX < min_x) visualX = min_x + rubber_band(rawX - min_x, 16);
			else if (rawX > max_x) visualX = max_x + rubber_band(rawX - max_x, 16);
			const visualY = state.origin_top + rubber_band(state.pointer_y - state.start_y, 6);
			active.visualX = visualX;
			active.visualY = visualY;
			active.el.style.transform = `translate3d(${Math.round(visualX)}px, ${Math.round(visualY)}px, 0)`;
		},
		on_drag_end: (state) => {
			if (typeof document !== 'undefined') document.body.style.cursor = '';
			const active = columnDrag;
			if (active === null || active.kind !== 'dragging') return;
			const settling: ColumnDragState = { kind: 'settling', field: state.key, el: active.el };
			columnDrag = settling;
			const destRect = cols.header_el(state.key)?.getBoundingClientRect();
			const settleMs = motion_duration(140);
			const finish = () => {
				if (columnDrag === settling) columnDrag = null;
				active.el.remove();
			};
			if (settleMs === 0 || destRect === undefined || typeof active.el.animate !== 'function') {
				finish();
				return;
			}
			const anim = active.el.animate(
				[
					{
						transform: `translate3d(${Math.round(active.visualX)}px, ${Math.round(active.visualY)}px, 0)`,
						boxShadow: 'var(--shadow-deep)'
					},
					{
						transform: `translate3d(${Math.round(destRect.left)}px, ${Math.round(destRect.top)}px, 0)`,
						boxShadow: 'none'
					}
				],
				{ duration: settleMs, easing: FLIP_EASE, fill: 'forwards' }
			);
			anim.onfinish = finish;
			anim.oncancel = finish;
		}
	});
	const activeSlotField = $derived(
		cols.dragging ?? (columnDrag?.kind === 'settling' ? columnDrag.field : null)
	);
	const size = $derived(cols.size);
	// ── view state in the URL ──
	let st = $state<TableState>(
		untrack(() =>
			controlled ? { after: null, q: '' } : readTableState(currentSearchParams(), urlKey)
		)
	);
	let back = $state<(string | null)[]>([]);
	let qText = $state(untrack(() => st.q));
	// a search index the toolbar runs (`/<index>` and its input): its nearest rows, in its order, in place of the page
	let probe = $state<{ index: string; input: Json } | null>(null);
	type TableNotice = { readonly kind: 'info' | 'error'; readonly message: string };
	let notice = $state<TableNotice | null>(null);
	onChange_(
		() => (controlled ? null : writeTableState(currentSearchParams(), urlKey, st)),
		(next) => {
			if (next !== null) replaceSearchParams(next);
		}
	);
	const debouncedSearch = new Debounced(() => qText, 300);
	onDestroy(debouncedSearch.cancel);
	onChange_(
		() => debouncedSearch.current,
		(q) => {
			if (q !== st.q) restart({ q });
		}
	);
	const restart = (patch: Partial<TableState>) => {
		notice = null;
		st = { ...st, ...patch, after: null };
		back = [];
		clearSelection();
		win.reset();
	};
	// ── the page (cursor-only, live) ──
	const scope = $derived(and(and(where, hidden_where), vs.where));
	const order = $derived(vs.order.length > 0 ? orderOf(vs.order) : order_by);
	// a new scope (the author's or the viewer's filter) or sort starts from the first page with nothing selected; by
	// value, so an equal `where` re-created in place keeps both
	const pageScope = $derived(JSON.stringify([scope, order]));
	onChange_(
		() => pageScope,
		() => restart({}),
		{ lazy: true }
	);
	/** The page's search: the declared index's `search`, else a `where` over the label fields. */
	const searched = $derived(
		indexed
			? { where: scope, search: st.q || undefined }
			: { where: and(scope, byLabel(st.q)), search: undefined }
	);
	const page = $derived.by((): Reading<TableData<ReadRow>> | null => {
		const after = st.after ?? undefined;
		if (kind === 'model' && probe !== null)
			return mapped(
				host().source_query(
					input,
					request_json(
						listRequest(
							kinds.catalog,
							name,
							{
								search: { [probe.index]: probe.input },
								where: scope,
								limit: size,
								fields: projection
							},
							fields,
							refs
						)
					)
				),
				(answer) => page_of(answer, name)
			);
		// a later page stays live (its index is the pages behind it; a cursor restored from the URL has none)
		if (kind === 'model')
			return pageRead(
				name,
				(limit, at) =>
					host().source_query(
						input,
						request_json(
							listRequest(
								kinds.catalog,
								name,
								{ ...searched, order_by: order, limit, after: at, fields: projection },
								fields,
								refs
							)
						)
					),
				size,
				back.length > 0 ? back.length : null,
				after
			);
		if (tableSource._tag === 'read')
			return mapped(tableSource.read, (answer) => answer[model] ?? []);
		return null;
	});
	const pageState = $derived(queryState(page));
	onChange_(
		() => pageState,
		(s) => {
			if (s.kind === 'error' && s.code === 'bad_cursor') {
				restart({});
				notice = { kind: 'info', message: msg(text, 'table.bad_cursor') };
			}
		}
	);
	const local = $derived(
		kind === 'local'
			? controlled
				? tableSource._tag === 'local'
					? tableSource.rows
					: []
				: (() => {
						const searched = searchRows(
							tableSource._tag === 'local' ? tableSource.rows : [],
							st.q,
							fields
						);
						return sortRows(
							vs.rows.length === 0
								? searched
								: searched.filter((r) =>
										matches(r, { t: 'group', join: 'and', of: vs.rows }, vs.clock)
									),
							vs.order
						);
					})()
			: []
	);
	const sourceKey = $derived(`${kind}:${name || model}`);
	let settled = $state.raw<{
		readonly sourceKey: string;
		readonly rows: readonly ReadRow[];
		readonly next: string | null;
	} | null>(null);
	const view: ReadState<readonly ReadRow[]> = $derived(
		kind === 'local'
			? { kind: 'ready', value: local }
			: pageState.kind === 'ready'
				? {
						kind: 'ready',
						value: tableRows(pageState.value)
					}
				: pageState
	);
	const rawNext = $derived(
		pageState.kind === 'ready' && 'next' in pageState.value ? pageState.value.next : null
	);
	onChange_(
		() => ({ sourceKey, view, rawNext }),
		({ sourceKey: keyNow, view: currentView, rawNext: nextCursor }) => {
			if (settled !== null && settled.sourceKey !== keyNow) settled = null;
			if (currentView.kind === 'ready') {
				settled = { sourceKey: keyNow, rows: currentView.value, next: nextCursor };
			} else if (currentView.kind === 'error' || currentView.kind === 'noAccess') {
				settled = null;
			}
		}
	);
	const refreshing = $derived(
		kind !== 'local' &&
			view.kind === 'loading' &&
			settled !== null &&
			settled.sourceKey === sourceKey
	);
	// Retain the last ready rows while switching pages/filters/sorts so the table never flashes to a skeleton.
	const displayView: ReadState<readonly ReadRow[]> = $derived(
		refreshing && settled !== null ? { kind: 'ready', value: settled.rows } : view
	);
	const next = $derived(refreshing && settled !== null ? settled.next : rawNext);
	// a long page (page_size 50/100/200, a local grid) renders a window of rows, measured and keyed by id
	const shownRows = $derived(displayView.kind === 'ready' ? displayView.value : []);
	// a relation its output reads as no layer (a `sys_user` owner) labels its targets in one read after the page
	const labelRequest = $derived(
		kind === 'model' ? label_wave(kinds.catalog, model, refs, shownRows) : null
	);
	const labels = $derived(labelRequest === null ? null : host().query(labelRequest));
	const presented = $derived(
		kind !== 'model' || refs.length === 0
			? null
			: new Map(
					shownRows.map<[ReadRow, Values]>((row) => [
						row,
						typeof row['id'] === 'string'
							? (labelled(
									kinds.catalog,
									model,
									refs,
									unref(kinds.catalog, model, refs, [row]),
									labels?.current
								)[0] ?? row)
							: row
					])
				)
	);
	const rowKey = (index: number) => {
		const id = shownRows[index]?.['id'];
		return typeof id === 'string' ? id : String(index);
	};
	// one layout renders: the grid from md up (or always, for a grid, an editable array or an embedded matrix), else cards
	const grid = $derived(
		embedded || layout === 'grid' || (kind === 'local' && !!on_change) || !narrowViewport.current
	);
	// a card's height is not a row's: each layout keeps its own measurements
	const winKey = (i: number) => (grid ? '' : 'card:') + rowKey(i);
	const win = virtual_list({
		count: () => shownRows.length,
		key: winKey,
		estimate: () => (grid ? 36 : 54),
		gap: 0,
		threshold: 40,
		overscan: 10
	});

	// A phone has no hover: a leftward row swipe reveals the trailing control; the next tap elsewhere hides it.
	const swipe = create_swipe_actions({ tray_width: 72, open_ratio: 0.5 });
	const revealed = $derived(swipe.open?.side === 'end' ? swipe.open.key : null);
	const rowPress = (event: MouseEvent, row: ReadRow) => {
		if (swipe.open !== null) {
			swipe.close();
			event.stopPropagation();
			return;
		}
		rowClick(event, row);
	};

	// ── the count: the page read's `total` (every row the scope and search match); an index search has none ──
	let lastTotal = $state<number | null>(null);
	onChange_(
		() => [sourceKey, kind, probe, pageState] as const,
		([_src, k, p, s], prev) => {
			if (prev !== undefined && prev[0] !== _src) lastTotal = null;
			if (k !== 'model' || p !== null) {
				lastTotal = null;
			} else if (s.kind === 'ready') {
				lastTotal = 'next' in s.value ? (s.value.total ?? null) : null;
			} else if (s.kind !== 'loading') {
				lastTotal = null;
			}
		}
	);
	const count = $derived(
		kind !== 'model' || probe !== null
			? null
			: pageState.kind === 'ready'
				? 'next' in pageState.value
					? (pageState.value.total ?? null)
					: null
				: pageState.kind === 'loading'
					? lastTotal
					: null
	);

	// ── selection and row actions (the toolbar runs its own) ──
	type SelectedId = Parameters<ToolbarItem<RowIn<S>>['run']>[0][number];
	const selected = new SvelteSet<SelectedId>();
	// select-all: the page's rows, then (once the page is all selected) every row the scope and search match
	const recordRow = <R extends RowIn<S>>(row: R): row is R & { readonly id: SelectedId } =>
		typeof row['id'] === 'string' && row['id'].trim() !== '';
	const matchedId = (id: string): id is SelectedId & string => id.trim() !== '';
	const onPage = (rows: readonly RowIn<S>[]) => rows.filter(recordRow).map((r) => r.id);
	const rowSelection = create_selection({
		order: () => onPage(shownRows),
		mode: 'multiple',
		selected: () => [...selected],
		on_change: (keys) => {
			selected.clear();
			for (const id of keys) if (matchedId(id)) selected.add(id);
		}
	});
	const pageAll = (rows: readonly RowIn<S>[]) =>
		rows.length > 0 && rows.every((r) => recordRow(r) && selected.has(r.id));
	const togglePage = (rows: readonly RowIn<S>[], on: boolean) => {
		if (!on) matchingRequest = null;
		for (const id of onPage(rows)) on ? selected.add(id) : selected.delete(id);
	};
	const toggleRowCheck = (id: SelectedId, checked: boolean, shift: boolean) => {
		if (shift) {
			rowSelection.extend(id, { additive: true });
			return;
		}
		if (checked) {
			if (!selected.has(id)) rowSelection.toggle(id);
		} else if (selected.has(id)) {
			rowSelection.toggle(id);
		}
	};
	const matching = $derived(
		kind === 'local' ? local.length : kind === 'model' && probe === null ? count : null
	);
	let matchingRequest = $state<symbol | null>(null);
	let mobileSelectMode = $state(false);
	let pressTimer: ReturnType<typeof setTimeout> | null = null;
	let longPressed = false;
	function clearSelection() {
		matchingRequest = null;
		mobileSelectMode = false;
		selected.clear();
	}
	onDestroy(() => {
		matchingRequest = null;
		if (pressTimer !== null) clearTimeout(pressTimer);
		clearDragOverlay();
		for (const field of [...flipAnims.keys()]) cancelFlipAnims(field);
	});
	function startCardPress(row: ReadRow) {
		if (!selectable || !recordRow(row)) return;
		longPressed = false;
		if (pressTimer !== null) clearTimeout(pressTimer);
		pressTimer = setTimeout(() => {
			pressTimer = null;
			longPressed = true;
			mobileSelectMode = true;
			toggleRowCheck(row.id, true, false);
		}, 340);
	}
	function cancelCardPress() {
		if (pressTimer !== null) {
			clearTimeout(pressTimer);
			pressTimer = null;
		}
	}
	function selectMatching() {
		if (kind === 'local') return void local.filter(recordRow).forEach((r) => selected.add(r.id));
		const model = name;
		const query = searched;
		const searchText = qText;
		const request = Symbol();
		matchingRequest = request;
		const current = () =>
			matchingRequest === request && name === model && searched === query && qText === searchText;
		fork(
			// ids only: a plain read, not a model view (which reads every list field)
			host()
				.query(request_json({ [model]: { ...query, fields: [], limit: READ_LIMIT } }))
				.pipe(
					Effect.tap((answer) =>
						Effect.sync(() => {
							if (!current()) return;
							notice = null;
							for (const { id } of answer[model]?.rows ?? []) if (matchedId(id)) selected.add(id);
						})
					),
					Effect.catch((error) =>
						Effect.sync(() => {
							if (current()) notice = { kind: 'error', message: error.message };
						})
					),
					Effect.ensuring(
						Effect.sync(() => {
							if (matchingRequest === request) matchingRequest = null;
						})
					)
				)
		);
	}
	/** A row's actions as its menu shows them: the author's, then a local editable grid's Remove. */
	const rowMenu = (row: ReadRow) => [
		...actions.map((a) => ({ label: a.label, run: () => rowAct(a, row) })),
		...(kind === 'local' && on_change && remove
			? [
					{
						label: msg(text, 'table.remove'),
						run: () => {
							if (tableSource._tag !== 'local') return;
							const index = tableSource.rows.indexOf(row);
							if (index >= 0) on_change(tableSource.rows.filter((_, i) => i !== index));
						}
					}
				]
			: [])
	];
	function rowAct(a: RowAction<RowIn<S>>, row: RowIn<S>) {
		const asked =
			a.confirm === undefined
				? Effect.succeed(true)
				: confirm_action({ title: a.confirm, confirm_label: a.label });
		fork(
			asked.pipe(
				Effect.flatMap((confirmed) =>
					confirmed
						? Effect.try({
								try: () => a.run(row),
								catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
							}).pipe(
								Effect.flatMap((output) => (output === undefined ? Effect.void : output)),
								Effect.asVoid
							)
						: Effect.void
				)
			),
			(error) => toast.error(text.t(error.message))
		);
	}
	// the toolbar's CSV: every row of the current scope, search and sort, over the view's columns
	const exporter = $derived(
		kind === 'model'
			? {
					fields,
					labels: columns.map(colLabel),
					kinds: columnKinds,
					read: () =>
						host()
							.query(
								request_json(
									listRequest(
										kinds.catalog,
										name,
										{ ...searched, order_by: order, limit: READ_LIMIT, fields: projection },
										fields,
										refs,
										true
									)
								)
							)
							.pipe(Effect.map((answer) => page_of(answer, name)?.rows ?? []))
				}
			: kind === 'local' && tb.export === true
				? {
						fields,
						labels: columns.map(colLabel),
						kinds: columnKinds,
						read: () => Effect.succeed(local)
					}
				: undefined
	);
	// the footer : the range, the page size, "page X of Y" and previous/next over the cursor
	const paged = $derived(kind === 'model');
	const range = $derived(
		displayView.kind !== 'ready'
			? null
			: rangeText(
					text,
					back.length * size,
					displayView.value.length,
					paged ? count : displayView.value.length
				)
	);
	const pages = $derived(count === null || !paged ? null : Math.max(1, Math.ceil(count / size)));
	const setSize = (n: number) => {
		cols.set_size(n);
		restart({});
	};
	const filtered = $derived(st.q !== '' || probe !== null || vs.rows.length > 0);

	const ordered = $derived(
		cols.order.flatMap((field) => {
			const c = colByField.get(field);
			return c === undefined ? [] : [c];
		})
	);
	const cardCols = $derived(ordered.map(colOf).filter((c) => c.hide !== 'narrow'));
	const hiddenCols = $derived(columns.filter((c) => cols.is_hidden(colOf(c).field)));
	const pinCount = $derived(cols.pin_count);
	const hasOverlay = $derived(selectable || row_trailing !== undefined);
	const span = $derived(
		ordered.length +
			(cols.locked ? 1 : 0) +
			(hasOverlay ? 1 : 0) +
			(hasActions ? 1 : 0)
	);
	const sortableSet = $derived(new Set(sorts));
	const sortDirOf = (f: string): 'asc' | 'desc' | null =>
		vs.order.find((k) => k.field === f && k.near === undefined)?.dir ?? null;
	function toggleSort(f: string) {
		if (!sortableSet.has(f)) return;
		const current = sortDirOf(f);
		if (current === null) vs.setOrder([{ field: f, dir: 'asc' }]);
		else if (current === 'asc') vs.setOrder([{ field: f, dir: 'desc' }]);
		else vs.setOrder([]);
	}
	/** Sets a native tooltip only when cell text actually overflows its box, avoiding stray popups on short cells. */
	function syncOverflowTitle(el: HTMLElement, textValue: string) {
		if (textValue !== '' && el.scrollWidth > el.clientWidth + 1) el.title = textValue;
		else el.removeAttribute('title');
	}
	/** Filters empty and false-boolean fields on opening phone cards so narrow rows stay crisp. */
	function mobileCardFields(row: ReadRow, list: readonly (ColumnDefinition<RowIn<S>, ColumnsIn<S>, keyof ColumnsIn<S> & string> | AutomaticColumn)[]) {
		const displayed = presentRow(row);
		const base = list.filter((c) => row[c.field] !== recordText(exposed, row));
		if (!opens) return base;
		const populated = base.filter((c) => {
			if (c.cell !== undefined) return true;
			const v = valueAt(displayed, c.field);
			if (v === null || v === undefined || v === '' || v === false) return false;
			if (Array.isArray(v) && v.length === 0) return false;
			return true;
		});
		return populated.length > 0 ? populated : base;
	}
	const sized = (w: number | undefined) =>
		w === undefined ? undefined : `width:${w}px;min-width:${w}px;max-width:${w}px`;
	$effect(() =>
		register_control({
			id: `table:${urlKey}`,
			kind: 'table',
			label: model === '' ? urlKey : label(text, model),
			state: () => ({
				page: back.length + 1,
				pages,
				size,
				count,
				query: qText,
				selected_count: selected.size,
				row_count: shownRows.length,
				columns: ordered.map((c) => colOf(c).field)
			}),
			actions: {
				search: (value) => {
					if (typeof value === 'string') qText = value;
				},
				clear_filters: () => {
					vs.clear();
					qText = '';
				},
				next_page: () => {
					const cursor = next;
					if (cursor === null) return;
					back = [...back, st.after];
					st = { ...st, after: cursor };
					win.reset();
				},
				previous_page: () => {
					if (back.length === 0) return;
					st = { ...st, after: back.at(-1) ?? null };
					back = back.slice(0, -1);
					win.reset();
				},
				set_page_size: (n) => {
					if (typeof n === 'number' && SIZES.some((s) => s === n)) setSize(n);
				},
				open_row: (id) => {
					if (typeof id !== 'string') return;
					const match = shownRows.find((r) => r['id'] === id);
					if (match !== undefined) open(match);
				},
				select_all_page: () => togglePage(shownRows, true),
				clear_selection: clearSelection
			}
		})
	);
	const PIN_EDGE = 'shadow-[inset_-1px_0_0_0_var(--color-border)]';
	// the row actions stay at the right edge while wide rows scroll sideways (else a many-column table hides them past it)
	const ACTS_EDGE = 'sticky right-0 shadow-[inset_1px_0_0_0_var(--color-border)]';

	const opens = $derived(kind === 'model' || on_open !== undefined);
	const open = (row: ReadRow) =>
		on_open
			? on_open(row)
			: kind === 'model' && typeof row['id'] === 'string' && open_record(model, row['id']);
	/** A click on a row opens it, as the phone's card does; a link, a control, a sheet or selected text keeps its own. */
	// only a control inside the row counts: the sheet the table sits in is a dialog too, and keeps nothing
	const rowClick = (e: MouseEvent, row: ReadRow) => {
		const own =
			e.target instanceof Element
				? e.target.closest(
						'a, button, input, select, textarea, label, summary, [contenteditable], [role=dialog]'
					)
				: null;
		if (
			(own !== null && e.currentTarget instanceof Element && e.currentTarget.contains(own)) ||
			(getSelection()?.toString() ?? '') !== ''
		)
			return;
		if (
			selectable &&
			recordRow(row) &&
			(selected.size > 0 || mobileSelectMode || e.metaKey || e.ctrlKey || e.shiftKey)
		) {
			toggleRowCheck(row.id, !selected.has(row.id), e.shiftKey);
			return;
		}
		if (!opens) return;
		open(row);
	};
	/** A cell's full text, its tooltip when the single line truncates. */
	const identifierColumn = (f: string, row: ReadRow) => {
		const first = columns[0];
		const field = typeof first === 'string' ? first : first?.field;
		const kind = kindOf(f);
		const unlabelled =
			exposed !== undefined && exposed.record_label === undefined && exposed.label.length === 0;
		return (
			(exposed?.record_label !== undefined || typeof row['$label'] === 'string' || unlabelled) &&
			f === field &&
			((exposed?.label.includes(f) ?? false) || unlabelled) &&
			(kind?.kind === 'text' || kind?.kind === 'seq')
		);
	};
	/** An object, or a list holding one: what a cell previews instead of printing. */
	const structured = (value: unknown): boolean =>
		Array.isArray(value) ? value.some(structured) : typeof value === 'object' && value !== null;
	/** A cell's whole text for its tooltip; none for a structured value, whose cell is a preview of it and not its JSON. */
	const fullText = (row: ReadRow, f: string) => {
		const value = valueAt(presentRow(row), f);
		if (identifierColumn(f, row)) return recordText(exposed, row) || show(value, client?.locale);
		return (
			refOf(presentRow(row), f)?.text ?? (structured(value) ? '' : show(value, client?.locale))
		);
	};
	/** Plain cell text: its overflow can open a popover without swallowing a link or a control. */
	const plainText = (row: ReadRow, f: string) => {
		const displayed = presentRow(row),
			declared = kindOf(f);
		return (
			typeof valueAt(displayed, f) === 'string' &&
			refOf(displayed, f) === undefined &&
			(declared === undefined || (declared.kind === 'text' && declared.format === undefined))
		);
	};
	const presentRow = (row: ReadRow): Values => presented?.get(row) ?? row;
	const columnValue = <F extends keyof ColumnsIn<S> & string>(row: ReadRow, field: F) => row[field];

	// ── local-array edits ──
	const edit = (row: ReadRow, field: string, text: string) => {
		if (tableSource._tag !== 'local') return;
		const rows = tableSource.rows;
		const index = rows.indexOf(row);
		if (index < 0) return;
		on_change?.(
			rows.map((value, i) => (i === index ? { ...value, [field]: like(row[field], text) } : value))
		);
	};
</script>

{#snippet columnInfo(c: Column)}
	{#if colOf(c).description}
		<Tooltip text={colOf(c).description} side="bottom" content_class="max-w-80 whitespace-normal">
			{#snippet trigger({ props })}
				<button
					{...props}
					type="button"
					class="text-muted-foreground grid size-6 shrink-0 place-items-center"
					aria-label={colLabel(c)}
				>
					<Glyph name="info" class="size-3.5" />
				</button>
			{/snippet}
		</Tooltip>
	{/if}
{/snippet}

{#snippet cell(
	row: ReadRow,
	col:
		| AutomaticColumn
		| {
				field: keyof ColumnsIn<S> & string;
				cell?: Snippet<
					[
						{
							row: RowIn<S>;
							value: ColumnsIn<S>[keyof ColumnsIn<S> & string] | undefined;
							field: keyof ColumnsIn<S> & string;
						}
					]
				>;
		  }
)}
	{@const displayed = presentRow(row)}
	{#if col.cell}{@render col.cell({
			row,
			value: columnValue(row, col.field),
			field: col.field
		})}{:else if identifierColumn(col.field, row) && recordText(exposed, row)}<Overflow
			text={recordText(exposed, row)}
			expand="never"
		>
			<span data-record-label>{recordText(exposed, row)}</span>
		</Overflow>
	{:else if plainText(row, col.field)}<Overflow text={fullText(row, col.field)} expand="never">
			<Value
				{ctx}
				value={valueAt(displayed, col.field)}
				kind={kindOf(col.field)}
				row={displayed}
				ref={undefined}
				name={col.field}
				dense
				link={false}
			/>
		</Overflow>{:else}<Value
			{ctx}
			value={valueAt(displayed, col.field)}
			kind={kindOf(col.field)}
			row={displayed}
			ref={refOf(displayed, col.field)}
			name={col.field}
			dense
			link={false}
		/>{/if}
{/snippet}

<!-- the footer: the selection (when rows can be selected) or the range, then the pager. The selection lives here, not
     above the rows, so choosing a row never moves the header or the rows under the pointer -->
{#snippet footer(rows: readonly RowIn<S>[])}
	<footer
		class="text-muted-foreground flex shrink-0 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t px-2 py-1 text-xs"
		data-table-footer
	>
		{#if customFooter}{@render customFooter()}{:else}
			{#if selectable && !(kind === 'local' && on_change)}<SelectionBar
					{ctx}
					count={selected.size}
					all={pageAll(rows)}
					{matching}
					busy={matchingRequest !== null}
					range={range ?? ''}
					selecting={mobileSelectMode}
					on_page={(on) => togglePage(rows, on)}
					on_matching={selectMatching}
					on_clear={clearSelection}
					on_toggle_mode={(active) => {
						mobileSelectMode = active;
						if (!active) clearSelection();
					}}
				>
					{#snippet actions()}
						{#if kind === 'model'}
							<BulkActions
								{ctx}
								{model}
								{catalog}
								config={toolbar}
								selected={[...selected]}
								on_settled={clearSelection}
							/>
						{/if}
					{/snippet}
				</SelectionBar>{:else}<span class="px-1 tabular-nums" data-range>{range}</span>{/if}
			{#if paged}<TablePager
					{ctx}
					{size}
					sizes={SIZES}
					page={back.length + 1}
					{pages}
					has_previous={back.length > 0}
					has_next={next !== null}
					on_size={setSize}
					on_previous={() => {
						st = { ...st, after: back.at(-1) ?? null };
						back = back.slice(0, -1);
						win.reset();
					}}
					on_next={() => {
						const cursor = next;
						if (cursor === null) return;
						back = [...back, st.after];
						st = { ...st, after: cursor };
						win.reset();
					}}
				/>{/if}
		{/if}
	</footer>
{/snippet}

<!-- the view fills a bounded parent (a flex column or a definite height) and scrolls inside its card; it never grows the
     parent past its own minimum. The card: the grid (wide) or the list (narrow), then the footer, pinned at the card's foot. -->
<section
	class={embedded
		? '@container min-w-0'
		: '@container flex h-full min-h-72 min-w-0 flex-1 flex-col gap-2'}
	data-view="table"
	data-source={kind}
	data-embedded={embedded || undefined}
>
	{#if !embedded}<ViewToolbar
			{ctx}
			config={toolbar}
			model={model || undefined}
			view={canFilter ? vs : undefined}
			{catalog}
			{source}
			author={where}
			hidden_author={hidden_where}
			sortable={sorts}
			bind:q={qText}
			searchable={canSearch}
			selected={selectable ? [...selected] : undefined}
			on_settled={clearSelection}
			{exporter}
			on_add={kind === 'local' && on_change && add
				? () => on_change([...(tableSource._tag === 'local' ? tableSource.rows : []), add()])
				: undefined}
			on_probe={kind === 'model'
				? (p) => {
						probe = p;
						restart({});
					}
				: undefined}
		/>{/if}
	{#if notice}<p
			role={notice.kind === 'error' ? 'alert' : 'status'}
			class={notice.kind === 'error' ? 'text-destructive text-sm' : 'text-muted-foreground text-sm'}
		>
			{notice.message}
		</p>{/if}

	{#snippet content(rows: readonly ReadRow[])}
		{#if rows.length === 0}
			{#if empty}
				<div class={embedded ? 'min-w-0' : 'bg-card min-w-0 rounded-md border'} data-table-card>
					{@render empty()}
				</div>
			{:else}
				<!-- an empty view says what is missing and offers the way forward, inside the table's own card -->
				{@const what = model === '' ? msg(text, 'table.rows') : lowerLead(label(text, model))}
				<div class={embedded ? 'min-w-0' : 'bg-card min-w-0 rounded-md border'} data-table-card>
					{#if filtered}
						<EmptyState
							variant="inset"
							icon="search"
							title={msg(text, 'table.noMatch', {
								what
							})}
							hint={msg(text, 'table.noMatchHint')}
						>
							<Button
								variant="outline"
								onclick={() => {
									vs.clear();
									qText = '';
								}}
							>
								{msg(text, 'view.clearAll')}
							</Button>
						</EmptyState>
					{:else}
						<EmptyState
							variant="inset"
							title={msg(text, 'table.empty', { what })}
							hint={canNew ? msg(text, 'table.noneHint') : msg(text, 'table.emptyHint')}
						>
							{#if canNew}<Button
									onclick={() =>
										typeof tb.new === 'function' ? tb.new() : open_record(model, 'new', contexts)}
								>
									<Glyph name="plus" />{msg(text, 'table.new')}
								</Button>{/if}
						</EmptyState>
					{/if}
				</div>
			{/if}
			{#if !embedded && customFooter}{@render footer(rows)}{/if}
		{:else}
			<div
				class={embedded
					? 'min-w-0'
					: 'bg-card flex min-h-0 min-w-0 flex-1 flex-col rounded-md border'}
				data-table-card
			>
				<!-- its own scroll port : the grey header sticks, pinned columns stay while the rest scrolls sideways.
					     Every column keeps its natural width (a long value stops at max-w-80): a table wider than the card scrolls, so
					     the nowrap row actions never squeeze a truncating column down to its first letters -->
				{#if grid}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						bind:this={scrollPortEl}
						{@attach cols.scroll_port}
						class={embedded
							? 'min-w-0 overflow-x-auto [overflow-anchor:none]'
							: 'min-h-0 flex-1 overflow-auto rounded-t-md [overflow-anchor:none]'}
						aria-busy={refreshing || undefined}
						data-table-wide
						onkeydown={(e) => {
							if (e.key === 'Escape' && selected.size > 0) {
								e.preventDefault();
								clearSelection();
							}
						}}
					>
						<table
							bind:this={tableEl}
							{@attach cols.table_node}
							class={[
								'min-w-full border-separate border-spacing-0 text-xs [overflow-wrap:normal] [&_td]:h-9 [&_td]:border-b [&_td]:border-border/70 [&_tbody>tr:last-child>td]:border-b-0 [&_td]:px-3 [&_td]:py-0 [&_td]:whitespace-nowrap [&_th]:h-8 [&_th]:border-b [&_th]:px-3 [&_th]:text-left [&_th]:text-xs [&_th]:text-muted-foreground [&_th]:font-medium',
								cols.locked ? 'table-fixed' : 'w-max'
							]}
							style={cols.locked ? `width:${cols.total_width}px` : undefined}
							data-selecting={selected.size > 0 ? 'true' : undefined}
						>
							{#if cols.locked}
								<colgroup>
									{#each ordered as c (colOf(c).field)}
										<col style={`width:${cols.resolved_width(colOf(c).field)}px`} />
									{/each}
									<col data-table-filler />
									{#if hasOverlay}<col style="width:0px" />{/if}
									{#if hasActions}<col style={`width:${cols.actions_width}px`} />{/if}
								</colgroup>
							{/if}
							<thead class="group/thead bg-surface-table-header sticky top-0 z-20">
								<tr>
									{#each ordered as c, ci (colOf(c).field)}
										{@const f = colOf(c).field}
										{@const isPinned = ci < pinCount}
										{@const isSlot = activeSlotField === f}
										{@const colW = cols.locked ? cols.resolved_width(f) : cols.width_of(f)}
										{@const sortDir = sortDirOf(f)}
										{@const canSortCol = sortableSet.has(f)}
										{@const hAttrs = cols.header_attrs(f)}
										<!-- drag a header horizontally to reorder the whole column live; click a sortable header to sort -->
										<th
											{...hAttrs}
											onclick={(e) => {
												if (
													cols.just_dragged() ||
													!canSortCol ||
													(e.target instanceof Element &&
														e.target.closest('button, input, [data-column-resize]'))
												)
													return;
												toggleSort(f);
											}}
											aria-sort={sortDir === 'asc'
												? 'ascending'
												: sortDir === 'desc'
													? 'descending'
													: undefined}
											class={[
												'group bg-surface-table-header select-none',
												isPinned ? 'sticky z-10' : 'relative',
												!touch.current && 'cursor-grab active:cursor-grabbing',
												canSortCol && 'hover:text-foreground',
												sortDir !== null && 'text-foreground!',
												isPinned && ci === pinCount - 1 && !isSlot && PIN_EDGE,
												isSlot &&
													'bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]! after:pointer-events-none after:absolute after:inset-0 after:border-t-[1.5px] after:border-x-[1.5px] after:border-dashed after:border-t-[color-mix(in_oklab,var(--color-brand)_68%,var(--color-border))] after:border-x-[color-mix(in_oklab,var(--color-brand)_60%,var(--color-border))] [&>*]:invisible',
												numeric(f) && 'text-right'
											]}
											style={[sized(colW), isPinned ? `left:${cols.left_of(ci)}px` : '']
												.filter(Boolean)
												.join(';') || undefined}
											data-column={f}
											data-column-slot={isSlot || undefined}
											data-sort-dir={sortDir ?? undefined}
											{@attach cols.header(f)}
										>
											<span
												class={['flex min-w-0 items-center gap-1', numeric(f) && 'justify-end']}
											>
												<span
													data-column-label
													class={[
														'truncate whitespace-nowrap',
														!cols.locked && colW === undefined && 'max-w-80'
													]}>{colLabel(c)}</span
												>
												{#if sortDir !== null}<Glyph
														name={sortDir === 'asc' ? 'up' : 'down'}
														class="text-brand size-3 shrink-0"
													/>{/if}
												{@render columnInfo(c)}
												{#if isPinned}<Glyph
														name="pin"
														class="text-brand size-3 shrink-0 opacity-75"
													/>{/if}
											</span>
											<ColumnMenu
												{ctx}
												field={f}
												label={colLabel(c)}
												pinned={isPinned}
												first={isPinned ? ci === 0 : ci === pinCount}
												last={isPinned ? ci === pinCount - 1 : ci === ordered.length - 1}
												only={ordered.length === 1}
												resized={cols.is_resized(f)}
												trailing_offset={selectable && ci === ordered.length - 1}
												hidden={hiddenCols.map((h) => ({
													field: colOf(h).field,
													label: colLabel(h)
												}))}
												on_pin={() => cols.toggle_pin(f)}
												on_hide={() => cols.toggle_hidden(f)}
												on_move={(by) => cols.move_by(f, by)}
												on_reset_width={() => cols.reset_width(f)}
												on_show={(field) => cols.toggle_hidden(field)}
											/>
											<!-- the resize handle: drag the column's right edge, double-click to reset, or nudge with arrow keys -->
											<ColumnResizeHandle
												width={cols.measured_width(f)}
												label={msg(text, 'table.resize')}
												last={ci === ordered.length - 1}
												on_change={(next) => cols.set_width(f, next)}
												on_commit={(final) => cols.set_width(f, final, true)}
												on_dragging={(active) => cols.set_resizing(f, active)}
												on_reset={() => cols.reset_width(f)}
											/>
										</th>
									{/each}
									{#if cols.locked}<th
											aria-hidden="true"
											data-table-filler
											class="bg-surface-table-header border-r-0! p-0!"
										></th>{/if}
									{#if hasOverlay}
										<th class="bg-surface-table-header sticky right-0 z-20 w-0 p-0!">
											{#if selectable}
												<div
													class="pointer-events-none absolute top-1/2 right-3 flex -translate-y-1/2 items-center bg-gradient-to-l from-surface-table-header via-surface-table-header/95 to-transparent py-1 pl-4 opacity-0 transition-opacity group-hover/thead:pointer-events-auto group-hover/thead:opacity-100 group-focus-within/thead:pointer-events-auto group-focus-within/thead:opacity-100 in-data-[selecting=true]:pointer-events-auto in-data-[selecting=true]:opacity-100"
													data-select-header
												>
													<input
														type="checkbox"
														class="accent-brand border-border-control bg-card m-0 size-3.5 cursor-pointer rounded-[3.5px]"
														aria-label={msg(text, 'table.selectAll')}
														checked={pageAll(rows)}
														onchange={(e) => togglePage(rows, e.currentTarget.checked)}
													/>
												</div>
											{/if}
										</th>
									{/if}
									{#if hasActions}<th
											{@attach cols.actions_header}
											class={['bg-surface-table-header z-10', ACTS_EDGE]}
										></th>{/if}
								</tr>
							</thead>
							<tbody class={refreshing ? 'opacity-60 transition-opacity' : undefined}>
								{#if win.on}<tr aria-hidden="true" {@attach win.anchor}>
										<td
											colspan={span}
											class="border-0! p-0! text-[0px] leading-none"
											style:height="{win.before}px"
										></td>
									</tr>{/if}
								{#each win.slice(rows) as row, j (row['id'] ?? win.start + j)}
									{@const i = win.start + j}
									{@const key = rowKey(i)}
									<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
									{@const held = approvalOf(row)}
									{@const isSelected = recordRow(row) && selected.has(row.id)}
									<tr
										class={[
											'group/row [&>td]:bg-[var(--row-bg)] [&>td]:transition-colors',
											isSelected
												? '[--row-bg:color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] hover:[--row-bg:color-mix(in_oklab,var(--color-brand)_14%,var(--color-card))]'
												: '[--row-bg:var(--color-card)] hover:[--row-bg:color-mix(in_oklab,var(--color-muted)_45%,var(--color-card))]',
											(opens || selectable) &&
												'focus-visible:[&>td]:bg-accent cursor-pointer outline-none',
											row_class?.(row),
											!hasOverlay &&
												held !== null &&
												(held.state === 'Pending'
													? '[&>td:last-child]:shadow-[inset_-3px_0_0_var(--color-warning)]'
													: '[&>td:last-child]:shadow-[inset_-3px_0_0_var(--color-primary)]'),
											held?.pending_delete === true &&
												'[&>td]:text-muted-foreground [&>td]:line-through'
										]}
										data-selected={isSelected || undefined}
										data-approval={held?.state}
										data-pending-delete={held?.pending_delete}
										title={held === null ? undefined : approvalText(text, held)}
										{@attach win.measure(winKey(i))}
										{@attach row_trailing ? swipe.row(key) : undefined}
										tabindex={opens || selectable ? 0 : undefined}
										onclick={(e) => rowPress(e, row)}
										onkeydown={(e) => {
											if (row_trailing) swipe.row_attrs(key).onkeydown(e);
											if (e.target === e.currentTarget) {
												if (opens && e.key === 'Enter') {
													e.preventDefault();
													open(row);
												} else if (selectable && recordRow(row) && (e.key === 'x' || e.key === 'X')) {
													e.preventDefault();
													toggleRowCheck(row.id, !selected.has(row.id), e.shiftKey);
												}
											}
										}}
									>
										{#each ordered as c, ci (colOf(c).field)}
											{@const col = colOf(c)}
											{@const w = cols.locked ? cols.resolved_width(col.field) : cols.width_of(col.field)}
											{@const isPinned = ci < pinCount}
											{@const isSlot = activeSlotField === col.field}
											{@const cellShadows = isSlot
												? ''
												: [
														ci === 0 && isSelected ? 'inset 2.5px 0 0 0 var(--color-brand)' : '',
														isPinned && ci === pinCount - 1
															? 'inset -1px 0 0 0 var(--color-border)'
															: ''
													]
														.filter(Boolean)
														.join(', ')}
											<td
												data-column-cell={col.field}
												data-column-slot={isSlot || undefined}
												data-column-dragging={isSlot || undefined}
												class={[
													isPinned && 'sticky z-[1]',
													isSlot && !isPinned && 'relative',
													isSlot &&
														'bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]! after:pointer-events-none after:absolute after:inset-0 after:border-x-[1.5px] after:border-dashed after:border-x-[color-mix(in_oklab,var(--color-brand)_60%,var(--color-border))] group-last/row:after:border-b-[1.5px] group-last/row:after:border-b-[color-mix(in_oklab,var(--color-brand)_60%,var(--color-border))] [&>*]:invisible',
													numeric(col.field) && 'text-right font-mono tabular-nums',
													ci === 0 && 'text-[13px] font-medium',
													embedded && 'align-middle',
													row_trailing && ci === ordered.length - 1 && 'pr-9!'
												]}
												style={[
													sized(w),
													isPinned ? `left:${cols.left_of(ci)}px` : '',
													cellShadows ? `box-shadow:${cellShadows}` : ''
												]
													.filter(Boolean)
													.join(';') || undefined}
											>
												{#if kind === 'local' && on_change && col.edit && !col.cell}
													{@const value = valueAt(row, col.field)}
													<input
														class="border-input h-7 w-full rounded-sm border px-1"
														type={typeof value === 'number' ? 'number' : 'text'}
														value={String(value ?? '')}
														onchange={(e) => edit(row, col.field, e.currentTarget.value)}
													/>
												{:else}
													<!-- one line: every row keeps its height, a long value truncates, its full text appears only when truncated -->
													<div
														class={[
															// whatever draws the cell (a read-only field wraps by default) keeps that line
															'truncate [&_[data-enum-list]]:flex-nowrap [&_*:not(textarea)]:whitespace-nowrap [&_[data-readonly]>span:first-child]:truncate',
															!cols.locked && w === undefined && 'max-w-80'
														]}
														onmouseenter={(e) => {
															if (!col.cell) syncOverflowTitle(e.currentTarget, fullText(row, col.field));
														}}
													>
														{#if ci === 0 && held?.pending_delete === true}<Badge
																variant="destructive"
																class="mr-1.5 align-middle"
																data-pending-delete-badge
															>
																{msg(text, 'table.pendingDelete')}
															</Badge>{/if}
														{@render cell(row, col)}
													</div>
												{/if}
											</td>
										{/each}
										{#if cols.locked}<td
												aria-hidden="true"
												data-table-filler
												class="border-r-0! p-0!"
											></td>{/if}
										{#if hasOverlay}
											<td class="sticky right-0 z-[2] w-0 p-0!">
												{#if held !== null}
													<span
														class={[
															'pointer-events-none absolute inset-y-0 right-0 w-[3px]',
															held.state === 'Pending' ? 'bg-warning' : 'bg-primary'
														]}
														aria-hidden="true"
													></span>
												{/if}
												{#if selectable && recordRow(row)}
													<div
														class={[
															'pointer-events-none absolute top-1/2 flex -translate-y-1/2 items-center bg-gradient-to-l from-[var(--row-bg)] via-[var(--row-bg)] to-transparent py-1.5 pl-5 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 in-data-[selecting=true]:pointer-events-auto in-data-[selecting=true]:opacity-100',
															row_trailing ? 'right-10' : 'right-3'
														]}
														data-row-select
													>
														<input
															type="checkbox"
															class="accent-brand border-border-control bg-card m-0 size-3.5 cursor-pointer rounded-[3.5px]"
															aria-label={msg(text, 'table.select')}
															checked={selected.has(row.id)}
															onclick={(e) => {
																if (e.shiftKey) {
																	e.preventDefault();
																	toggleRowCheck(row.id, !selected.has(row.id), true);
																}
															}}
															onchange={(e) => toggleRowCheck(row.id, e.currentTarget.checked, false)}
														/>
													</div>
												{/if}
												{#if row_trailing}
													<div
														class={[
															'absolute top-1/2 right-0 -translate-y-1/2 bg-[var(--row-bg)] transition-opacity',
															revealed === key
																? 'pointer-events-auto opacity-100'
																: 'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100'
														]}
														data-row-trailing
														data-revealed={revealed === key || undefined}
													>
														{@render row_trailing(row)}
													</div>
												{/if}
											</td>
										{/if}
										{#if hasActions}
											<td class={['z-[1]', ACTS_EDGE]} data-row-actions>
												<RowMenu {ctx} actions={rowMenu(row)} />
											</td>
										{/if}
									</tr>
								{/each}
								{#if win.on && win.after > 0}<tr aria-hidden="true">
										<td
											colspan={span}
											class="border-0! p-0! text-[0px] leading-none"
											style:height="{win.after}px"
										></td>
									</tr>{/if}
							</tbody>
						</table>
					</div>
				{:else}
					<ul
						class={[
							'min-h-0 flex-1 divide-y divide-border/70 overflow-auto rounded-t-md [overflow-anchor:none]',
							refreshing && 'opacity-60 transition-opacity'
						]}
						aria-busy={refreshing || undefined}
						data-table-list
					>
						{#if win.on}<li
								aria-hidden="true"
								style="height:{win.before}px"
								{@attach win.anchor}
							></li>{/if}
						{#each win.slice(rows) as row, j (row['id'] ?? win.start + j)}
							{@const i = win.start + j}
							{@const key = rowKey(i)}
							{@const [lead, ...rest] = cardCols}
							{@const fields = mobileCardFields(row, rest)}
							{@const isSelected = recordRow(row) && selected.has(row.id)}
							<li
								class={[
									'relative flex min-w-0 items-start gap-2 px-3 py-2 transition-colors select-none',
									isSelected
										? 'bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] shadow-[inset_2.5px_0_0_var(--color-brand)]'
										: 'hover:bg-muted/40',
									row_class?.(row)
								]}
								data-selected={isSelected || undefined}
								onpointerdown={() => startCardPress(row)}
								onpointerup={cancelCardPress}
								onpointercancel={cancelCardPress}
								onpointerleave={cancelCardPress}
								{@attach row_trailing ? swipe.row(key) : undefined}
								{@attach win.measure(winKey(i))}
							>
								<ApprovalAccent {ctx} {row} />
								{#if selectable && recordRow(row)}
									<input
										class="sr-only"
										type="checkbox"
										aria-label={msg(text, 'table.select')}
										checked={selected.has(row.id)}
										onchange={(e) => toggleRowCheck(row.id, e.currentTarget.checked, false)}
									/>
								{/if}
								<!-- a phone has no hover: the card itself opens the record (or toggles selection while selecting) -->
								<RowCard
									{opens}
									selected={isSelected}
									fields={fields.map((c) => ({ field: c.field, label: colLabel(c) }))}
									on_press={(e) => {
										if (longPressed) {
											longPressed = false;
											return;
										}
										rowPress(e, row);
									}}
									on_open={() => open(row)}
								>
									{#snippet title()}{#if (exposed?.record_label !== undefined || typeof row['$label'] === 'string' || exposed?.label.length === 0) && lead?.cell === undefined && recordText(exposed, row)}<span
												data-record-label
											>
												{recordText(exposed, row)}
											</span>{:else if lead !== undefined}{@render cell(row, lead)}{/if}{/snippet}
									{#snippet value(field)}{@const c = fields.find(
											(x) => x.field === field
										)}{#if c}{@render cell(row, c)}{/if}{/snippet}
								</RowCard>
								{#if row_trailing}
									<div
										class={[
											'absolute top-1/2 right-2 -translate-y-1/2 transition-opacity',
											revealed === key
												? 'pointer-events-auto opacity-100'
												: 'pointer-events-none opacity-0'
										]}
										data-row-trailing
										data-revealed={revealed === key || undefined}
									>
										{@render row_trailing(row)}
									</div>
								{/if}
								{#if actions.length > 0}<div class="shrink-0">
										<RowMenu {ctx} actions={rowMenu(row)} />
									</div>{/if}
							</li>
						{/each}
						{#if win.after > 0}<li aria-hidden="true" style="height:{win.after}px"></li>{/if}
					</ul>
				{/if}
				{#if !embedded}{@render footer(rows)}{/if}
			</div>
		{/if}
	{/snippet}
	{#if embedded}
		{@render content(shownRows)}
	{:else}
		<ReadGate
			{ctx}
			state={displayView}
			what={model === '' ? catalogText(text, 'table.rows', 'these rows') : label(text, model)}
		>
			{#snippet children(rows)}{@render content(rows)}{/snippet}
		</ReadGate>
	{/if}
</section>
