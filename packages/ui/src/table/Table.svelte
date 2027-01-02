<!--
@component
A paged, searchable, filterable grid of a model's records or a local array, with its toolbar, always-on 2D cell-matrix selection (TSV copy & explicit `selection_matrix_aggregation`), and optional `inline_edit`; on a phone it becomes a card list.
@example
<Table {ctx} of="invoice" columns={['number', 'customer', 'total']} />
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import { Effect } from 'effect';
	import type {
		OrderByOf,
		Page,
		PolicyColumnsIn,
		PolicyOf,
		PolicyRowIn,
		PolicyTableSourceOf,
		PolicyWhereOf,
		Row,
		SourceColumns,
		SourceRow,
		Values,
		ViewSource,
		WhereOf
	} from '../model/types.js';
	import type { Json } from '../client/contract.js';
	import type { Layer, Request } from '../read/request.js';
	import type { OrderBy } from '../filter/order.js';
	import type { Where } from '@norbital-ai/store/kind';
	import type { Toolbar, ToolbarItem } from '../model/ViewToolbar.svelte';
	import type { Kind } from '../kinds/kind.js';
	import type {
		MatrixAggregationCell,
		MatrixAggregationContext,
		MatrixAggregationMetric,
		MatrixAggregationResult
	} from './aggregations.js';
	export type {
		MatrixAggregationCell,
		MatrixAggregationContext,
		MatrixAggregationMetric,
		MatrixAggregationResult
	} from './aggregations.js';

	/** A table's source: a model name, or a local row array. */
	export type TableSource<R extends Values = Values> = ViewSource<R>;
	/** The row a source yields: the model's caller row, or the array's element. */
	export type RowIn<S> = SourceRow<S>;
	/** The fields a column may name: a model's whole record (a heavy field is then read) and its many-relations (the
	 * related records, each `{ id, …label }`), else the row's. */
	export type ColumnsIn<S> = SourceColumns<S>;
	type ColumnOptions = {
		/** The value's declared kind, including numeric scale, for authored value columns. */
		kind?: Kind;
		/** The header text. Default: the field's catalogue label, else the humanized name. */
		label?: string;
		/** A visible short label or unit beside the value in a phone card. The full label remains accessible. */
		card_label?: string;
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
		/** `false` hides the inline column-header filter popover (for custom cells derived from other fields). */
		filterable?: boolean;
		/** `false` disables click-to-sort on the column header. */
		sortable?: boolean;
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
		/** The handler; a returned Effect is run, and its failure is toasted, as is the end of a job it starts (`ctx.run`). */
		run: (row: R) => Effect.Effect<unknown, Error> | void;
	};
	/** Explicit per-column matrix aggregators keyed by column field name. */
	export type SelectionMatrixAggregation<R, K> = {
		readonly [F in keyof K & string]?: (
			cells: readonly MatrixAggregationCell<R, K[F] | undefined>[],
			context?: MatrixAggregationContext
		) => MatrixAggregationResult;
	};
	/** Typed by the source `of` names and policy context `ctx`, including shared columns and scoped `where` guards. */
	export type TableProps<
		S = TableSource,
		R extends Values = RowIn<S>,
		K = ColumnsIn<S>,
		Ctx extends UiContext = UiContext
	> = {
		/** The page context (`ctx`), passed whole. */
		ctx: Ctx;
		/** The rows: a model name (paged, filtered and sorted by the host, read in the viewer's query: `default` when held, else the first named query they hold), or a local array. */
		of: PolicyTableSourceOf<S, R, K, PolicyOf<Ctx>>;
		/** The columns in order. Default: every field the model exposes to the viewer. */
		columns?: readonly Col<R, K>[];
		/** The author's fixed scope: ANDed under every viewer filter, shown read-only in the view popover, never clearable. */
		where?: S extends string ? WhereOf<S> & PolicyWhereOf<S, PolicyOf<Ctx>> : Where;
		/** A fixed scope ANDed under every reader filter like `where`, but not shown in the view popover. */
		hidden_where?: S extends string ? WhereOf<S> & PolicyWhereOf<S, PolicyOf<Ctx>> : Where;
		/** Seed rows of the view popover the viewer may edit or clear; a cleared choice is kept in the URL. */
		initial_filter?: S extends string ? WhereOf<S> & PolicyWhereOf<S, PolicyOf<Ctx>> : Where;
		/** The initial sort; a viewer's sort replaces it and clearing restores it. */
		order_by?: S extends string ? OrderByOf<S> : OrderBy;
		/** Rows per page (default 25); the viewer's choice in the footer replaces it and is remembered. */
		page_size?: 10 | 25 | 50 | 100 | 200;
		/** Financial reports retain a horizontally scrollable grid on narrow screens. */
		layout?: 'responsive' | 'grid';
		/** Columns keep fitting their cells as these load or are edited: for a short grid, whose rows all render. */
		fit_content?: boolean;
		/** The chrome: title, description, search, filter and sort, the actions menu and New (`ViewToolbar`). */
		toolbar?: Toolbar<R>;
		/** Roll-up metric strip rendered directly beneath the toolbar and above the table body. */
		summary?: Snippet | undefined;
		/** Card chrome style. */
		chrome?: 'default' | 'integrated';
		/** Custom integrated header. */
		header?: Snippet;
		/** The page's own cursor controls, in place of the range and pager. */
		footer?: Snippet;
		/** Local arrays: the caller filters, sorts and pages; the rows show as given. */
		controlled?: S extends readonly Values[] ? boolean : never;
		/** A controlled grid inside another surface: content height, no card, toolbar or footer. */
		embedded?: S extends readonly Values[] ? boolean : never;
		/** Semantic row treatment, shared by the grid and narrow layout. */
		row_class?: (row: R) => string | undefined;
		/** A row being put in or taken out, marked where it stands. */
		row_change?: (row: R) => RowChange | undefined;
		/** An overlay at the row's right edge, sticky while scrolling; revealed on hover or keyboard focus. */
		row_trailing?: Snippet<[R]>;
		/** Detail band per row. */
		row_detail?: Snippet<[R]>;
		/** Rows with `row_detail`. */
		has_row_detail?: (row: R) => boolean;
		/** Collapsible detail toggles. */
		collapsible_detail?: boolean;
		/** Start details closed. */
		default_detail_collapsed?: boolean;
		/** Initial detail open check. */
		detail_open?: (row: R) => boolean;
		/** Extra relation layers read inline with each model page. */
		include?: { readonly [path: string]: Layer };
		/** Called when the settled page rows change. */
		on_rows?: (rows: readonly R[]) => void;
		/** Per-row actions, in a menu at the row's end when there is more than one. */
		actions?: readonly RowAction<R>[];
		/** The URL parameter prefix; defaults to the source's name. */
		key?: string;
		/** The view's walkthrough landmark; its New button is `<landmark>:new` and its actions menu `<landmark>:actions`. */
		landmark?: string;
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
		/**
		 * Opt-in inline cell editing, fill drag and TSV paste.
		 * Default `false` keeps browse-first 1-click open; pass `true` (Save/⌘S) or `{ save: 'auto', auto_save_ms?: number }`.
		 */
		inline_edit?:
			| boolean
			| {
					readonly save?: 'explicit' | 'auto';
					readonly auto_save_ms?: number;
			  };
		/** The field rows are first grouped by; the viewer's choice in the URL (`?<key>.group=`) replaces it. */
		group_by?: string;
		/** A numeric rank field: rows reorder by drag or keyboard, and each move writes it. */
		reorder_by?: string;
		/** What the footer shows for each column of the selected cells. */
		selection_matrix_aggregation?: SelectionMatrixAggregation<R, K>;
	};
	const localSource = <R extends Values>(value: TableSource<R>): value is readonly R[] =>
		Array.isArray(value);
	const tableInput = <R extends Values>(value: TableSource<R>) => {
		if (typeof value === 'string') return { _tag: 'model' as const, name: value };
		return { _tag: 'local' as const, rows: value };
	};
</script>

<script lang="ts" generics="S extends TableSource, Ctx extends UiContext = UiContext">
	import { format_value as show } from '../kinds/kind.js';
	import { recordText } from '../kinds/record-text.js';
	import { in_language } from '../i18n.js';
	import { async_action, fork, observe_once } from '../effect/index.js';
	import { getAllContexts, onDestroy, untrack } from 'svelte';
	import { MediaQuery, SvelteSet } from 'svelte/reactivity';
	import {
		bind_hold,
		create_cell_range,
		create_grid_focus,
		create_inline_edit,
		create_reorder,
		create_selection,
		create_swipe_actions,
		create_table_columns,
		Debounced,
		format_shortcut,
		register_shortcut_scope,
		rubber_band,
		text_to_cells,
		watch as onChange_,
		type GridCell,
		type ReorderDragState
	} from '../behaviors/index.js';
	import {
		noStaged,
		pastePlan,
		pasteText,
		saved,
		stage,
		undoStaged,
		type Copied,
		type Staged,
		type Verdict
	} from '../behaviors/sheet.kernel.js';
	import { motion_duration } from '../behaviors/motion.js';
	import { currentSearchParams, replaceSearchParams } from '../utilities/url.js';
	import { Button } from '../primitives/button/index.js';
	import { confirm_action } from '../primitives/dialog/confirm.js';
	import * as Popover from '../primitives/popover/index.js';
	import Tooltip from '../primitives/tooltip/tooltip.svelte';
	import { virtual_grid } from '../primitives/virtual/virtual.svelte.js';
	import { computeColumnWindow } from './column-window.kernel.js';
	import { coarsePointer, narrowViewport, ui_text } from '../primitives/utils.js';
	import {
		edgesFrom,
		enum_text,
		fileProblem,
		format,
		likeWhere,
		picker_read,
		problems,
		shownKind,
		value_object,
		type Value as KindValue
	} from '../kinds/kind.js';
	import { actOutcome, notify } from '../actions/outcome.js';
	import { follow_run, starts_run } from '../runs/follow.js';
	import { matchesLock } from '../record/lock.js';
	import { KINDS, presentation } from '../kinds/registry.js';
	import Editor, { load_editor } from '../kinds/lazy-editor.svelte';
	import Checkbox from '../primitives/checkbox/checkbox.svelte';
	import { open_record } from '../record/navigation.js';
	import { provide_model } from '../model/context.js';
	import { optional_fuselage_of, withQueries } from '../client/context.js';
	import type { ViewFuselage } from '../client/contract.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { adjacentCell, editKey, matrixEditor } from '../behaviors/matrix.js';
	import ColumnMenu from './ColumnMenu.svelte';
	import ColumnFilter from './ColumnFilter.svelte';
	import ColumnResizeHandle from './ColumnResizeHandle.svelte';
	import RowCard from './RowCard.svelte';
	import RowMenu from './RowMenu.svelte';
	import SelectionBar, { SELECT_BOX } from './SelectionBar.svelte';
	import TablePager from './TablePager.svelte';
	import {
		create_nested_table_coordinator,
		provide_nested_table_coordinator
	} from './nested-context.svelte.js';
	import { toast } from '../toast/toast.svelte.js';
	import { localExposure, matches, sortRows } from '../filter/local.js';
	import { orderOf, sortable } from '../filter/order.js';
	import { and, compact } from '../filter/scope.js';
	import { filesOf, like, valueAt } from '../cell/value.js';
	import { humanize, label, lowerLead, msg, singular, catalogText } from '../text/messages.js';
	import {
		label_read,
		label_wave,
		labelled,
		listRequest,
		refOf,
		unref,
		type Ref
	} from '../relations/select.js';
	import { page_of, READ_LIMIT, request_json } from '../read/request.js';
	import {
		rangeText,
		readTableState,
		searchRows,
		writeTableState,
		type TableState
	} from './model.js';
	import { mapped, queryState, type Reading, type ReadState } from '../read/state.js';
	import { childOf, resolve } from '../filter/catalog.js';
	import { viewState } from '../filter/view-state.svelte.js';
	import ViewToolbar, { selectionEnabled } from '../model/ViewToolbar.svelte';
	import BulkActions from '../model/BulkActions.svelte';
	import ReadGate from '../read/ReadGate.svelte';
	import Translated from '../cell/Translated.svelte';
	import Value from '../cell/Value.svelte';
	import Overflow from '../cell/Overflow.svelte';
	import ApprovalAccent from '../approval/ApprovalAccent.svelte';
	import {
		approvalOf,
		approvalText,
		changeText,
		frozen,
		lockText,
		type RowChange
	} from '../approval/row.js';
	import { use_held_changes } from '../approval/changed.svelte.js';
	import {
		diffEditDraftCell,
		draftAsTableRow,
		matchesDraftPartition,
		mergeEditDraftRow,
		resolveRowAccentState,
		type LocalDraft,
		type LocalDraftMeta
	} from '../form/local-drafts.kernel.js';
	import {
		deleteLocalDraft,
		localCreateDrafts,
		localEditDraftsFullMap
	} from '../form/local-drafts.svelte.js';
	import Changed from '../kinds/changed.svelte';
	import type { Former } from '../kinds/show.svelte';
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
		fit_content = false,
		toolbar = {},
		summary,
		chrome = 'default',
		header,
		footer: customFooter,
		controlled: rawControlled,
		embedded: rawEmbedded,
		row_class,
		row_change,
		row_trailing,
		row_detail,
		has_row_detail,
		collapsible_detail = false,
		default_detail_collapsed = false,
		detail_open,
		include,
		on_rows,
		actions = [],
		key,
		landmark,
		empty,
		on_open,
		on_change: rawOnChange,
		add: rawAdd,
		remove: rawRemove,
		inline_edit = false,
		group_by,
		reorder_by,
		selection_matrix_aggregation
	}: TableProps<
		S,
		PolicyRowIn<S, PolicyOf<Ctx>>,
		PolicyColumnsIn<S, PolicyOf<Ctx>>,
		Ctx
	> = $props();
	const client = $derived(optional_fuselage_of(ctx));
	if (untrack(() => client === undefined && !localSource(of)))
		throw new Error('A view needs the shell: pass the page ctx with its ui.fuselage.');
	const host = () => {
		if (client === undefined) throw new Error('A remote table needs the shell.');
		return client;
	};
	const text: Pick<ViewFuselage, 't'> = $derived(client ?? { t: (key) => key });
	const uiText = ui_text();
	const kinds = $derived(ctx.ui.kinds);

	type ReadRow = RowIn<S> & Partial<ColumnsIn<S>>;
	type DrawnColumn =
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
		  };
	// Keep the actual input's type alongside the tagged presentation; deriving only its name loses S.
	const input = $derived<S>(of);
	const tableSource = $derived(tableInput<ReadRow>(of));
	const kind = $derived(tableSource._tag);
	const controlled = $derived(kind === 'local' && rawControlled === true);
	const embedded = $derived(kind === 'local' && rawEmbedded === true);
	const integrated = $derived(!embedded && chrome === 'integrated');
	const on_change = $derived<((next: RowIn<S>[]) => void) | undefined>(
		kind === 'local' ? rawOnChange : undefined
	);
	const add = $derived<(() => RowIn<S>) | undefined>(kind === 'local' ? rawAdd : undefined);
	const remove = $derived(kind === 'local' && rawRemove === true);
	const model = $derived(tableSource._tag === 'model' ? tableSource.name : '');
	const inlineEditEnabled = $derived(
		kind === 'model' && inline_edit !== false && inline_edit !== undefined
	);
	// an editable table loads its cell editor ahead of the first edit; a read-only one never loads it
	onChange_(
		() => inlineEditEnabled,
		(editable) => {
			if (editable)
				load_editor().catch((cause: unknown) =>
					console.warn('[ui/table] The cell editor could not load ahead of an edit:', cause)
				);
		}
	);
	const save_mode = $derived<'explicit' | 'auto'>(
		typeof inline_edit === 'object' && inline_edit !== null && inline_edit.save === 'auto'
			? 'auto'
			: 'explicit'
	);
	const auto_save_ms = $derived(
		typeof inline_edit === 'object' &&
			inline_edit !== null &&
			typeof inline_edit.auto_save_ms === 'number'
			? inline_edit.auto_save_ms
			: 800
	);
	/** The columns as authored; a page may name only `of`, and every field the model exposes becomes a column. */
	type Column = Col<RowIn<S>, ColumnsIn<S>> | AutomaticColumn;
	const columns = $derived<readonly Column[]>(
		authoredColumns.length > 0
			? authoredColumns
			: Object.keys(kinds.catalog?.[model]?.fields ?? {})
					.filter((field) => kinds.catalog?.[model]?.write_only?.includes(field) !== true)
					.map((field) => ({ field }))
	);

	const urlKey = $derived(key ?? (model || 'rows'));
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
			row_change ||
			row_trailing ||
			actions.length ||
			on_open ||
			selection_matrix_aggregation !== undefined ||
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
	const canFilter = $derived(!controlled);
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
	const sorts = $derived(controlled ? [] : sortable(catalog[source], kind !== 'local', catalog));
	const vs = viewState(() => ctx, {
		key: () => urlKey,
		model: () => source,
		catalog: () => catalog,
		initial_filter: () => initial_filter,
		enabled: () => !controlled
	});
	// ── row grouping (`group_by` prop + URL `?<key>.group=`) ──
	let groupMode = $state<'inherit' | 'none'>('inherit');
	const activeGroupBy = $derived<string | null>(
		vs.groupBy ?? (groupMode === 'none' ? null : (group_by ?? null))
	);
	const setGroupBy = (field: string | null) => {
		if (field === null || field.trim() === '') {
			vs.setGroupBy(null);
			groupMode = 'none';
		} else {
			groupMode = 'inherit';
			vs.setGroupBy(field);
		}
	};
	const collapsedGroups = new SvelteSet<string>();
	function toggleGroup(groupKey: string) {
		if (collapsedGroups.has(groupKey)) collapsedGroups.delete(groupKey);
		else collapsedGroups.add(groupKey);
	}
	onChange_(
		() => activeGroupBy,
		() => {
			collapsedGroups.clear();
			win.reset();
		},
		{ lazy: true }
	);
	const isGroupableField = (field: string): boolean => {
		const k = kindOf(field) ?? catalog[source]?.fields[field];
		if (k !== undefined) {
			if (k.many === true) return false;
			if (k.kind === 'enum' || k.kind === 'state' || k.kind === 'bool' || k.kind === 'ref')
				return true;
		}
		const rel = exposed?.relations?.[field];
		if (rel !== undefined && !(exposed?.many?.includes(field) ?? false)) return true;
		return false;
	};
	const groupable = $derived.by(
		(): readonly { readonly field: string; readonly label: string }[] => {
			const seen = new Set<string>();
			const out: { readonly field: string; readonly label: string }[] = [];
			const addField = (field: string, lbl: string) => {
				if (seen.has(field) || exposed?.write_only?.includes(field) || !isGroupableField(field))
					return;
				seen.add(field);
				out.push({ field, label: lbl });
			};
			for (const c of columns) {
				const f = colOf(c).field;
				addField(f, colLabel(c));
			}
			if (exposed !== undefined) {
				for (const f of Object.keys(exposed.fields)) addField(f, fieldLabel(f));
				for (const f of Object.keys(exposed.relations ?? {})) addField(f, fieldLabel(f));
			}
			return out;
		}
	);
	// Ensure activeGroupBy / reorder_by fields are fetched even when not explicitly listed in `columns`.
	const extraQueryFields = $derived.by((): readonly string[] => {
		if (kind !== 'model' || exposed === undefined) return [];
		const extra: string[] = [];
		if (
			activeGroupBy !== null &&
			(activeGroupBy in exposed.fields ||
				(exposed.relations !== undefined && activeGroupBy in exposed.relations))
		) {
			extra.push(activeGroupBy);
		}
		if (reorder_by !== undefined && reorder_by in exposed.fields) {
			extra.push(reorder_by);
		}
		return extra;
	});
	const queryFields = $derived(
		extraQueryFields.length === 0 ? fields : [...new Set([...fields, ...extraQueryFields])]
	);
	const queryRefs = $derived(
		activeGroupBy !== null &&
			kind === 'model' &&
			exposed?.relations?.[activeGroupBy] !== undefined &&
			!refs.includes(activeGroupBy)
			? [...refs, activeGroupBy]
			: refs
	);
	const queryProjection = $derived(
		projection === undefined || extraQueryFields.length === 0
			? projection
			: [...new Set([...projection, ...extraQueryFields])]
	);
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
				`:scope > tbody > tr > td[data-column-cell="${CSS.escape(field)}"]`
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
			head.textContent =
				th.querySelector('[data-column-label]')?.textContent ?? th.textContent ?? '';
		}
		overlay.append(head);

		const cells = tableEl.querySelectorAll<HTMLElement>(
			`:scope > tbody > tr > td[data-column-cell="${CSS.escape(state.key)}"]`
		);
		let added = 0;
		for (const cellEl of cells) {
			if (added >= 30) break;
			const cellRect = cellEl.getBoundingClientRect();
			if (
				scrollRect !== undefined &&
				(cellRect.bottom < scrollRect.top || cellRect.top > scrollRect.bottom)
			) {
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
		active: () => grid && !fit_content && (shownRows.length > 0 || matchingDrafts.length > 0),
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
	const withInclude = (req: Request): Request => {
		if (include === undefined) return req;
		const declared = kinds.catalog?.[model]?.layers ?? [];
		const merged: { [path: string]: Layer } = { ...req };
		for (const [relPath, layer] of Object.entries(include)) {
			if (!declared.includes(relPath)) continue;
			const fullPath = `${model}.${relPath}`;
			const existing = merged[fullPath];
			merged[fullPath] =
				existing === undefined
					? layer
					: {
							...existing,
							...layer,
							fields:
								existing.fields !== undefined && layer.fields !== undefined
									? [...new Set([...existing.fields, ...layer.fields])]
									: (layer.fields ?? existing.fields)
						};
		}
		return merged;
	};
	const page = $derived.by((): Reading<Page<ReadRow>> | null => {
		const after = st.after ?? undefined;
		if (kind === 'model' && probe !== null)
			return mapped(
				host().source_query(
					input,
					request_json(
						withInclude(
							listRequest(
								kinds.catalog,
								model,
								{
									search: { [probe.index]: probe.input },
									where: scope,
									limit: size,
									fields: queryProjection
								},
								queryFields,
								queryRefs
							)
						)
					)
				),
				(answer) => page_of(answer, model)
			);
		// every page is live, a later one (a cursor restored from the URL too) as the rows after its cursor
		if (kind === 'model')
			return mapped(
				host().source_query(
					input,
					request_json(
						withInclude(
							listRequest(
								kinds.catalog,
								model,
								{ ...searched, order_by: order, limit: size, after, fields: queryProjection },
								queryFields,
								queryRefs
							)
						)
					)
				),
				(answer) => page_of(answer, model)
			);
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
	const sourceKey = $derived(`${kind}:${model}`);
	let settled = $state.raw<{
		readonly sourceKey: string;
		readonly rows: readonly ReadRow[];
		readonly next: string | null;
	} | null>(null);
	const unnamed: ReadState<readonly ReadRow[]> = $derived(
		kind === 'local'
			? { kind: 'ready', value: local }
			: pageState.kind === 'ready'
				? { kind: 'ready', value: pageState.value.rows }
				: pageState
	);
	// ── local browser drafts: auto-saved creates flush unfiltered to page 1 top; edits accent existing rows ──
	const draftDefaults = $derived.by((): Record<string, KindValue> => {
		const out: Record<string, KindValue> = {};
		for (const [f, k] of Object.entries(exposed?.fields ?? {})) {
			if (k.kind === 'state') out[f] = k.initial;
		}
		return out;
	});
	const rawCreateDrafts = $derived(
		canNew && kind === 'model' && model !== '' && back.length === 0 && st.after === null
			? localCreateDrafts(client?.actor, model)
			: []
	);
	const matchingDrafts = $derived.by(() => {
		const fixedScope = and(where, hidden_where);
		return rawCreateDrafts.flatMap((draft) => {
			if (!matchesDraftPartition(draft, fixedScope)) return [];
			const row = draftAsTableRow(draft, draftDefaults);
			return [{ draft, row }];
		});
	});
	const editDraftsFull = $derived(
		kind === 'model' && model !== ''
			? localEditDraftsFullMap(client?.actor, model)
			: new Map<string, LocalDraft>()
	);
	const editDrafts = $derived(
		new Map<string, LocalDraftMeta>(
			[...editDraftsFull.entries()].map(([id, d]) => [
				id,
				{ kind: 'update', id: d.id, saved_at: d.saved_at }
			])
		)
	);
	const canReorderRows = $derived(
		kind === 'model' &&
			model !== '' &&
			reorder_by !== undefined &&
			reorder_by !== '' &&
			activeGroupBy === null &&
			exposed?.grants?.update !== 'denied' &&
			exposed?.grants?.update !== 'unsupported' &&
			(exposed?.update?.columns.includes(reorder_by) ?? false) &&
			exposed?.readonly_fields?.[reorder_by] === undefined
	);
	const hasActions = $derived(
		actions.length > 0 ||
			(kind === 'local' && !!on_change && !!remove) ||
			(canReorderRows && coarsePointer.current)
	);
	const editDraftFullOf = (row: ReadRow): LocalDraft | null =>
		recordRow(row) ? (editDraftsFull.get(String(row.id)) ?? null) : null;
	const editDraftOf = (row: ReadRow): LocalDraftMeta | null =>
		recordRow(row) ? (editDrafts.get(String(row.id)) ?? null) : null;
	function openDraft(draft: LocalDraft) {
		if (kind !== 'model' || model === '') return;
		open_record(model, 'new', {
			draft: draft.id,
			...(Object.keys(draft.prefill).length > 0 ? { values: draft.prefill } : {}),
			contexts
		});
	}
	function discardCreateDraft(draft: LocalDraft) {
		if (kind !== 'model' || model === '') return;
		deleteLocalDraft(client?.actor, model, 'create', draft.id);
		toast.success(msg(text, 'draft.discarded'));
	}
	function discardEditDraft(recordId: string) {
		if (kind !== 'model' || model === '') return;
		deleteLocalDraft(client?.actor, model, 'update', recordId);
		toast.success(msg(text, 'draft.discarded'));
	}
	// a relation its query joins as no layer (a `sys_user` owner) labels its targets in one read after the page; the page
	// shows once they are named, so no cell holds an id first and no column is measured by one
	const editDraftMergedRows = $derived.by((): readonly (readonly [string, Values])[] => {
		if (kind !== 'model' || unnamed.kind !== 'ready' || editDraftsFull.size === 0) return [];
		const out: (readonly [string, Values])[] = [];
		for (const row of unnamed.value) {
			if (!recordRow(row)) continue;
			const draft = editDraftsFull.get(String(row.id));
			if (draft === undefined) continue;
			out.push([String(row.id), mergeEditDraftRow(row, draft)]);
		}
		return out;
	});
	const draftLabelRefs = $derived.by((): readonly string[] => {
		if (kind !== 'model' || exposed?.relations === undefined) return queryRefs;
		if (matchingDrafts.length === 0 && editDraftsFull.size === 0) return queryRefs;
		const seen = new Set(queryRefs);
		for (const { draft } of matchingDrafts) {
			for (const f of Object.keys(draft.values)) {
				if (f in exposed.relations) seen.add(f);
			}
		}
		for (const draft of editDraftsFull.values()) {
			for (const f of Object.keys(draft.values)) {
				if (f in exposed.relations) seen.add(f);
			}
		}
		return seen.size === queryRefs.length ? queryRefs : [...seen];
	});
	const labelRequest = $derived(
		kind === 'model' && unnamed.kind === 'ready'
			? label_wave(kinds.catalog, model, draftLabelRefs, [
					...unnamed.value,
					...matchingDrafts.map((entry) => entry.row),
					...editDraftMergedRows.map(([, merged]) => merged)
				])
			: null
	);
	const labels = $derived(labelRequest === null ? null : host().query(labelRequest));
	const view: ReadState<readonly ReadRow[]> = $derived(
		labels !== null && labels.current === undefined && labels.error === undefined
			? { kind: 'loading' }
			: unnamed
	);
	const rawNext = $derived(pageState.kind === 'ready' ? pageState.value.next : null);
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
	$effect(() => {
		if (on_rows !== undefined) on_rows(shownRows);
	});
	const draftPresented = $derived(
		new Map<string, Values>(
			matchingDrafts.map(({ draft, row }) => [
				draft.id,
				draftLabelRefs.length === 0
					? row
					: (labelled(
							kinds.catalog,
							model,
							draftLabelRefs,
							unref(kinds.catalog, model, draftLabelRefs, [row]),
							labels?.current
						)[0] ?? row)
			])
		)
	);
	const editDraftPresented = $derived(
		new Map<string, Values>(
			editDraftMergedRows.map(([id, merged]) => [
				id,
				draftLabelRefs.length === 0
					? merged
					: (labelled(
							kinds.catalog,
							model,
							draftLabelRefs,
							unref(kinds.catalog, model, draftLabelRefs, [merged]),
							labels?.current
						)[0] ?? merged)
			])
		)
	);
	const presented = $derived(
		kind !== 'model' || queryRefs.length === 0
			? null
			: new Map(
					shownRows.map<[ReadRow, Values]>((row) => [
						row,
						typeof row['id'] === 'string'
							? (labelled(
									kinds.catalog,
									model,
									queryRefs,
									unref(kinds.catalog, model, queryRefs, [row]),
									labels?.current
								)[0] ?? row)
							: row
					])
				)
	);
	// an empty table keeps the card its rows would fill, so loading, empty and full are one shape
	const emptyCard = $derived(
		embedded ? 'min-w-0' : 'bg-card flex min-w-0 flex-1 flex-col justify-center rounded-md border'
	);
	const rowKey = (index: number) => {
		const id = shownRows[index]?.['id'];
		return typeof id === 'string' ? id : String(index);
	};
	// one layout renders: the grid from md up (or always, for a grid, an editable array or an embedded matrix), else cards
	const grid = $derived(
		embedded || layout === 'grid' || (kind === 'local' && !!on_change) || !narrowViewport.current
	);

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

	// ── the count: the first page's `total` (every row the scope and search match), kept while later pages turn: they read
	// the same rows past a cursor and count nothing. A new scope, search or sort starts again at a counted first page; an
	// index search has none ──
	let lastTotal = $state<number | null>(null);
	const pageTotal = (s: typeof pageState) => (s.kind === 'ready' ? s.value.total : undefined);
	onChange_(
		() => [sourceKey, kind, probe, pageState] as const,
		([_src, k, p, s], prev) => {
			if (prev !== undefined && prev[0] !== _src) lastTotal = null;
			if (k !== 'model' || p !== null) {
				lastTotal = null;
			} else if (s.kind === 'ready') {
				lastTotal = pageTotal(s) ?? (st.after === null ? null : lastTotal);
			} else if (s.kind !== 'loading') {
				lastTotal = null;
			}
		}
	);
	const count = $derived(
		kind !== 'model' || probe !== null
			? null
			: (pageTotal(pageState) ??
					(pageState.kind === 'ready' || pageState.kind === 'loading' ? lastTotal : null))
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
		if (on) clearCellSelection();
		if (!on) matchingRequest = null;
		for (const id of onPage(rows)) on ? selected.add(id) : selected.delete(id);
	};
	const toggleRowCheck = (id: SelectedId, checked: boolean, shift: boolean) => {
		if (checked || shift) clearCellSelection();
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
	const matching = $derived(kind === 'local' ? local.length : count);
	let matchingRequest = $state<symbol | null>(null);
	function clearSelection() {
		matchingRequest = null;
		selected.clear();
	}
	onDestroy(() => {
		matchingRequest = null;
		clearDragOverlay();
		for (const field of [...flipAnims.keys()]) cancelFlipAnims(field);
	});
	const cardHold = (row: ReadRow) =>
		bind_hold({
			delay: 340,
			keys: [],
			disabled: () => !selectable || !recordRow(row),
			on_hold: () => {
				if (recordRow(row)) toggleRowCheck(row.id, true, false);
			}
		});
	function selectMatching() {
		if (kind === 'local') return void local.filter(recordRow).forEach((r) => selected.add(r.id));
		const of = model;
		const query = searched;
		const searchText = qText;
		const request = Symbol();
		matchingRequest = request;
		const current = () =>
			matchingRequest === request && model === of && searched === query && qText === searchText;
		fork(
			// ids only: a plain read, not a model view (which reads every list field)
			host()
				.query(request_json({ [of]: { ...query, fields: [], limit: READ_LIMIT } }))
				.pipe(
					Effect.tap((answer) =>
						Effect.sync(() => {
							if (!current()) return;
							notice = null;
							for (const { id } of answer[of]?.rows ?? []) if (matchedId(id)) selected.add(id);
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
	function moveRowBy(row: ReadRow, delta: -1 | 1): void {
		if (!canReorderRows || !recordRow(row)) return;
		const id = String(row.id);
		const idx = reorderRowIds.indexOf(id);
		const nextIdx = idx + delta;
		if (idx < 0 || nextIdx < 0 || nextIdx >= reorderRowIds.length) return;
		const targetId = reorderRowIds[nextIdx];
		if (targetId === undefined || isRowReorderDisabled(id) || isRowReorderDisabled(targetId))
			return;
		const nextOrder = [...reorderRowIds];
		nextOrder.splice(idx, 1);
		nextOrder.splice(nextIdx, 0, id);
		commitRowReorder(idx, nextIdx, nextOrder);
	}
	function inlineInputMode(
		field: string
	): 'decimal' | 'numeric' | 'email' | 'url' | 'tel' | undefined {
		const k = kindOf(field);
		if (k === undefined) return undefined;
		if (k.kind === 'int') return 'numeric';
		if (k.kind === 'decimal' || k.kind === 'money' || k.kind === 'number') return 'decimal';
		if (k.kind === 'text') {
			if (k.format === 'email') return 'email';
			if (k.format === 'url') return 'url';
			if (k.format === 'phone') return 'tel';
		}
		return undefined;
	}
	/** A row's actions as its menu shows them: touch reorder moves, the author's, then a local editable grid's Remove. */
	const rowMenu = (row: ReadRow) => {
		const reorderItems: { label: string; run: () => void }[] = [];
		if (canReorderRows && coarsePointer.current && recordRow(row)) {
			const id = String(row.id);
			const idx = reorderRowIds.indexOf(id);
			const prevId = idx > 0 ? reorderRowIds[idx - 1] : undefined;
			const nextId =
				idx >= 0 && idx < reorderRowIds.length - 1 ? reorderRowIds[idx + 1] : undefined;
			if (prevId !== undefined && !isRowReorderDisabled(id) && !isRowReorderDisabled(prevId)) {
				reorderItems.push({ label: msg(text, 'view.up'), run: () => moveRowBy(row, -1) });
			}
			if (nextId !== undefined && !isRowReorderDisabled(id) && !isRowReorderDisabled(nextId)) {
				reorderItems.push({ label: msg(text, 'view.down'), run: () => moveRowBy(row, 1) });
			}
		}
		return [
			...reorderItems,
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
	};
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
								Effect.flatMap((output) => {
									// a handler typed `() => void` may still return a value
									if (!Effect.isEffect(output)) return Effect.void;
									return starts_run(output)
										? Effect.tap(output, () => Effect.sync(() => follow_run(ctx, output)))
										: output;
								}),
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
										model,
										{ ...searched, order_by: order, limit: READ_LIMIT, fields: projection },
										fields,
										refs,
										true
									)
								)
							)
							.pipe(Effect.map((answer) => page_of(answer, model)?.rows ?? []))
				}
			: tb.export === true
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
	const hasRowAccents = $derived(
		matchingDrafts.length > 0 ||
			shownRows.some((r) => resolveRowAccentState(approvalOf(r), editDraftOf(r)) !== null)
	);
	const hasOverlay = $derived(
		selectable || row_trailing !== undefined || (!hasActions && hasRowAccents)
	);
	const selecting = $derived(selected.size > 0);
	const tsvCell = (value: string) => value.replaceAll('\t', ' ').replaceAll(/\r?\n/g, ' ');
	let lastCopiedPayload: Copied | null = null;
	function writeClipboard(payload: string, successMessage: string) {
		lastCopiedPayload = { text: payload, osWritten: false };
		const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
		if (typeof write === 'function') {
			void write.call(navigator.clipboard, payload).then(
				() => {
					lastCopiedPayload = { text: payload, osWritten: true };
					toast.success(successMessage);
				},
				() => {
					toast.error(msg(text, 'table.copyFailed'));
				}
			);
			return;
		}
		toast.error(msg(text, 'table.copyFailed'));
	}
	function selectedRowsPayload(): { readonly payload: string; readonly message: string } | null {
		const picked = shownRows.filter((r) => recordRow(r) && selected.has(r.id));
		if (picked.length === 0) return null;
		const header = ordered.map((c) => tsvCell(colLabel(c))).join('\t');
		const body = picked.map((row) =>
			ordered.map((c) => tsvCell(fullText(row, colOf(c).field))).join('\t')
		);
		return {
			payload: [header, ...body].join('\n'),
			message:
				picked.length === 1
					? msg(text, 'table.copiedOne')
					: msg(text, 'table.copied', { n: picked.length })
		};
	}
	function copySelected() {
		const res = selectedRowsPayload();
		if (res === null) return;
		writeClipboard(res.payload, res.message);
	}

	// ── 2D cell selection, range TSV copy/paste & inline cell editing ──
	const cellTextAt = (cell: GridCell): string => {
		const r = shownRows[cell.row];
		const c = ordered[cell.col];
		return r !== undefined && c !== undefined ? fullText(r, colOf(c).field) : '';
	};
	type DragMode =
		| { readonly kind: 'none' }
		| { readonly kind: 'pending_range'; readonly anchor: GridCell }
		| { readonly kind: 'range'; readonly moved: boolean }
		| { readonly kind: 'fill' };
	let dragMode = $state<DragMode>({ kind: 'none' });
	let suppressNextCellClick = false;
	const cellRange = create_cell_range({
		rows: () => shownRows.length,
		cols: () => ordered.length
	});
	const matrix = $derived(embedded || on_change !== undefined);
	const editor = matrixEditor();
	// The range owns the cursor. Move it before focusing a cell so the resulting
	// focusin cannot replace a Shift selection with a new anchor.
	const activeCell = $derived(cellRange.range?.end ?? null);
	const multiple = $derived.by(() => {
		const bounds = cellRange.bounds;
		return bounds !== null && (bounds.top !== bounds.bottom || bounds.left !== bounds.right);
	});
	const gridFocus = create_grid_focus({
		rows: () => shownRows.length,
		cols: () => ordered.length,
		active: () => activeCell,
		on_move: (cell, { shift, from }) => {
			if (shift) cellRange.extend(cell, from ?? cell);
			else cellRange.start(cell);
			if (cell.col >= pinCount) colWin.reveal(cell.col - pinCount);
		}
	});
	const focusInput = (el: HTMLInputElement) => {
		if (coarsePointer.current) return;
		queueMicrotask(() => {
			if (!el.isConnected) return;
			el.focus({ preventScroll: true });
			const len = el.value.length;
			el.setSelectionRange(len, len);
		});
	};
	type EditWidget = 'text' | 'bool' | 'state' | 'enum' | 'relation' | 'editor';
	const TEXT_INLINE_KINDS = new Set(['text', 'int', 'decimal', 'money']);
	const POPOVER_EDITOR_KINDS = new Set([
		'date',
		'time',
		'instant',
		'period',
		'currency',
		'zone',
		'tags',
		'phone',
		'point',
		'custom',
		'ref'
	]);
	function relationOf(field: string) {
		return exposed?.relations?.[field];
	}
	function relationTargetOf(field: string): string | null {
		const rel = relationOf(field);
		if (rel !== undefined && rel.targets.length === 1) return rel.targets[0] ?? null;
		const k = kindOf(field);
		if (k?.kind === 'ref' && typeof k.to === 'string') return k.to;
		return null;
	}
	function editWidgetOf(field: string): EditWidget | null {
		if (kind !== 'model') return null;
		const col = colByField.get(field);
		if (col !== undefined && colOf(col).cell !== undefined) return null;
		const rel = relationOf(field);
		if (rel !== undefined) return rel.targets.length === 1 ? 'relation' : 'editor';
		const k = kindOf(field);
		if (k === undefined) return null;
		if (k.kind === 'state') return 'state';
		if (k.kind === 'enum') return 'enum';
		if (k.kind === 'bool') return 'bool';
		if (k.kind === 'ref' && typeof k.to === 'string') return 'relation';
		if (presentation(k).derived) return null;
		if (k.kind === 'text' && (k.format === 'markdown' || k.format === 'cel')) return null;
		if (TEXT_INLINE_KINDS.has(k.kind)) return 'text';
		if (POPOVER_EDITOR_KINDS.has(k.kind)) return 'editor';
		return null;
	}
	function columnReadonlyReason(field: string): string | null {
		if (kind !== 'model') return null;
		const grant = exposed?.grants?.update;
		if (grant === 'denied') return msg(text, 'view.grantDeniedEdit');
		if (grant === 'unsupported') return msg(text, 'view.grantUnsupportedEdit');
		const ro = exposed?.readonly_fields?.[field];
		if (ro === 'sync_owned') return msg(text, 'table.readonlySync');
		if (ro === 'owned_parent') return msg(text, 'table.readonlyParent');
		const k = kindOf(field);
		if (k !== undefined && k.kind !== 'state' && presentation(k).derived)
			return msg(text, 'table.readonlyComputed');
		if (!(exposed?.update?.columns.includes(field) ?? false))
			return msg(text, 'table.readonlyNoPermission');
		if (editWidgetOf(field) === null) return msg(text, 'table.editInSheet');
		return null;
	}
	function inlineEditReason(row: ReadRow, field: string): string | null {
		if (kind !== 'model' || !recordRow(row)) return 'unsupported';
		const colReason = columnReadonlyReason(field);
		if (colReason !== null) return colReason;
		if (
			(exposed?.locks ?? []).some(
				(lock) => matchesLock(row, lock.where) && !(lock.except?.includes(field) ?? false)
			)
		)
			return msg(text, 'record.locked');
		const held = approvalOf(row);
		if (held?.pending_delete === true) return msg(text, 'table.pendingDelete');
		if (held?.status === 'Pending') return lockText(text, held);
		return null;
	}
	const isInlineEditable = (row: ReadRow, field: string) => inlineEditReason(row, field) === null;
	function isColumnConditional(field: string): boolean {
		return (
			exposed?.grants?.update === 'conditional' ||
			(exposed?.grants?.conditional_columns?.includes(field) ?? false)
		);
	}
	function sameFieldType(aField: string, bField: string): boolean {
		if (aField === bField) return true;
		const relA = relationOf(aField);
		const relB = relationOf(bField);
		if (relA !== undefined || relB !== undefined) {
			if (relA === undefined || relB === undefined) return false;
			return (
				relA.targets.length === relB.targets.length &&
				relA.targets.every((t, idx) => t === relB.targets[idx])
			);
		}
		const ka = kindOf(aField);
		const kb = kindOf(bField);
		if (ka === undefined || kb === undefined || ka.kind !== kb.kind) return false;
		switch (ka.kind) {
			case 'text':
				return kb.kind === 'text' && (ka.format ?? 'plain') === (kb.format ?? 'plain');
			case 'money':
				return kb.kind === 'money' && ka.currency === kb.currency;
			case 'enum':
				return (
					kb.kind === 'enum' &&
					ka.values.length === kb.values.length &&
					ka.values.every((v, idx) => v === kb.values[idx])
				);
			case 'state':
				return false;
			case 'custom':
				return kb.kind === 'custom' && ka.of === kb.of;
			case 'ref':
				return kb.kind === 'ref' && JSON.stringify(ka.to) === JSON.stringify(kb.to);
			default:
				return true;
		}
	}
	function allowedStateTargets(
		field: string,
		k: Extract<Kind, { kind: 'state' }>,
		cur: string
	): readonly string[] {
		const declared = edgesFrom(k, cur);
		const grant = exposed?.grants?.moves?.[field];
		if (grant === undefined || grant === 'all') return declared;
		return declared.filter((to) => grant.includes(`${cur}->${to}`));
	}
	function canFillTarget(
		anchorRow: ReadRow,
		anchorField: string,
		targetRow: ReadRow,
		targetField: string
	): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
		if (!sameFieldType(anchorField, targetField)) {
			return { ok: false, reason: msg(text, 'table.differentDatatype') };
		}
		const editErr = inlineEditReason(targetRow, targetField);
		if (editErr !== null) return { ok: false, reason: editErr };
		const k = kindOf(targetField);
		if (k?.kind === 'state') {
			const anchorVal = String(valueAt(presentRow(anchorRow), anchorField) ?? k.initial);
			const cur = String(committedValue(targetRow, targetField) ?? k.initial);
			const legal = [cur, ...allowedStateTargets(targetField, k, cur)];
			if (!legal.includes(anchorVal)) {
				return {
					ok: false,
					reason: msg(text, 'table.cannotTransition', { from: cur, to: anchorVal })
				};
			}
		}
		return { ok: true };
	}
	// ── staged dirty edits + per-cell syntactic/semantic validation errors ──
	type StagedBatchItem = {
		readonly target: { readonly id: string; readonly revision?: number };
		readonly set: Readonly<Record<string, KindValue>>;
	};
	const cellErrorKey = (id: string, field: string) => `${id}:${field}`;
	const sameValue = (a: KindValue, b: KindValue) => JSON.stringify(a) === JSON.stringify(b);
	let sheet = $state<Staged<KindValue>>(noStaged());
	/** The staged edits as one patch per row. */
	const stagedEdits = $derived.by(() => {
		const patches = new Map<string, Record<string, KindValue>>();
		for (const [key, value] of sheet.edits) {
			const at = key.lastIndexOf(':');
			const id = key.slice(0, at);
			const patch = patches.get(id) ?? {};
			patch[key.slice(at + 1)] = value;
			patches.set(id, patch);
		}
		return patches;
	});
	const cellErrors = $derived(sheet.errors);
	const saveAction = async_action<
		{ readonly modelName: string; readonly batch: readonly StagedBatchItem[] },
		{
			readonly batch: readonly StagedBatchItem[];
			readonly outcome: import('../client/contract.js').Outcome;
		},
		Error
	>(({ modelName, batch }) =>
		actOutcome(host().act({ [`${modelName}.update`]: batch })).pipe(
			Effect.map((outcome) => ({ batch, outcome }))
		)
	);
	const saveState = $derived<'idle' | 'saving'>(
		saveAction.phase.status === 'running' ? 'saving' : 'idle'
	);
	onChange_(
		() => saveAction.phase,
		(phase) => {
			if (phase.status === 'succeeded') {
				notify(text, phase.value.outcome);
				if (
					phase.value.outcome.kind === 'committed' ||
					phase.value.outcome.kind === 'pending_approval'
				) {
					sheet = saved(
						sheet,
						phase.value.batch.flatMap((item) =>
							Object.entries(item.set).map(([field, value]) => ({
								key: cellErrorKey(item.target.id, field),
								value
							}))
						),
						sameValue
					);
				}
				saveAction.reset();
			} else if (phase.status === 'failed') {
				toast.error(text.t(phase.error.message));
				saveAction.reset();
			}
		}
	);
	const cellErrorOf = (row: ReadRow, field: string): string | null =>
		recordRow(row) ? (cellErrors.get(cellErrorKey(row.id, field)) ?? null) : null;
	const errorCount = $derived(cellErrors.size);
	const stagedCount = $derived.by(() => {
		let total = 0;
		for (const fields of stagedEdits.values()) total += Object.keys(fields).length;
		return total;
	});
	const stagedNeedsApproval = $derived.by(() => {
		if (exposed?.grants?.update === 'conditional') return true;
		const cond = exposed?.grants?.conditional_columns;
		if (cond === undefined || cond.length === 0) return false;
		for (const patch of stagedEdits.values()) {
			if (Object.keys(patch).some((f) => cond.includes(f))) return true;
		}
		return false;
	});
	function isCellDirty(row: ReadRow, field: string): boolean {
		if (!recordRow(row)) return false;
		const entry = stagedEdits.get(row.id);
		return entry !== undefined && field in entry;
	}
	function committedValue(row: ReadRow, field: string): KindValue {
		return valueAt(presented?.get(row) ?? row, field) ?? null;
	}
	const asked = use_held_changes();
	/** What a cell held before a change still open: this person's own unsaved edit, else the one a request asks for. */
	function formerAt(row: ReadRow, field: string): (Former & { ref: Ref | undefined }) | undefined {
		if (!recordRow(row)) return undefined;
		if (isCellDirty(row, field)) {
			const value = committedValue(row, field);
			return value === null ? undefined : { value, row, ref: refOf(row, field) };
		}
		const former = kind === 'model' ? asked?.was(model, row.id, field, row) : undefined;
		return former === undefined
			? undefined
			: { ...former, ref: asked?.ref(model, field, former.value) };
	}
	function changeOf(row: RowIn<S>): RowChange | undefined {
		if (approvalOf(row)?.pending_delete === true) return 'removed';
		const own = row_change?.(row);
		if (own !== undefined || kind !== 'model' || !recordRow(row)) return own;
		const op = asked?.op(model, row.id);
		return op === 'create' ? 'added' : op === 'delete' ? 'removed' : undefined;
	}
	/** Counts a row this table marks as told; a local table's cells count their own. */
	const marks = (row: RowIn<S>, change: RowChange | undefined) =>
		change !== undefined && kind === 'model' && recordRow(row)
			? asked?.draws(model, row.id)
			: undefined;
	const CHANGE_CARD: Readonly<Record<RowChange, string>> = {
		added: 'bg-[color-mix(in_oklab,var(--color-success)_8%,var(--color-card))]',
		removed:
			'bg-[color-mix(in_oklab,var(--color-destructive)_8%,var(--color-card))] text-muted-foreground line-through'
	};
	const CHANGE_ROW: Readonly<Record<RowChange, string>> = {
		added: '[--row-bg:color-mix(in_oklab,var(--color-success)_8%,var(--color-card))]!',
		removed:
			'[--row-bg:color-mix(in_oklab,var(--color-destructive)_8%,var(--color-card))]! [&>td]:text-muted-foreground [&>td]:line-through [&>td_*]:[text-decoration-line:inherit]'
	};
	const hasAnyEditableColumn = $derived(
		inlineEditEnabled &&
			exposed?.grants?.update !== 'denied' &&
			exposed?.grants?.update !== 'unsupported' &&
			(exposed?.update?.columns.length ?? 0) > 0
	);
	const modelReadonly = $derived(
		kind === 'model' &&
			exposed !== undefined &&
			exposed.grants !== undefined &&
			exposed.grants.update === 'unsupported' &&
			exposed.grants.create === 'unsupported' &&
			exposed.grants.delete === 'unsupported'
	);
	function isColumnInlineEditable(c: Column): boolean {
		if (!hasAnyEditableColumn) return false;
		return columnReadonlyReason(colOf(c).field) === null;
	}
	const allRowsLocked = $derived(
		kind === 'model' &&
			shownRows.length > 0 &&
			(exposed?.locks?.length ?? 0) > 0 &&
			ordered.every((c) => {
				const f = colOf(c).field;
				return shownRows.every((r) => !isInlineEditable(r, f));
			})
	);
	const autoSavePending = new Debounced(
		() =>
			save_mode === 'auto' && saveState === 'idle' && stagedCount > 0 && errorCount === 0
				? stagedEdits
				: null,
		untrack(() => Math.max(150, auto_save_ms))
	);
	onDestroy(autoSavePending.cancel);
	onChange_(
		() => autoSavePending.current,
		(snap) => {
			if (
				save_mode === 'auto' &&
				snap !== null &&
				snap === stagedEdits &&
				stagedCount > 0 &&
				errorCount === 0 &&
				saveState === 'idle'
			) {
				saveStagedEdits();
			}
		}
	);
	function discardStagedEdits() {
		if (stagedCount === 0 && errorCount === 0) return;
		sheet = noStaged();
		toast.success(msg(text, 'table.discardedChanges'));
	}
	function undoStagedEdit() {
		sheet = undoStaged(sheet);
	}
	function saveStagedEdits() {
		if (
			kind !== 'model' ||
			model === '' ||
			stagedCount === 0 ||
			errorCount > 0 ||
			saveState === 'saving'
		)
			return;
		const batch: StagedBatchItem[] = [];
		for (const [id, patch] of stagedEdits.entries()) {
			if (Object.keys(patch).length === 0) continue;
			const row = shownRows.find((r) => recordRow(r) && r.id === id);
			batch.push({
				target: {
					id,
					...(row !== undefined && typeof row['revision'] === 'number'
						? { revision: row['revision'] }
						: {})
				},
				set: { ...patch }
			});
		}
		if (batch.length === 0) return;
		saveAction.run({ modelName: model, batch });
	}
	function rawEditString(row: ReadRow, field: string): string {
		const v = valueAt(presentRow(row), field);
		const k = kindOf(field);
		if (v === null || v === undefined) return '';
		if (k?.kind === 'money' && value_object(v) && 'amount' in v) {
			return String(v['amount'] ?? '');
		}
		return String(v);
	}
	function parseInlineValue(
		row: ReadRow,
		field: string,
		raw: string
	): { ok: true; value: KindValue } | { ok: false; reason: string } {
		const k = kindOf(field);
		if (k === undefined) return { ok: false, reason: msg(text, 'table.unknownField') };
		const trimmed = raw.trim();
		const validateKind = (
			val: KindValue
		): { ok: true; value: KindValue } | { ok: false; reason: string } => {
			const issues = problems(k, val, '', uiText);
			if (issues.size > 0) {
				const rawMsg = [...issues.values()][0] ?? msg(text, 'table.invalidValue');
				if (k.kind === 'int' && k.min !== undefined && k.max !== undefined) {
					return { ok: false, reason: msg(text, 'table.rangeBetween', { min: k.min, max: k.max }) };
				}
				if (k.kind === 'int' && k.min !== undefined && typeof val === 'number' && val < k.min) {
					return { ok: false, reason: msg(text, 'table.rangeMin', { min: k.min }) };
				}
				if (k.kind === 'int' && k.max !== undefined && typeof val === 'number' && val > k.max) {
					return { ok: false, reason: msg(text, 'table.rangeMax', { max: k.max }) };
				}
				return { ok: false, reason: text.t(rawMsg) };
			}
			return { ok: true, value: val };
		};
		if (trimmed === '') {
			return k.optional === true
				? { ok: true, value: null }
				: { ok: false, reason: msg(text, 'table.valueRequired') };
		}
		switch (k.kind) {
			case 'text':
			case 'date':
				return validateKind(trimmed);
			case 'int': {
				const n = Number(trimmed.replaceAll(',', ''));
				if (!Number.isInteger(n))
					return { ok: false, reason: msg(text, 'table.expectedWholeNumber') };
				return validateKind(n);
			}
			case 'decimal': {
				const clean = trimmed.replaceAll(',', '');
				if (!/^-?\d+(\.\d+)?$/.test(clean))
					return { ok: false, reason: msg(text, 'table.expectedNumber') };
				return validateKind(clean);
			}
			case 'money': {
				const clean = trimmed.replace(/[^0-9.-]/g, '');
				if (!/^-?\d+(\.\d+)?$/.test(clean))
					return { ok: false, reason: msg(text, 'table.expectedMoney') };
				return validateKind(clean);
			}
			case 'bool': {
				const lo = trimmed.toLowerCase();
				if (lo === 'true' || lo === 'yes' || lo === '1' || lo === '是')
					return { ok: true, value: true };
				if (lo === 'false' || lo === 'no' || lo === '0' || lo === '否')
					return { ok: true, value: false };
				return { ok: false, reason: msg(text, 'table.expectedBool') };
			}
			case 'enum': {
				const match = k.values.find(
					(v) => v === trimmed || v.toLowerCase() === trimmed.toLowerCase()
				);
				if (match === undefined)
					return {
						ok: false,
						reason: msg(text, 'table.chooseOneOf', { values: k.values.join(', ') })
					};
				return { ok: true, value: match };
			}
			case 'state': {
				const cur = String(committedValue(row, field) ?? k.initial);
				const allowed = [cur, ...allowedStateTargets(field, k, cur)];
				const match = allowed.find(
					(v) => v === trimmed || v.toLowerCase() === trimmed.toLowerCase()
				);
				if (match === undefined)
					return { ok: false, reason: msg(text, 'table.cannotMove', { from: cur, to: trimmed }) };
				return { ok: true, value: match };
			}
			default:
				return { ok: false, reason: msg(text, 'table.notInlineEditable') };
		}
	}
	function stageCellEdits(
		edits: readonly { readonly row: number; readonly col: number; readonly raw: string }[],
		options?: { readonly tolerant?: boolean; readonly label?: string }
	): { readonly applied: number; readonly skipped: number } {
		if (kind !== 'model' || model === '' || edits.length === 0) return { applied: 0, skipped: 0 };
		const verdicts: Verdict<KindValue>[] = [];
		let firstError: string | null = null;
		for (const e of edits) {
			const row = shownRows[e.row];
			const col = ordered[e.col];
			if (row === undefined || col === undefined || !recordRow(row)) continue;
			const field = colOf(col).field;
			if (!isInlineEditable(row, field)) {
				verdicts.push({ kind: 'skip' });
				continue;
			}
			const key = cellErrorKey(row.id, field);
			const parsed = parseInlineValue(row, field, e.raw);
			if (!parsed.ok) {
				verdicts.push({ kind: 'invalid', key, reason: parsed.reason });
				firstError ??= `${colLabel(col)}: ${parsed.reason}`;
			} else
				verdicts.push(
					sameValue(parsed.value, committedValue(row, field))
						? { kind: 'same', key }
						: { kind: 'set', key, value: parsed.value }
				);
		}
		// one entry typed into many cells stages for all of them or for none
		const step = stage(sheet, verdicts, options?.tolerant !== true);
		sheet = step.state;
		const applied = step.applied;
		const invalidCount = step.invalid;
		const skipped = step.skipped + step.invalid;
		if (applied === 0) {
			if (firstError !== null) toast.error(firstError);
			else if (skipped > 0) toast.error(msg(text, 'view.grantUnsupportedEdit'));
			return { applied: 0, skipped };
		}
		if (options?.label !== undefined) {
			const suffix =
				invalidCount > 0
					? skipped > invalidCount
						? msg(text, 'table.cellsInvalidSkipped', {
								invalid: invalidCount,
								skipped: skipped - invalidCount
							})
						: msg(text, 'table.cellsInvalid', { invalid: invalidCount })
					: skipped > 0
						? msg(text, 'table.cellsSkipped', { skipped })
						: '';
			const tail =
				save_mode === 'auto'
					? msg(text, 'table.autoSavingTail')
					: msg(text, 'table.saveHintTail', { keys: format_shortcut('mod+s') });
			toast.success(
				applied === 1
					? msg(text, 'table.cellsEditedOne', { action: options.label, suffix, tail })
					: msg(text, 'table.cellsEdited', { action: options.label, n: applied, suffix, tail })
			);
		}
		return { applied, skipped };
	}
	type PopoverEdit = {
		readonly kind: 'popover';
		readonly row: number;
		readonly col: number;
		readonly field: string;
		readonly widget: 'state' | 'enum' | 'relation' | 'editor';
		readonly targets: readonly GridCell[];
		value: KindValue;
		query: string;
		highlight: number;
	};
	type EditSession =
		| { readonly kind: 'idle' }
		| { readonly kind: 'text'; readonly targets: readonly GridCell[] }
		| PopoverEdit;
	let editSession = $state<EditSession>({ kind: 'idle' });
	const popoverEdit = $derived<PopoverEdit | null>(
		editSession.kind === 'popover' ? editSession : null
	);
	const inlineEdit = create_inline_edit({
		value: (key) => {
			const [rStr, cStr] = key.split(':');
			const r = Number(rStr),
				c = Number(cStr);
			const row = shownRows[r];
			const col = ordered[c];
			return row !== undefined && col !== undefined ? rawEditString(row, colOf(col).field) : '';
		},
		commit: (key, value) => {
			const targets = editSession.kind === 'text' ? editSession.targets : [];
			if (editSession.kind === 'text') editSession = { kind: 'idle' };
			const [rStr, cStr] = key.split(':');
			const r = Number(rStr),
				c = Number(cStr);
			if (!Number.isFinite(r) || !Number.isFinite(c)) return;
			if (targets.length > 1) {
				stageCellEdits(
					targets.map((cell) => ({ row: cell.row, col: cell.col, raw: value })),
					{
						label: msg(text, 'table.actionStaged')
					}
				);
				return;
			}
			const row = shownRows[r];
			const col = ordered[c];
			if (row === undefined || col === undefined) return;
			if (rawEditString(row, colOf(col).field) === value.trim()) return;
			stageCellEdits([{ row: r, col: c, raw: value }]);
		}
	});
	const singleColSelection = $derived.by(() => {
		const b = cellRange.bounds;
		if (b === null || b.left !== b.right) return null;
		const cells: GridCell[] = [];
		for (let r = b.top; r <= b.bottom; r++) cells.push({ row: r, col: b.left });
		return { col: b.left, cells };
	});
	let popoverPanelEl = $state<HTMLElement | null>(null);
	let stagedRefLabels = $state<ReadonlyMap<string, string>>(new Map());
	const relationHits = observe_once<
		readonly { readonly value: string; readonly label: string }[],
		unknown
	>(() => {
		const pe = popoverEdit;
		if (pe === null || pe.widget !== 'relation') return null;
		const targetModel = relationTargetOf(pe.field);
		const read = kinds.query;
		if (targetModel === null || read === undefined) return null;
		const targetExp = kinds.catalog?.[targetModel];
		const labels = targetExp?.label ?? [];
		const q = pe.query.trim();
		return read(
			withQueries(
				targetExp?.record_label !== undefined
					? label_read(kinds.catalog, targetModel, picker_read(targetExp, labels, { limit: 25 }, q))
					: { [targetModel]: picker_read(targetExp, labels, { limit: 25 }, q) },
				kinds.catalog
			)
		).pipe(
			Effect.map((answer) =>
				(answer[targetModel]?.rows ?? []).map((r) => ({
					value: r.id,
					label: recordText(targetExp, r) || r.id
				}))
			)
		);
	});
	function formatChoice(field: string, value: string): string {
		return enum_text(value, { t: (k) => text.t(k), model, field });
	}
	function popoverChoices(
		edit: PopoverEdit
	): readonly { readonly value: string; readonly label: string }[] {
		const q = edit.query.trim().toLowerCase();
		if (edit.widget === 'relation') {
			return (relationHits.current ?? []).filter(
				(opt) =>
					q === '' || opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q)
			);
		}
		const k = kindOf(edit.field);
		if (k === undefined) return [];
		let rawValues: readonly string[] = [];
		if (k.kind === 'state') {
			const legal = new Set<string>();
			for (const cell of edit.targets) {
				const r = shownRows[cell.row];
				if (r === undefined || !isInlineEditable(r, edit.field)) continue;
				const cur = String(committedValue(r, edit.field) ?? k.initial);
				legal.add(cur);
				for (const next of allowedStateTargets(edit.field, k, cur)) legal.add(next);
			}
			rawValues = [...legal];
		} else if (k.kind === 'enum') {
			rawValues = k.values;
		}
		return rawValues
			.map((v) => ({ value: v, label: formatChoice(edit.field, v) }))
			.filter(
				(opt) =>
					q === '' || opt.value.toLowerCase().includes(q) || opt.label.toLowerCase().includes(q)
			);
	}
	function stageTypedEdits(
		edits: readonly { readonly row: number; readonly col: number; readonly value: KindValue }[],
		options?: { readonly label?: string }
	): { readonly applied: number; readonly skipped: number } {
		if (kind !== 'model' || model === '' || edits.length === 0) return { applied: 0, skipped: 0 };
		const verdicts: Verdict<KindValue>[] = [];
		for (const e of edits) {
			const row = shownRows[e.row];
			const col = ordered[e.col];
			if (row === undefined || col === undefined || !recordRow(row)) continue;
			const field = colOf(col).field;
			if (!isInlineEditable(row, field)) {
				verdicts.push({ kind: 'skip' });
				continue;
			}
			const k = kindOf(field);
			if (k?.kind === 'state') {
				const cur = String(committedValue(row, field) ?? k.initial);
				const targetState = typeof e.value === 'string' ? e.value : '';
				if (![cur, ...allowedStateTargets(field, k, cur)].includes(targetState)) {
					const moveErr = msg(text, 'table.cannotMove', { from: cur, to: targetState });
					verdicts.push({ kind: 'skip', reason: `${colLabel(col)}: ${moveErr}` });
					continue;
				}
			} else if (k !== undefined && relationOf(field) === undefined) {
				const issues = problems(k, e.value, '', uiText);
				if (issues.size > 0) {
					const reason = [...issues.values()][0] ?? msg(text, 'table.invalidValue');
					verdicts.push({ kind: 'skip', reason: `${colLabel(col)}: ${reason}` });
					continue;
				}
			}
			const key = cellErrorKey(row.id, field);
			verdicts.push(
				sameValue(e.value, committedValue(row, field))
					? { kind: 'same', key }
					: { kind: 'set', key, value: e.value }
			);
		}
		const step = stage(sheet, verdicts);
		sheet = step.state;
		const { applied, skipped } = step;
		if (applied === 0) {
			if (step.refusal !== null) toast.error(step.refusal);
			else if (skipped > 0) toast.error(msg(text, 'view.grantUnsupportedEdit'));
			return { applied: 0, skipped };
		}
		if (options?.label !== undefined) {
			const suffix = skipped > 0 ? msg(text, 'table.cellsSkipped', { skipped }) : '';
			const tail =
				save_mode === 'auto'
					? msg(text, 'table.autoSavingTail')
					: msg(text, 'table.saveHintTail', { keys: format_shortcut('mod+s') });
			toast.success(
				applied === 1
					? msg(text, 'table.cellsEditedOne', { action: options.label, suffix, tail })
					: msg(text, 'table.cellsEdited', { action: options.label, n: applied, suffix, tail })
			);
		}
		return { applied, skipped };
	}
	function commitPopoverEdit(nextValue: KindValue, nextLabel?: string) {
		const pe = popoverEdit;
		if (pe === null) return;
		if (pe.widget === 'relation' && typeof nextValue === 'string' && nextLabel !== undefined) {
			const targetModel = relationTargetOf(pe.field);
			if (targetModel !== null) {
				const nextLabels = new Map(stagedRefLabels);
				nextLabels.set(`${targetModel}:${nextValue}`, nextLabel);
				stagedRefLabels = nextLabels;
			}
		}
		const returnCell = { row: pe.row, col: pe.col };
		editSession = { kind: 'idle' };
		stageTypedEdits(
			pe.targets.map((cell) => ({ row: cell.row, col: cell.col, value: nextValue })),
			pe.targets.length > 1 ? { label: msg(text, 'table.actionStaged') } : {}
		);
		queueMicrotask(() => gridFocus.focus(returnCell));
	}
	function startInlineEdit(
		r: number,
		c: number,
		initialChar?: string,
		targets?: readonly GridCell[]
	) {
		if (!inlineEditEnabled) return;
		const row = shownRows[r];
		const col = ordered[c];
		if (row === undefined || col === undefined) return;
		const field = colOf(col).field;
		const reason = inlineEditReason(row, field);
		if (reason !== null) {
			if (reason !== 'unsupported') toast.error(reason);
			return;
		}
		const widget = editWidgetOf(field);
		if (widget === null) return;
		const effectiveTargets = targets ?? [{ row: r, col: c }];
		if (widget === 'bool') {
			const current = valueAt(presentRow(row), field) === true;
			stageTypedEdits(
				effectiveTargets.map((cell) => ({ row: cell.row, col: cell.col, value: !current })),
				effectiveTargets.length > 1 ? { label: msg(text, 'table.actionStaged') } : {}
			);
			return;
		}
		if (widget === 'state' || widget === 'enum' || widget === 'relation' || widget === 'editor') {
			inlineEdit.cancel();
			editSession = {
				kind: 'popover',
				row: r,
				col: c,
				field,
				widget,
				targets: effectiveTargets,
				value: valueAt(presentRow(row), field) ?? null,
				query: initialChar ?? '',
				highlight: 0
			};
			return;
		}
		editSession = { kind: 'text', targets: effectiveTargets };
		inlineEdit.begin(
			`${r}:${c}`,
			initialChar === undefined ? 'double-click' : 'imperative',
			initialChar
		);
	}
	function editActiveSelection(initialChar?: string) {
		const sel = singleColSelection;
		if (sel === null || activeCell === null) return;
		startInlineEdit(activeCell.row, activeCell.col, initialChar, sel.cells);
	}
	function startFillDrag(e: PointerEvent, cell: GridCell) {
		e.stopPropagation();
		e.preventDefault();
		dragMode = { kind: 'fill' };
		suppressNextCellClick = true;
		const anchor =
			cellRange.bounds !== null ? { row: cellRange.bounds.top, col: cellRange.bounds.left } : cell;
		cellRange.start(anchor);
		cellRange.extend(cell);
	}
	function finishPointerDrag() {
		if (dragMode.kind === 'fill') {
			dragMode = { kind: 'none' };
			fillCellSelection();
		} else if (dragMode.kind === 'pending_range') {
			dragMode = { kind: 'none' };
		} else if (dragMode.kind === 'range') {
			suppressNextCellClick = dragMode.moved;
			dragMode = { kind: 'none' };
			if (suppressNextCellClick) {
				queueMicrotask(() => {
					suppressNextCellClick = false;
				});
			}
		}
	}
	function cellSelectionPayload(): { readonly payload: string; readonly message: string } | null {
		const tsv = cellRange.to_text(cellTextAt);
		if (tsv === '') return null;
		const b = cellRange.bounds;
		const n = b === null ? 1 : (b.bottom - b.top + 1) * (b.right - b.left + 1);
		return {
			payload: tsv,
			message: n === 1 ? msg(text, 'table.copiedCell') : msg(text, 'table.copiedCells', { n })
		};
	}
	function copyCellSelection() {
		const res = cellSelectionPayload();
		if (res === null) return;
		writeClipboard(res.payload, res.message);
	}
	function handleTableCopy(event: ClipboardEvent) {
		if (inlineEdit.editing !== null || popoverEdit !== null || isEditableTarget(event.target))
			return;
		if (event.target instanceof Element && event.target.closest('[data-row-detail]') !== null)
			return;
		if (typeof getSelection === 'function' && (getSelection()?.toString() ?? '') !== '') return;
		const res =
			activeCell !== null
				? cellSelectionPayload()
				: selected.size > 0
					? selectedRowsPayload()
					: null;
		if (res === null) return;
		event.preventDefault();
		event.clipboardData?.setData('text/plain', res.payload);
		lastCopiedPayload = { text: res.payload, osWritten: event.clipboardData !== null };
		toast.success(res.message);
	}
	const fillPlan = $derived.by(() => {
		const b = cellRange.bounds;
		if (b === null || !hasAnyEditableColumn) return null;
		const count = (b.bottom - b.top + 1) * (b.right - b.left + 1);
		if (count <= 1) return null;
		const anchorCoord = { row: b.top, col: b.left };
		const anchorRow = shownRows[anchorCoord.row];
		const anchorCol = ordered[anchorCoord.col];
		if (anchorRow === undefined || anchorCol === undefined) return null;
		const anchorField = colOf(anchorCol).field;
		const anchorEditable = isInlineEditable(anchorRow, anchorField);
		let compatible = 0;
		let mismatched = 0;
		let locked = 0;
		const targets: GridCell[] = [];
		for (let r = b.top; r <= b.bottom; r++) {
			const row = shownRows[r];
			if (row === undefined) continue;
			for (let c = b.left; c <= b.right; c++) {
				if (r === anchorCoord.row && c === anchorCoord.col) continue;
				const col = ordered[c];
				if (col === undefined) continue;
				const f = colOf(col).field;
				if (!isInlineEditable(row, f)) {
					locked++;
				} else if (anchorEditable && canFillTarget(anchorRow, anchorField, row, f).ok) {
					compatible++;
					targets.push({ row: r, col: c });
				} else {
					mismatched++;
				}
			}
		}
		return {
			anchorCoord,
			anchorField,
			anchorRow,
			anchorEditable,
			compatible,
			mismatched,
			locked,
			skipped: mismatched + locked,
			targets
		};
	});
	function fillCellSelection() {
		const plan = fillPlan;
		if (plan === null || !plan.anchorEditable || plan.targets.length === 0) return;
		const anchorVal = valueAt(presentRow(plan.anchorRow), plan.anchorField) ?? null;
		stageTypedEdits(
			plan.targets.map((cell) => ({ row: cell.row, col: cell.col, value: anchorVal })),
			{ label: msg(text, 'table.actionFilled') }
		);
	}
	function applyPastedText(raw: string): boolean {
		const b = cellRange.bounds;
		if (b === null || kind !== 'model' || raw === '') return false;
		const origin = { row: b.top, col: b.left };
		const {
			entries,
			rows: maxRows,
			cols: maxCols
		} = pastePlan(
			text_to_cells(raw),
			origin,
			{ rows: b.bottom - b.top + 1, cols: b.right - b.left + 1 },
			{ rows: shownRows.length, cols: ordered.length }
		);
		if (entries.length === 0) return false;
		const result = stageCellEdits(entries, {
			tolerant: maxRows * maxCols > 1,
			label: msg(text, 'table.actionPasted')
		});
		if (result.applied > 0 && maxRows > 0 && maxCols > 0) {
			cellRange.start(origin);
			cellRange.extend({ row: origin.row + maxRows - 1, col: origin.col + maxCols - 1 });
		}
		return result.applied > 0;
	}
	function pasteIntoCells(event: ClipboardEvent) {
		if (inlineEdit.editing !== null || popoverEdit !== null || isEditableTarget(event.target))
			return;
		if (event.target instanceof Element && event.target.closest('[data-row-detail]') !== null)
			return;
		if (activeCell === null || kind !== 'model') return;
		const osRaw = event.clipboardData?.getData('text/plain') ?? '';
		const raw = pasteText(lastCopiedPayload, osRaw);
		if (raw === '') return;
		event.preventDefault();
		applyPastedText(raw);
	}
	const isMetricList = (
		value: MatrixAggregationMetric | readonly MatrixAggregationMetric[]
	): value is readonly MatrixAggregationMetric[] => Array.isArray(value);
	const aggregationKeys = <M extends object>(map: M): (keyof M & string)[] =>
		Object.keys(map).filter((k): k is keyof M & string => Object.hasOwn(map, k));
	function runColumnAggregation<F extends keyof ColumnsIn<S> & string>(
		aggregations: SelectionMatrixAggregation<RowIn<S>, ColumnsIn<S>>,
		field: F,
		selectedRows: readonly ReadRow[],
		context: MatrixAggregationContext
	): readonly MatrixAggregationMetric[] {
		const fn = aggregations[field];
		if (fn === undefined) return [];
		const cells: MatrixAggregationCell<RowIn<S>, ColumnsIn<S>[F] | undefined>[] = selectedRows.map(
			(row) => {
				const partial: Partial<ColumnsIn<S>> = row;
				return { row, value: partial[field] };
			}
		);
		const out = fn(cells, context);
		if (out === null || out === undefined) return [];
		return isMetricList(out) ? out : [out];
	}
	const cellRangeSummary = $derived.by(() => {
		const b = cellRange.bounds;
		if (b === null) return null;
		const count = (b.bottom - b.top + 1) * (b.right - b.left + 1);
		const metrics: MatrixAggregationMetric[] = [];
		const aggregations = selection_matrix_aggregation;
		if (aggregations !== undefined && count >= 1) {
			const locale = client?.locale ?? kinds.locale;
			const context: MatrixAggregationContext = locale === undefined ? {} : { locale };
			const keys = aggregationKeys(aggregations);
			const selectedRows: ReadRow[] = [];
			for (let r = b.top; r <= b.bottom; r++) {
				const row = shownRows[r];
				if (row !== undefined) selectedRows.push(row);
			}
			for (let c = b.left; c <= b.right; c++) {
				const col = ordered[c];
				if (col === undefined) continue;
				const colField = colOf(col).field;
				const key = keys.find((k) => k === colField);
				if (key === undefined) continue;
				for (const metric of runColumnAggregation(aggregations, key, selectedRows, context)) {
					metrics.push(metric);
				}
			}
		}
		return { count, metrics };
	});
	const clearCellSelection = () => {
		cellRange.clear();
		inlineEdit.commit('focus-out');
		editSession = { kind: 'idle' };
	};
	function leaveGrid(event: PointerEvent | FocusEvent) {
		if (!tableEl || activeCell === null) return;
		const target = event.target;
		if (target instanceof Element) {
			if (target.closest('td[data-column-cell]')?.closest('table') === tableEl) return;
			if (
				target.closest('[data-table-footer]')?.closest('[data-view=table]') ===
				tableEl.closest('[data-view=table]')
			)
				return;
			// Picker panels are portalled out of the table.
			const panel = target.closest('[data-slot=popover-content]');
			if (panel && !panel.contains(tableEl)) return;
		}
		clearCellSelection();
	}
	const isEditableTarget = (target: EventTarget | null) =>
		target instanceof Element &&
		target.closest('input, textarea, select, [contenteditable]') !== null;
	const sortableSet = $derived(
		new Set(
			sorts.filter((f) => {
				const column = colByField.get(f);
				return column === undefined || colOf(column).sortable !== false;
			})
		)
	);
	const sortDirOf = (f: string): 'asc' | 'desc' | null =>
		vs.order.find((k) => k.field === f && k.near === undefined)?.dir ?? null;
	function toggleSort(f: string) {
		if (!sortableSet.has(f)) return;
		const current = sortDirOf(f);
		if (current === null) vs.setOrder([{ field: f, dir: 'asc' }]);
		else if (current === 'asc') vs.setOrder([{ field: f, dir: 'desc' }]);
		else vs.setOrder([]);
	}
	function setColumnSort(f: string, dir: 'asc' | 'desc' | null) {
		if (!sortableSet.has(f)) return;
		vs.setOrder(dir === null ? [] : [{ field: f, dir }]);
	}
	/** Whether a column header offers an inline filter popover (`▼`). */
	function canFilterColumn(f: string): boolean {
		if (!canFilter || embedded) return false;
		const column = colByField.get(f);
		if (column !== undefined && colOf(column).filterable === false) return false;
		if (childOf(catalog, source, f) !== undefined) return true;
		const resolved = resolve(catalog, source, f);
		if (resolved === null) return false;
		if (resolved.leaf === 'field') {
			const k = resolved.kind;
			if (
				k.kind === 'vector' ||
				(k.kind === 'json' &&
					(k.shape === undefined ||
						k.shape.kind === 'json' ||
						(k.shape.kind === 'record' && k.shape.of.kind === 'json')))
			)
				return false;
		}
		return true;
	}
	/** Sets a native tooltip only when cell text actually overflows its box, avoiding stray popups on short cells. */
	function syncOverflowTitle(el: HTMLElement, textValue: string) {
		if (textValue !== '' && el.scrollWidth > el.clientWidth + 1) el.title = textValue;
		else el.removeAttribute('title');
	}
	/** Filters empty and false-boolean fields on opening phone cards so narrow rows stay crisp. */
	function mobileCardFields(
		row: ReadRow,
		list: readonly (
			ColumnDefinition<RowIn<S>, ColumnsIn<S>, keyof ColumnsIn<S> & string> | AutomaticColumn
		)[]
	) {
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
	const PIN_EDGE = 'shadow-[inset_-1px_0_0_0_var(--color-border)]';
	// the row actions stay at the right edge while wide rows scroll sideways (else a many-column table hides them past it)
	const ACTS_EDGE = 'sticky right-0 shadow-[inset_1px_0_0_0_var(--color-border)]';
	// and the checkbox column beside them, never over them
	const overlayEdge = $derived(`right:${hasActions ? cols.actions_width : 0}px`);

	const opens = $derived(kind === 'model' || on_open !== undefined);
	/** Single-click selects a cell directly on inline-editable or non-openable tables; browse-first openable tables drag-select matrices while single-click still opens the row. */
	const cellClickSelects = $derived(inlineEditEnabled || !opens);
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
		if (e.currentTarget instanceof Element) {
			if (own !== null && e.currentTarget.contains(own)) return;
			// Selecting text in this row keeps the click. A selection elsewhere must not swallow it.
			const selection = e.currentTarget.ownerDocument.getSelection();
			if (selection && !selection.isCollapsed) {
				for (let i = 0; i < selection.rangeCount; i++) {
					const range = selection.getRangeAt(i);
					if (range.intersectsNode(e.currentTarget) && range.toString()) return;
				}
			}
		}
		if (selectable && recordRow(row) && (selecting || e.metaKey || e.ctrlKey || e.shiftKey)) {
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
	const fullText = (row: ReadRow, f: string, displayed = presentRow(row)) => {
		const value = valueAt(displayed, f);
		if (identifierColumn(f, row))
			return recordText(exposed, displayed) || show(value, client?.locale);
		return refOf(displayed, f)?.text ?? (structured(value) ? '' : show(value, client?.locale));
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
	const presentRow = (row: ReadRow): Values => {
		const base = presented?.get(row) ?? row;
		if (!recordRow(row)) return base;
		const patch = stagedEdits.get(row.id);
		if (patch === undefined) return base;
		const existingRefs = value_object(base['$refs']) ? base['$refs'] : null;
		let nextRefs: Record<string, KindValue> | null = null;
		for (const [f, v] of Object.entries(patch)) {
			const targetModel = relationTargetOf(f);
			if (targetModel === null) continue;
			if (nextRefs === null) nextRefs = existingRefs !== null ? { ...existingRefs } : {};
			if (typeof v === 'string') {
				const cached = stagedRefLabels.get(`${targetModel}:${v}`);
				if (cached !== undefined) nextRefs[f] = { of: targetModel, text: cached };
			} else if (v === null) {
				delete nextRefs[f];
			}
		}
		return nextRefs === null ? { ...base, ...patch } : { ...base, ...patch, $refs: nextRefs };
	};
	/** The row as a cell shows it: its translated fields in the reader's language. Editing, copying and filling use the original. */
	const shownRow = (row: ReadRow): Values =>
		in_language(
			presentRow(row),
			client?.locale ?? kinds.locale,
			recordRow(row) ? stagedEdits.get(row.id) : undefined
		);
	/** What a cell in the reader's language says in its own; none when it shows the original. */
	const originalText = (row: ReadRow, f: string): string | undefined => {
		if (row['$i18n'] === undefined) return undefined;
		const original = fullText(row, f);
		return original === fullText(row, f, shownRow(row)) ? undefined : original;
	};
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

	// ── flat display list (ungrouped rows or collapsible group headers + rows) fed directly into `virtual_list` ──
	type DisplayItem =
		| {
				readonly kind: 'draft';
				readonly draft: LocalDraft;
				readonly row: Values;
		  }
		| {
				readonly kind: 'group';
				readonly key: string;
				readonly label: string;
				readonly count: number;
		  }
		| {
				readonly kind: 'row';
				readonly row: ReadRow;
				readonly index: number;
		  }
		| {
				readonly kind: 'detail';
				readonly row: ReadRow;
				readonly index: number;
		  };
	function groupDescriptor(
		row: ReadRow,
		groupField: string
	): { readonly key: string; readonly label: string } {
		const displayed = presentRow(row);
		const rawVal = valueAt(displayed, groupField);
		if (rawVal === null || rawVal === undefined || rawVal === '') {
			return { key: '\u0000__empty__', label: msg(text, 'summary.notSet') };
		}
		if (typeof rawVal === 'boolean') {
			return {
				key: rawVal ? 'true' : 'false',
				label: rawVal ? msg(text, 'view.yes') : msg(text, 'view.no')
			};
		}
		const ref = refOf(displayed, groupField);
		if (ref !== undefined) {
			const key =
				typeof rawVal === 'string' || typeof rawVal === 'number'
					? String(rawVal)
					: JSON.stringify(rawVal);
			return { key, label: ref.text || key };
		}
		const k = kindOf(groupField) ?? catalog[source]?.fields[groupField];
		const key =
			typeof rawVal === 'string' || typeof rawVal === 'number'
				? String(rawVal)
				: JSON.stringify(rawVal);
		const labelText =
			k?.kind === 'enum' || k?.kind === 'state'
				? enum_text(String(rawVal), {
						t: (id) => text.t(id),
						...(model === '' ? {} : { model }),
						field: groupField
					})
				: k !== undefined
					? format(k, rawVal, {
							locale: client?.locale ?? kinds.locale,
							currency: kinds.currency,
							zone: kinds.zone,
							...(model === '' ? {} : { model }),
							field: groupField
						})
					: show(rawVal, client?.locale);
		return { key, label: labelText || key };
	}
	const nestedCoordinator = create_nested_table_coordinator();
	provide_nested_table_coordinator(nestedCoordinator);
	onDestroy(() => nestedCoordinator.destroy());

	const toggledDetails = new SvelteSet<string>();
	const detailKeyOf = (row: ReadRow, index: number): string =>
		typeof row['id'] === 'string' ? row['id'] : String(index);
	const rowHasDetail = (row: ReadRow): boolean =>
		row_detail !== undefined && (has_row_detail === undefined || has_row_detail(row));
	const baseDetailOpen = (row: ReadRow): boolean =>
		detail_open !== undefined ? detail_open(row) : !default_detail_collapsed;
	const isDetailOpen = (row: ReadRow, index: number): boolean => {
		if (!rowHasDetail(row)) return false;
		if (!collapsible_detail) return true;
		const key = detailKeyOf(row, index);
		return toggledDetails.has(key) ? !baseDetailOpen(row) : baseDetailOpen(row);
	};
	function toggleDetail(key: string) {
		if (toggledDetails.has(key)) toggledDetails.delete(key);
		else toggledDetails.add(key);
	}
	const anyDetailEligible = $derived(
		row_detail !== undefined && shownRows.some((row) => rowHasDetail(row))
	);
	const anyDetailExpanded = $derived(
		row_detail !== undefined && shownRows.some((row, index) => isDetailOpen(row, index))
	);
	function toggleAllDetails() {
		const nextOpen = !anyDetailExpanded;
		for (let index = 0; index < shownRows.length; index++) {
			const row = shownRows[index];
			if (row === undefined || !rowHasDetail(row)) continue;
			const key = detailKeyOf(row, index);
			if (baseDetailOpen(row) === nextOpen) toggledDetails.delete(key);
			else toggledDetails.add(key);
		}
	}
	const shownRowSignature = $derived(
		shownRows.map((row, index) => detailKeyOf(row, index)).join('\0')
	);
	onChange_(
		() => shownRowSignature,
		() => {
			nestedCoordinator.reset_widths();
		},
		{ lazy: true }
	);
	// read where the browser has just laid the port out (its first box arrives before it paints), never on attach
	const syncDetailViewportWidth = (el: HTMLElement) => {
		const sync = () => {
			const w = el.clientWidth;
			if (w > 0) el.style.setProperty('--table-detail-width', `${w}px`);
			else el.style.removeProperty('--table-detail-width');
		};
		const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
		ro?.observe(el);
		return () => {
			ro?.disconnect();
			el.style.removeProperty('--table-detail-width');
		};
	};

	const displayItems = $derived.by((): readonly DisplayItem[] => {
		const draftItems: DisplayItem[] = matchingDrafts.map(({ draft, row }) => ({
			kind: 'draft',
			draft,
			row: draftPresented.get(draft.id) ?? row
		}));
		const groupField = activeGroupBy;
		if (groupField === null) {
			if (row_detail === undefined) {
				return [
					...draftItems,
					...shownRows.map((row, index): DisplayItem => ({ kind: 'row', row, index }))
				];
			}
			const flat: DisplayItem[] = [...draftItems];
			for (let index = 0; index < shownRows.length; index++) {
				const row = shownRows[index];
				if (row === undefined) continue;
				flat.push({ kind: 'row', row, index });
				if (isDetailOpen(row, index)) flat.push({ kind: 'detail', row, index });
			}
			return flat;
		}
		const buckets = new Map<
			string,
			{
				readonly key: string;
				readonly label: string;
				readonly rows: { readonly row: ReadRow; readonly index: number }[];
			}
		>();
		for (let idx = 0; idx < shownRows.length; idx++) {
			const row = shownRows[idx];
			if (row === undefined) continue;
			const desc = groupDescriptor(row, groupField);
			const existing = buckets.get(desc.key);
			if (existing === undefined) {
				buckets.set(desc.key, { key: desc.key, label: desc.label, rows: [{ row, index: idx }] });
			} else {
				existing.rows.push({ row, index: idx });
			}
		}
		const flat: DisplayItem[] = [...draftItems];
		for (const bucket of buckets.values()) {
			flat.push({ kind: 'group', key: bucket.key, label: bucket.label, count: bucket.rows.length });
			if (!collapsedGroups.has(bucket.key)) {
				for (const entry of bucket.rows) {
					flat.push({ kind: 'row', row: entry.row, index: entry.index });
					if (isDetailOpen(entry.row, entry.index)) {
						flat.push({ kind: 'detail', row: entry.row, index: entry.index });
					}
				}
			}
		}
		return flat;
	});
	// a card's height is not a row's: each layout keeps its own measurements
	const winKey = (i: number) => {
		const item = displayItems[i];
		const prefix = grid ? '' : 'card:';
		if (item === undefined) return `${prefix}${i}`;
		if (item.kind === 'draft') return `${prefix}draft:${item.draft.id}`;
		if (item.kind === 'group') return `${prefix}group:${item.key}`;
		const id = item.row['id'];
		const rowId = typeof id === 'string' ? id : String(item.index);
		if (item.kind === 'detail') return `${prefix}detail:${rowId}`;
		return `${prefix}${rowId}`;
	};
	type ColSlot =
		| { readonly kind: 'col'; readonly col: Column; readonly ci: number; readonly key: string }
		| {
				readonly kind: 'spacer';
				readonly side: 'left' | 'right';
				readonly width: number;
				readonly key: string;
		  };
	const unpinnedFields = $derived(ordered.slice(pinCount).map((c) => colOf(c).field));
	const orderedWidths = $derived(ordered.map((c) => cols.measured_width(colOf(c).field)));
	const hasDetail = untrack(() => row_detail !== undefined);
	const gridWin = virtual_grid({
		rows: {
			count: () => displayItems.length,
			key: winKey,
			estimate: () => (hasDetail ? 96 : grid ? 36 : 54),
			gap: 0,
			threshold: hasDetail ? 26 : 30,
			overscan: hasDetail ? 4 : 8,
			scroll_port: () => scrollPortEl
		},
		cols: {
			count: () => unpinnedFields.length,
			key: (i) => unpinnedFields[i] ?? String(i),
			item_size: (i) => cols.resolved_width(unpinnedFields[i] ?? '') ?? 120,
			gap: 0,
			origin_offset: () => cols.pinned_width,
			inset_start: () => cols.pinned_width,
			active: () => cols.locked && cols.dragging === null && !matrix,
			threshold: 8,
			overscan: 2,
			scroll_port: () => scrollPortEl
		}
	});
	const win = gridWin.rows;
	const colWin = gridWin.cols;
	const colWindow = $derived(
		computeColumnWindow({
			widths: orderedWidths,
			pinCount,
			active: colWin.on,
			start: colWin.start,
			end: colWin.end,
			hasFiller: cols.locked,
			hasOverlay,
			hasActions
		})
	);
	const span = $derived(colWindow.colSpan);
	const renderedColSlots = $derived.by((): readonly ColSlot[] => {
		const out: ColSlot[] = [];
		for (let ci = 0; ci < colWindow.pinnedCount; ci++) {
			const col = ordered[ci];
			if (col !== undefined) out.push({ kind: 'col', col, ci, key: colOf(col).field });
		}
		if (colWindow.hasLeftSpacer) {
			out.push({
				kind: 'spacer',
				side: 'left',
				width: colWindow.leftSpacerPx,
				key: '__col_spacer_left__'
			});
		}
		for (let ci = colWindow.unpinnedStart; ci < colWindow.unpinnedEnd; ci++) {
			const col = ordered[ci];
			if (col !== undefined) out.push({ kind: 'col', col, ci, key: colOf(col).field });
		}
		if (colWindow.hasRightSpacer) {
			out.push({
				kind: 'spacer',
				side: 'right',
				width: colWindow.rightSpacerPx,
				key: '__col_spacer_right__'
			});
		}
		return out;
	});

	// ── optional row drag-reordering (`reorder_by`) ──
	const reorderAction = async_action<
		{ readonly modelName: string; readonly batch: readonly StagedBatchItem[] },
		import('../client/contract.js').Outcome,
		Error
	>(({ modelName, batch }) => actOutcome(host().act({ [`${modelName}.update`]: batch })));
	onChange_(
		() => reorderAction.phase,
		(phase) => {
			if (phase.status === 'succeeded') {
				notify(text, phase.value);
				reorderAction.reset();
			} else if (phase.status === 'failed') {
				toast.error(text.t(phase.error.message));
				reorderAction.reset();
			}
		}
	);
	const reorderRowById = $derived(
		new Map<string, ReadRow>(shownRows.filter(recordRow).map((row) => [String(row.id), row]))
	);
	const reorderRowIds = $derived<readonly string[]>(
		shownRows.filter(recordRow).map((row) => String(row.id))
	);
	function isRowReorderDisabled(id: string): boolean {
		if (!canReorderRows || reorder_by === undefined) return true;
		if (reorderAction.phase.status === 'running') return true;
		const row = reorderRowById.get(id);
		if (row === undefined) return true;
		if (
			(exposed?.locks ?? []).some(
				(lock) => matchesLock(row, lock.where) && !(lock.except?.includes(reorder_by) ?? false)
			)
		)
			return true;
		if (frozen(row)) return true;
		return false;
	}
	function parseNumericValue(v: unknown): number | null {
		if (typeof v === 'number') return Number.isFinite(v) ? v : null;
		if (typeof v === 'string') {
			const trimmed = v.trim();
			if (trimmed === '' || !/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
			const n = Number(trimmed);
			return Number.isFinite(n) ? n : null;
		}
		if (value_object(v) && 'amount' in v) return parseNumericValue(v['amount']);
		return null;
	}
	function commitRowReorder(_from: number, _to: number, nextOrder: readonly string[]) {
		if (!canReorderRows || reorder_by === undefined || model === '') return;
		const rankField = reorder_by;
		const existingRanks = reorderRowIds.map((id) => {
			const row = reorderRowById.get(id);
			return row === undefined ? null : parseNumericValue(valueAt(row, rankField));
		});
		const allDistinct =
			existingRanks.length === nextOrder.length &&
			existingRanks.every((v): v is number => v !== null) &&
			new Set(existingRanks).size === existingRanks.length;
		const slots: readonly number[] = allDistinct
			? existingRanks.filter((v): v is number => v !== null)
			: nextOrder.map((_, idx) => idx + 1);
		const isDecimalRank = kindOf(rankField)?.kind === 'decimal';
		const batch: StagedBatchItem[] = [];
		for (let idx = 0; idx < nextOrder.length; idx++) {
			const id = nextOrder[idx];
			const slot = slots[idx];
			if (id === undefined || slot === undefined) continue;
			const row = reorderRowById.get(id);
			if (row === undefined) continue;
			const current = parseNumericValue(valueAt(row, rankField));
			if (current === slot) continue;
			if (isRowReorderDisabled(id)) {
				toast.error(msg(text, 'record.locked'));
				return;
			}
			batch.push({
				target: {
					id,
					...(typeof row['revision'] === 'number' ? { revision: row['revision'] } : {})
				},
				set: { [rankField]: isDecimalRank ? String(slot) : slot }
			});
		}
		if (batch.length === 0) return;
		reorderAction.run({ modelName: model, batch });
	}
	const rowReorder = create_reorder({
		orientation: 'vertical',
		items: () => reorderRowIds,
		disabled: (id) => !canReorderRows || isRowReorderDisabled(id),
		can_drop: (from, to) => !isRowReorderDisabled(from) && !isRowReorderDisabled(to),
		ignore:
			'input, textarea, select, [contenteditable], [data-fill-handle], [data-row-open], [data-row-select], [data-row-actions], a, button:not([data-row-reorder])',
		label: (id) => {
			const row = reorderRowById.get(id);
			return row === undefined ? id : recordText(exposed, row) || id;
		},
		on_reorder: commitRowReorder
	});

	// ── desktop file-drop onto writable `file` cells ──
	type FileDropTarget = { readonly rowId: string; readonly field: string };
	let dropTarget = $state.raw<FileDropTarget | null>(null);
	function isFileDropWritable(row: ReadRow, field: string): boolean {
		if (kind !== 'model' || model === '' || !recordRow(row) || kinds.upload === undefined)
			return false;
		const k = kindOf(field);
		if (k?.kind !== 'file') return false;
		if (exposed?.grants?.update === 'denied' || exposed?.grants?.update === 'unsupported')
			return false;
		if (!(exposed?.update?.columns.includes(field) ?? false)) return false;
		if (exposed?.readonly_fields?.[field] !== undefined) return false;
		if (
			(exposed?.locks ?? []).some(
				(lock) => matchesLock(row, lock.where) && !(lock.except?.includes(field) ?? false)
			)
		)
			return false;
		if (frozen(row)) return false;
		return true;
	}
	function handleFileDrop(e: DragEvent, row: ReadRow, field: string) {
		if (!isFileDropWritable(row, field) || !recordRow(row) || rowReorder.dragging !== null) return;
		e.preventDefault();
		e.stopPropagation();
		dropTarget = null;
		const file = e.dataTransfer?.files?.[0];
		const upload = kinds.upload;
		if (file === undefined || upload === undefined) return;
		const fileKind = kindOf(field);
		if (
			fileKind?.kind === 'file' &&
			Array.isArray(fileKind.accept) &&
			typeof fileKind.max === 'string'
		) {
			const problem = fileProblem(fileKind, file, uiText);
			if (problem !== null) {
				toast.error(problem);
				return;
			}
		}
		const modelName = model;
		const target = {
			id: row.id,
			...(typeof row['revision'] === 'number' ? { revision: row['revision'] } : {})
		};
		const existing =
			fileKind?.kind === 'file' && fileKind.many === true
				? filesOf(valueAt(presentRow(row), field) ?? null)
				: null;
		fork(
			upload(file, `${modelName}.${field}`).pipe(
				Effect.flatMap((uploaded) =>
					actOutcome(
						host().act({
							[`${modelName}.update`]: [
								{
									target,
									set: { [field]: existing !== null ? [...existing, uploaded] : uploaded }
								}
							]
						})
					)
				),
				Effect.tap((outcome) => Effect.sync(() => notify(text, outcome)))
			),
			(error) => toast.error(text.t(error.message))
		);
	}

	// ── Ask Norbius selection handoff (row selection) ──
	const selectedIds = $derived<readonly string[]>([...selected].map((id) => String(id)));

	// ── keyboard shortcut discovery (`?`) ──
	register_shortcut_scope(
		'table',
		() => msg(text, 'table.shortcuts'),
		() =>
			embedded
				? []
				: [
						...(selectable
							? [
									{ keys: 'mod+a', label: msg(text, 'table.keySelectAll') },
									{ keys: 'mod+c', label: msg(text, 'table.keyCopyRowsOrCells') }
								]
							: [{ keys: 'mod+c', label: msg(text, 'table.keyCopyCells') }]),
						...(hasAnyEditableColumn
							? [
									{ keys: 'Enter', label: msg(text, 'table.keyEditCell') },
									{ keys: 'mod+v', label: msg(text, 'table.keyPasteCells') },
									{ keys: 'mod+d', label: msg(text, 'table.keyFill') },
									{ keys: 'mod+s', label: msg(text, 'table.keySave') },
									{ keys: 'mod+z', label: msg(text, 'table.keyUndo') }
								]
							: []),
						...(canReorderRows
							? [
									{ keys: 'alt+ArrowUp', label: msg(text, 'table.keyMoveRowUp') },
									{ keys: 'alt+ArrowDown', label: msg(text, 'table.keyMoveRowDown') }
								]
							: []),
						{ keys: 'Escape', label: msg(text, 'table.clearSelection') }
					]
	);
</script>

{#snippet columnInfo(c: Column)}
	{#if colOf(c).description}
		<Tooltip text={colOf(c).description} side="bottom" content_class="max-w-80 whitespace-pre-line">
			{#snippet trigger({ props })}
				<button
					{...props}
					type="button"
					data-column-info={colOf(c).field}
					class="hit-expand [--hit-target:0px] text-muted-foreground grid size-6 shrink-0 place-items-center"
					aria-label={colLabel(c)}
				>
					<Glyph name="info" class="size-3.5" />
				</button>
			{/snippet}
		</Tooltip>
	{/if}
{/snippet}

{#snippet cell(row: ReadRow, col: DrawnColumn)}
	{@const former = formerAt(row, col.field)}
	{#if former === undefined}{@render written(row, col)}
	{:else}
		{#snippet was()}<Value
				{ctx}
				value={former.value}
				kind={kindOf(col.field)}
				row={former.row}
				ref={former.ref}
				name={col.field}
				dense
				link={false}
			/>{/snippet}
		{#snippet now()}{@render written(row, col)}{/snippet}
		<span
			class="block min-w-0"
			{@attach recordRow(row) && !isCellDirty(row, col.field)
				? asked?.draws(model, row.id, col.field)
				: undefined}
		>
			<Changed dense was={former.value === null ? undefined : was} {now} />
		</span>
	{/if}
{/snippet}

<!-- a row put in or taken out says so before its first value -->
{#snippet leading(row: ReadRow, col: DrawnColumn, change: RowChange | undefined)}
	{#if change === undefined}{@render cell(row, col)}
	{:else}<!-- the row's strike passes over the badge and marks the value alone -->
		<span class="inline-flex w-full min-w-0 items-center gap-1.5 align-middle no-underline!">
			{@render changeBadge(row, change)}
			<span
				class={[
					'min-w-0 flex-1',
					change === 'removed' && 'line-through!',
					col.cell === undefined && 'truncate'
				]}
			>
				{@render cell(row, col)}
			</span>
		</span>{/if}
{/snippet}
{#snippet changeBadge(row: ReadRow, change: RowChange)}
	<Badge
		variant={change === 'added' ? 'success' : 'destructive'}
		class="shrink-0"
		data-row-change-badge={change}
	>
		{approvalOf(row)?.pending_delete === true
			? msg(text, 'table.pendingDelete')
			: changeText(text, change)}
	</Badge>
{/snippet}

{#snippet written(row: ReadRow, col: DrawnColumn)}
	{@const original = col.cell ? undefined : originalText(row, col.field)}
	{#if original === undefined}{@render drawn(row, col)}
	{:else}<Translated {original}>{@render drawn(row, col)}</Translated>{/if}
{/snippet}

{#snippet drawn(row: ReadRow, col: DrawnColumn)}
	{@const displayed = shownRow(row)}
	{#if col.cell}<!-- a cell that draws nothing says so, as a value that is missing does --><span
			class="empty:before:text-muted-foreground contents empty:before:content-['—']"
			data-cell-drawn
		>
			{@render col.cell({
				row,
				value: columnValue(row, col.field),
				field: col.field
			})}
		</span>{:else if identifierColumn(col.field, row) && recordText(exposed, displayed)}<Overflow
			text={recordText(exposed, displayed)}
			expand="never"
		>
			<span data-record-label>{recordText(exposed, displayed)}</span>
		</Overflow>
	{:else if plainText(row, col.field)}<Overflow
			text={fullText(row, col.field, displayed)}
			expand="never"
		>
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
		class={[
			'text-muted-foreground group/foot @container/foot flex shrink-0 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t py-1 pr-2 text-xs',
			// a card list's footer starts with the page's box, under the cards' own
			(grid || !selectable) && 'pl-2'
		]}
		data-table-footer
		data-selecting={selecting || undefined}
	>
		{#if customFooter}{@render customFooter()}{:else}
			{#if selectable && !(kind === 'local' && on_change)}<SelectionBar
					{ctx}
					count={selected.size}
					all={pageAll(rows)}
					{matching}
					busy={matchingRequest !== null}
					range={range ?? ''}
					ask={model !== '' ? { model, ids: selectedIds } : undefined}
					on_page={grid ? undefined : (on) => togglePage(rows, on)}
					on_matching={selectMatching}
					on_clear={clearSelection}
				>
					{#snippet actions()}
						{#if kind === 'model'}
							<BulkActions
								{ctx}
								{model}
								{catalog}
								config={toolbar}
								selected={[...selected]}
								waiting={shownRows.filter(
									(row) => recordRow(row) && selected.has(row.id) && frozen(row)
								).length}
								on_settled={clearSelection}
							/>
						{/if}
						<Button
							variant="outline"
							class="h-7 gap-1 px-2 text-xs"
							aria-label={msg(text, 'table.copy')}
							data-bulk-copy
							onclick={copySelected}
						>
							<Glyph name="copy" class="size-3.5" />
							<span class="hidden @[27rem]/acts:inline">{msg(text, 'table.copy')}</span>
						</Button>
					{/snippet}
				</SelectionBar>{:else}<span class="px-1 whitespace-nowrap tabular-nums" data-range>
					{range}
				</span>{/if}
			{#if selected.size === 0 && cellRangeSummary !== null}
				{@const cellCount = cellRangeSummary.count}
				{@const metrics = cellRangeSummary.metrics}
				{@const editCol = activeCell !== null ? ordered[activeCell.col] : undefined}
				{@const editRow = activeCell !== null ? shownRows[activeCell.row] : undefined}
				{@const editBlock =
					editRow !== undefined && editCol !== undefined
						? inlineEditReason(editRow, colOf(editCol).field)
						: 'unsupported'}
				{@const hasEditControl =
					inlineEditEnabled &&
					singleColSelection !== null &&
					kind === 'model' &&
					editBlock !== 'unsupported'}
				{@const hasFillControl =
					fillPlan !== null &&
					(fillPlan.compatible > 0 || fillPlan.mismatched > 0 || fillPlan.locked > 0)}
				{#if metrics.length > 0 || hasEditControl || hasFillControl}
					<span class="bg-border h-3 w-px shrink-0" aria-hidden="true"></span>
					<span class="inline-flex flex-wrap items-center gap-1.5 text-xs" data-cell-range-bar>
						{#each metrics as metric, mi (`${metric.label}:${mi}`)}
							<span
								class="inline-flex items-baseline gap-1 font-mono tabular-nums"
								data-cell-aggregation={metric.label}
							>
								{#if mi > 0}<span class="text-muted-foreground font-sans" aria-hidden="true">
										·
									</span>{/if}
								<span class="text-muted-foreground font-sans text-micro">{metric.label}</span>
								<span class="text-foreground font-medium">{metric.value}</span>
							</span>
						{/each}
						{#if hasEditControl}
							{#if editBlock === null}
								{@const colField = editCol !== undefined ? colOf(editCol).field : ''}
								<Button
									variant="outline"
									class={[
										'h-6 gap-1 px-2 text-xs',
										isColumnConditional(colField) && 'border-dashed'
									]}
									data-cell-edit-btn
									onclick={() => editActiveSelection()}
								>
									<Glyph name="pencil" class="size-3" />
									{cellCount > 1
										? msg(text, 'table.editCells', { n: cellCount })
										: msg(text, 'view.editButton')}
								</Button>
							{:else}
								<span
									data-cell-readonly-badge
									class="border-border bg-muted/50 text-muted-foreground inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-micro"
								>
									<Glyph name="lock" class="size-2.5" />
									{editBlock}
								</span>
							{/if}
						{/if}
						{#if fillPlan !== null && fillPlan.compatible > 0}
							{@const sourcePreview = fullText(fillPlan.anchorRow, fillPlan.anchorField)}
							<Button
								variant="outline"
								class={[
									'h-6 px-2 text-xs',
									isColumnConditional(fillPlan.anchorField) && 'border-dashed'
								]}
								title={sourcePreview
									? msg(text, 'table.fillPreviewTitle', {
											n: fillPlan.compatible,
											value: sourcePreview
										})
									: undefined}
								data-cell-fill-btn
								onclick={fillCellSelection}
							>
								{msg(text, 'table.fillFromTopLeft', {
									n: fillPlan.compatible,
									keys: format_shortcut('mod+d')
								})}
							</Button>
						{/if}
						{#if fillPlan !== null && (fillPlan.mismatched > 0 || fillPlan.locked > 0)}
							<span
								class="text-muted-foreground inline-flex items-center gap-1.5 text-micro tabular-nums"
								data-cell-skipped-count
							>
								{#if fillPlan.mismatched > 0}
									<span class="inline-flex items-center gap-1">
										<span
											class="border-brand/70 inline-block size-2.5 rounded-[2px] border border-dotted"
											aria-hidden="true"
										></span>
										{msg(text, 'table.typeMismatchCount', { n: fillPlan.mismatched })}
									</span>
								{/if}
								{#if fillPlan.locked > 0}
									<span class="inline-flex items-center gap-1">
										<Glyph name="lock" class="size-2.5 opacity-70" />
										{msg(text, 'table.lockedCount', { n: fillPlan.locked })}
									</span>
								{/if}
							</span>
						{/if}
					</span>
				{/if}
			{/if}
			{#if stagedCount > 0 || errorCount > 0}
				<span class="bg-border h-3 w-px shrink-0" aria-hidden="true"></span>
				<span class="inline-flex flex-wrap items-center gap-1.5 text-xs" data-dirty-bar>
					{#if errorCount > 0}
						<span
							class="text-destructive inline-flex items-center gap-1 font-medium tabular-nums"
							data-cell-error-count
						>
							<span class="bg-destructive size-1.5 rounded-full" aria-hidden="true"></span>
							{errorCount === 1
								? msg(text, 'table.invalidCellOne')
								: msg(text, 'table.invalidCells', { n: errorCount })}
						</span>
					{/if}
					{#if stagedCount > 0}
						<span
							class="text-tone-warning-text inline-flex items-center gap-1 font-medium tabular-nums"
							data-dirty-count
						>
							<span class="bg-warning size-1.5 rounded-full" aria-hidden="true"></span>
							{#if save_mode === 'auto' && saveState === 'idle'}
								{stagedCount === 1
									? msg(text, 'table.changeAutoSavingOne')
									: msg(text, 'table.changesAutoSaving', { n: stagedCount })}
							{:else}
								{stagedCount === 1
									? msg(text, 'table.unsavedChangeOne')
									: msg(text, 'table.unsavedChanges', { n: stagedCount })}
							{/if}
						</span>
					{/if}
					{#if sheet.undo.length > 0}
						<Button
							variant="ghost"
							class="h-6 px-1.5 text-xs"
							data-dirty-undo
							onclick={undoStagedEdit}
						>
							{msg(text, 'table.undo')}
						</Button>
					{/if}
					<Button
						variant="ghost"
						class="h-6 px-1.5 text-xs"
						data-dirty-discard
						disabled={saveState === 'saving'}
						onclick={discardStagedEdits}
					>
						{msg(text, 'table.discard')}
					</Button>
					{#if stagedCount > 0}
						<Button
							variant="default"
							class={['h-6 gap-1 px-2.5 text-xs', stagedNeedsApproval && 'border border-dashed']}
							data-dirty-save
							disabled={saveState === 'saving' || errorCount > 0}
							onclick={saveStagedEdits}
						>
							{saveState === 'saving'
								? msg(text, 'table.saving')
								: stagedNeedsApproval
									? msg(text, 'table.submitForApproval')
									: msg(text, 'table.saveChanges')}
						</Button>
					{/if}
				</span>
			{/if}
			<div class="ml-auto flex items-center gap-2">
				{#if hiddenCols.length > 0}
					<Popover.Root>
						<Popover.Trigger>
							{#snippet child({ props })}
								<Button
									{...props}
									variant="ghost"
									class="text-muted-foreground hover:text-foreground h-6 gap-1 px-1.5 text-xs"
									data-hidden-columns-trigger
								>
									<Glyph name="eyeOff" class="size-3" />
									{msg(text, 'table.hiddenCount', { n: hiddenCols.length })}
								</Button>
							{/snippet}
						</Popover.Trigger>
						<Popover.Content
							side="top"
							align="end"
							class="w-48 p-1.5 text-xs"
							data-hidden-columns-panel
						>
							<p class="text-overline text-muted-foreground px-2 pt-1 pb-1">
								{msg(text, 'table.hiddenColumns')}
							</p>
							{#each hiddenCols as h (colOf(h).field)}
								{@const field = colOf(h).field}
								<button
									type="button"
									class="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left"
									data-unhide-column={field}
									onclick={() => cols.toggle_hidden(field)}
								>
									<Glyph name="eye" class="text-muted-foreground size-3.5 shrink-0" />
									<span class="truncate">{colLabel(h)}</span>
								</button>
							{/each}
							{#if hiddenCols.length > 1}
								<button
									type="button"
									class="hover:bg-accent text-muted-foreground hover:text-foreground mt-1 flex w-full items-center gap-2 border-t px-2 pt-2 pb-1 text-left"
									data-unhide-all
									onclick={() => {
										for (const h of hiddenCols) cols.toggle_hidden(colOf(h).field);
									}}
								>
									<Glyph name="eye" class="size-3.5 shrink-0" />
									<span>{msg(text, 'table.showAllColumns')}</span>
								</button>
							{/if}
						</Popover.Content>
					</Popover.Root>
				{/if}
				{#if paged && (!narrowViewport.current || back.length > 0 || next !== null || rows.length > SIZES[0])}<TablePager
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
			</div>
		{/if}
	</footer>
{/snippet}

<svelte:window
	onpointerup={finishPointerDrag}
	onpointercancel={finishPointerDrag}
	onpointerdown={leaveGrid}
	onfocusin={leaveGrid}
/>

<!-- the view fills a bounded parent (a flex column or a definite height) and scrolls inside its card; it never grows the
     parent past its own minimum. The card: the grid (wide) or the list (narrow), then the footer, pinned at the card's foot. -->
<section
	class={embedded
		? '@container min-w-0'
		: integrated
			? '@container flex h-full min-h-0 min-w-0 flex-1 flex-col'
			: '@container flex h-full min-h-72 min-w-0 flex-1 flex-col gap-2'}
	{@attach ctx.ui.landmarks?.anchor(landmark)}
	data-view="table"
	data-source={kind}
	data-chrome={integrated ? 'integrated' : undefined}
	data-embedded={embedded || undefined}
>
	{#if !embedded && !integrated}<ViewToolbar
			{ctx}
			{landmark}
			config={toolbar}
			model={model || undefined}
			view={canFilter ? vs : undefined}
			{catalog}
			{source}
			author={where}
			hidden_author={hidden_where}
			sortable={sorts}
			groupable={groupable.length > 0 ? groupable : undefined}
			groupBy={activeGroupBy}
			onGroupBy={setGroupBy}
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
			locked={modelReadonly || (inlineEditEnabled && !hasAnyEditableColumn)
				? msg(text, 'table.readonly')
				: allRowsLocked
					? msg(text, 'table.locked')
					: false}
		/>{/if}
	{#if !integrated && notice}<p
			role={notice.kind === 'error' ? 'alert' : 'status'}
			class={notice.kind === 'error' ? 'text-destructive text-sm' : 'text-muted-foreground text-sm'}
		>
			{notice.message}
		</p>{/if}
	{#if !embedded && !integrated && summary !== undefined}
		<div class="min-w-0 shrink-0" data-table-summary>{@render summary()}</div>
	{/if}

	<!-- The toolbar already owns creation, including its permission and landmark. -->
	{#snippet newRow()}
		{#if canNew && (embedded || toolbar === false)}
			<Button
				onclick={() =>
					typeof tb.new === 'function' ? tb.new() : open_record(model, 'new', contexts)}
			>
				<Glyph name="plus" />{msg(text, 'table.new')}
			</Button>
		{/if}
	{/snippet}

	{#snippet content(rows: readonly ReadRow[])}
		{#if rows.length === 0 && matchingDrafts.length === 0}
			{#if empty}
				<div
					class={integrated
						? 'flex min-h-0 min-w-0 flex-1 flex-col justify-center overflow-hidden'
						: emptyCard}
					data-table-card={integrated ? undefined : ''}
				>
					{@render empty()}
				</div>
			{:else}
				<!-- an empty view says what is missing and offers the way forward, inside the table's own card -->
				{@const what = model === '' ? msg(text, 'table.rows') : lowerLead(label(text, model))}
				<div
					class={integrated
						? 'flex min-h-0 min-w-0 flex-1 flex-col justify-center overflow-hidden'
						: emptyCard}
					data-table-card={integrated ? undefined : ''}
				>
					{#if filtered}
						<EmptyState
							variant="inset"
							icon="search"
							title={msg(text, 'table.noMatch', {
								what
							})}
							hint={msg(text, 'table.noMatchHint')}
						>
							<div class="flex flex-wrap justify-center gap-2">
								{@render newRow()}
								<Button
									variant="outline"
									onclick={() => {
										vs.clear();
										qText = '';
									}}
								>
									{msg(text, 'table.showAll')}
								</Button>
							</div>
						</EmptyState>
					{:else}
						<EmptyState
							variant="inset"
							title={msg(text, 'table.empty', { what })}
							hint={canNew ? msg(text, 'table.noneHint') : msg(text, 'table.emptyHint')}
						>
							{@render newRow()}
						</EmptyState>
					{/if}
				</div>
			{/if}
			{#if !embedded && customFooter}{@render footer(rows)}{/if}
		{:else}
			<div
				class={embedded
					? 'min-w-0'
					: integrated
						? 'flex min-h-0 min-w-0 flex-1 flex-col'
						: 'bg-card flex min-h-0 min-w-0 flex-1 flex-col rounded-md border'}
				data-table-card={integrated ? undefined : ''}
			>
				<!-- its own scroll port : the grey header sticks, pinned columns stay while the rest scrolls sideways.
					     Every column keeps its natural width (a long value stops at max-w-80): a table wider than the card scrolls, so
					     the nowrap row actions never squeeze a truncating column down to its first letters -->
				{#if grid}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						bind:this={scrollPortEl}
						{@attach cols.scroll_port}
						{@attach row_detail !== undefined ? syncDetailViewportWidth : undefined}
						class={embedded
							? 'min-w-0 overflow-x-auto [overflow-anchor:none]'
							: integrated
								? 'min-h-0 flex-1 overflow-auto [overflow-anchor:none]'
								: 'min-h-0 flex-1 overflow-auto rounded-t-md [overflow-anchor:none]'}
						aria-busy={refreshing || undefined}
						data-table-wide
						oncopy={handleTableCopy}
						onpaste={pasteIntoCells}
						onkeydown={(e) => {
							if (
								e.defaultPrevented ||
								e.isComposing ||
								inlineEdit.editing !== null ||
								popoverEdit !== null
							)
								return;
							if (e.target instanceof Element) {
								if (e.target.closest('[data-row-detail]') !== null) return;
								const cell = e.target.closest('td[data-column-cell]');
								if (cell && cell.closest('table') !== tableEl) return;
								if (matrix && cell instanceof HTMLTableCellElement && editor.key(e, cell)) return;
								if (
									e.target.closest('button, a, [role=combobox], [role=checkbox], [role=spinbutton]')
								)
									return;
							}
							if (e.key === 'Escape') {
								if (activeCell !== null) {
									e.preventDefault();
									if (multiple && cellRange.range) gridFocus.focus(cellRange.range.anchor);
									else clearCellSelection();
									return;
								}
								if (selected.size > 0) {
									e.preventDefault();
									clearSelection();
									return;
								}
							}
							if (isEditableTarget(e.target)) return;
							if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
								if (
									activeCell !== null &&
									selected.size === 0 &&
									shownRows.length > 0 &&
									ordered.length > 0
								) {
									e.preventDefault();
									cellRange.start({ row: 0, col: 0 });
									cellRange.extend({ row: shownRows.length - 1, col: ordered.length - 1 });
									return;
								}
								if (selectable) {
									e.preventDefault();
									if (pageAll(rows) && matching !== null && matching > selected.size) {
										selectMatching();
									} else {
										togglePage(rows, !pageAll(rows));
									}
									return;
								}
							}
							if (
								(e.metaKey || e.ctrlKey) &&
								e.key.toLowerCase() === 'c' &&
								!e.isTrusted &&
								(typeof getSelection !== 'function' || (getSelection()?.toString() ?? '') === '')
							) {
								if (activeCell !== null) {
									e.preventDefault();
									copyCellSelection();
									return;
								}
								if (selected.size > 0) {
									e.preventDefault();
									copySelected();
									return;
								}
							}
							if (
								(e.metaKey || e.ctrlKey) &&
								e.key.toLowerCase() === 'v' &&
								!e.isTrusted &&
								activeCell !== null &&
								lastCopiedPayload !== null
							) {
								e.preventDefault();
								applyPastedText(lastCopiedPayload.text);
								return;
							}
							if (
								(e.metaKey || e.ctrlKey) &&
								e.key.toLowerCase() === 's' &&
								stagedCount > 0 &&
								errorCount === 0
							) {
								e.preventDefault();
								saveStagedEdits();
								return;
							}
							if (
								(e.metaKey || e.ctrlKey) &&
								e.key.toLowerCase() === 'z' &&
								!e.shiftKey &&
								sheet.undo.length > 0
							) {
								e.preventDefault();
								undoStagedEdit();
								return;
							}
							if (
								(e.metaKey || e.ctrlKey) &&
								e.key.toLowerCase() === 'd' &&
								cellRange.bounds !== null
							) {
								e.preventDefault();
								fillCellSelection();
								return;
							}
							if (activeCell !== null) {
								const activeRow = shownRows[activeCell.row];
								const activeCol = ordered[activeCell.col];
								if (
									opens &&
									activeRow !== undefined &&
									(e.key === ' ' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter'))
								) {
									e.preventDefault();
									open(activeRow);
									return;
								}
								if (
									activeRow !== undefined &&
									activeCol !== undefined &&
									(e.key === 'F2' ||
										(e.key === 'Enter' && isInlineEditable(activeRow, colOf(activeCol).field)))
								) {
									e.preventDefault();
									editActiveSelection();
									return;
								}
								if (
									e.key.length === 1 &&
									!e.metaKey &&
									!e.ctrlKey &&
									!e.altKey &&
									activeRow !== undefined &&
									activeCol !== undefined &&
									isInlineEditable(activeRow, colOf(activeCol).field)
								) {
									const w = editWidgetOf(colOf(activeCol).field);
									if (w === 'text' || w === 'state' || w === 'enum' || w === 'relation') {
										e.preventDefault();
										editActiveSelection(e.key);
										return;
									}
								}
								if (
									[
										'ArrowUp',
										'ArrowDown',
										'ArrowLeft',
										'ArrowRight',
										'Home',
										'End',
										'PageUp',
										'PageDown',
										'Tab'
									].includes(e.key)
								) {
									if (e.key === 'Tab') {
										const next = adjacentCell(
											activeCell,
											shownRows.length,
											ordered.length,
											e.shiftKey
										);
										if (!next) return;
										e.preventDefault();
										gridFocus.focus(next);
									} else {
										gridFocus.grid_attrs().onkeydown(e);
									}
								}
							}
						}}
					>
						<table
							bind:this={tableEl}
							data-matrix={matrix || undefined}
							data-inline-grid={inlineEditEnabled || undefined}
							{@attach cols.table_node}
							{@attach colWin.on ? colWin.anchor : undefined}
							class={[
								'group/table min-w-full border-separate border-spacing-0 text-xs [overflow-wrap:normal] [&>tbody>tr>td]:border-b [&>tbody>tr:not([data-row-detail])>td]:border-border/70 [&>tbody>tr[data-row-detail]>td]:border-border [&>tbody>tr:last-child>td]:border-b-0 [&>tbody>tr>td]:px-3 [&>tbody>tr>td]:py-0 [&>tbody>tr>td]:whitespace-nowrap [&>thead>tr>th]:border-b [&>thead>tr>th]:px-3 [&>thead>tr>th]:text-left [&>thead>tr>th]:text-muted-foreground [&>thead>tr>th]:font-medium',
								integrated
									? '[&>tbody>tr>td]:h-8 [&>thead>tr>th]:h-7 [&>thead>tr>th]:text-micro'
									: '[&>tbody>tr>td]:h-9 [&>thead>tr>th]:h-8 [&>thead>tr>th]:text-xs',
								cols.locked ? 'table-fixed' : 'w-max'
							]}
							style={cols.locked ? `width:${cols.total_width}px` : undefined}
							data-selecting={selecting ? 'true' : undefined}
						>
							{#if cols.locked}
								<colgroup>
									{#each renderedColSlots as slot (slot.key)}
										{#if slot.kind === 'spacer'}
											<col data-col-spacer={slot.side} style={`width:${slot.width}px`} />
										{:else}
											<col style={`width:${cols.resolved_width(colOf(slot.col).field)}px`} />
										{/if}
									{/each}
									<col data-table-filler />
									{#if hasOverlay}<col style={selectable ? 'width:36px' : 'width:0px'} />{/if}
									{#if hasActions}<col style={`width:${cols.actions_width}px`} />{/if}
								</colgroup>
							{/if}
							<thead class="group/thead bg-surface-table-header sticky top-0 z-20">
								<tr>
									{#each renderedColSlots as slot (slot.key)}
										{#if slot.kind === 'spacer'}
											<th
												aria-hidden="true"
												data-col-spacer={slot.side}
												class="bg-surface-table-header border-r-0! p-0!"
												style={`width:${slot.width}px`}
											></th>
										{:else}
											{@const c = slot.col}
											{@const ci = slot.ci}
											{@const f = colOf(c).field}
											{@const isPinned = ci < pinCount}
											{@const isSlot = activeSlotField === f}
											{@const colW = cols.locked ? cols.resolved_width(f) : cols.width_of(f)}
											{@const sortDir = sortDirOf(f)}
											{@const canSortCol = sortableSet.has(f)}
											{@const hAttrs = cols.header_attrs(f)}
											{@const isNumeric = numeric(f)}
											{@const hasInfo = Boolean(colOf(c).description)}
											<!-- drag a header horizontally to reorder the whole column live; click a sortable header to sort -->
											{@const isColReadonly =
												hasAnyEditableColumn && !allRowsLocked && !isColumnInlineEditable(c)}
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
													isColReadonly &&
														'bg-[color-mix(in_oklab,var(--color-background)_65%,var(--color-surface-table-header))]! border-l border-border/50 text-muted-foreground/80',
													isPinned ? 'sticky z-10' : 'relative',
													!touch.current && 'cursor-grab active:cursor-grabbing',
													canSortCol && 'hover:text-foreground',
													sortDir !== null && 'text-foreground!',
													isPinned && ci === pinCount - 1 && !isSlot && PIN_EDGE,
													isSlot &&
														'bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]! after:pointer-events-none after:absolute after:inset-0 after:border-t-[1.5px] after:border-x-[1.5px] after:border-dashed after:border-t-[color-mix(in_oklab,var(--color-brand)_68%,var(--color-border))] after:border-x-[color-mix(in_oklab,var(--color-brand)_60%,var(--color-border))] [&>*]:invisible',
													isNumeric && 'text-right'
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
													class={[
														'flex min-w-0 items-center gap-1',
														isNumeric && 'justify-end',
														hasInfo && (isNumeric ? 'pl-6' : 'pr-6')
													]}
												>
													{#if ci === 0 && collapsible_detail && row_detail !== undefined}
														{#if anyDetailEligible}
															<button
																type="button"
																data-row-detail-toggle="all"
																aria-expanded={anyDetailExpanded}
																aria-label={msg(
																	text,
																	anyDetailExpanded
																		? 'table.collapseAllRows'
																		: 'table.expandAllRows'
																)}
																title={msg(
																	text,
																	anyDetailExpanded
																		? 'table.collapseAllRows'
																		: 'table.expandAllRows'
																)}
																class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring -ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm outline-none transition-colors [--hit-target:0px] after:absolute after:inset-y-0 after:left-0 after:w-9 after:content-[''] focus-visible:ring-2"
																onclick={(e) => {
																	e.stopPropagation();
																	toggleAllDetails();
																}}
															>
																<Glyph
																	name="right"
																	class={[
																		'size-3.5 transition-transform duration-150 motion-reduce:transition-none',
																		anyDetailExpanded && 'rotate-90'
																	]
																		.filter(Boolean)
																		.join(' ')}
																/>
															</button>
														{:else}
															<span class="-ml-1 inline-block size-5 shrink-0" aria-hidden="true"
															></span>
														{/if}
													{/if}
													{#if isNumeric}
														{#if isPinned}<Glyph
																name="pin"
																class="text-brand size-3 shrink-0 opacity-75"
															/>{/if}
														{@render columnInfo(c)}
														{#if sortDir !== null}<Glyph
																name={sortDir === 'asc' ? 'up' : 'down'}
																class="text-brand size-3 shrink-0"
															/>{/if}
														{#if canFilterColumn(f)}
															<ColumnFilter
																{ctx}
																view={vs}
																{catalog}
																model={source}
																field={f}
																label={colLabel(c)}
																align="end"
																sortable={canSortCol}
																sort_dir={sortDir}
																on_sort={(dir) => setColumnSort(f, dir)}
															/>
														{/if}
													{/if}
													<span
														data-column-label
														class={[
															'truncate whitespace-nowrap',
															!cols.locked && colW === undefined && 'max-w-80'
														]}
													>
														{colLabel(c)}
													</span>
													{#if hasAnyEditableColumn && !allRowsLocked && !isColumnInlineEditable(c)}
														<span
															data-column-readonly
															title={columnReadonlyReason(f) ?? msg(text, 'table.readonly')}
															class="text-muted-foreground/50 inline-flex shrink-0 items-center"
														>
															<Glyph name="lock" class="size-2.5" />
														</span>
													{:else if hasAnyEditableColumn && !allRowsLocked && exposed?.grants?.update !== 'conditional' && isColumnConditional(f)}
														<span
															data-column-conditional
															title={msg(text, 'table.conditionalHeader')}
															class="border-brand/70 inline-block size-2 shrink-0 rounded-full border border-dashed"
														></span>
													{/if}
													{#if !isNumeric}
														{#if canFilterColumn(f)}
															<ColumnFilter
																{ctx}
																view={vs}
																{catalog}
																model={source}
																field={f}
																label={colLabel(c)}
																align="start"
																sortable={canSortCol}
																sort_dir={sortDir}
																on_sort={(dir) => setColumnSort(f, dir)}
															/>
														{/if}
														{#if sortDir !== null}<Glyph
																name={sortDir === 'asc' ? 'up' : 'down'}
																class="text-brand size-3 shrink-0"
															/>{/if}
														{@render columnInfo(c)}
														{#if isPinned}<Glyph
																name="pin"
																class="text-brand size-3 shrink-0 opacity-75"
															/>{/if}
													{/if}
												</span>
												<ColumnMenu
													{ctx}
													field={f}
													label={colLabel(c)}
													side={isNumeric ? 'start' : 'end'}
													pinned={isPinned}
													first={isPinned ? ci === 0 : ci === pinCount}
													last={isPinned ? ci === pinCount - 1 : ci === ordered.length - 1}
													only={ordered.length === 1}
													resized={cols.is_resized(f)}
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
										{/if}
									{/each}
									{#if cols.locked}<th
											aria-hidden="true"
											data-table-filler
											class="bg-surface-table-header border-r-0! p-0!"
										></th>{/if}
									{#if hasOverlay}
										<th
											class={[
												'bg-surface-table-header sticky z-20 p-0!',
												selectable ? 'w-9' : 'w-0'
											]}
											style={overlayEdge}
										>
											{#if selectable && rows.some(recordRow)}
												<div
													class={[
														'flex h-full w-9 items-center justify-center transition-opacity motion-reduce:transition-none',
														selecting
															? 'opacity-100'
															: 'opacity-45 hover:opacity-100 focus-within:opacity-100'
													]}
												>
													<input
														type="checkbox"
														class="accent-brand border-border-control bg-card m-0 size-3.5 cursor-pointer rounded-[3.5px]"
														aria-label={msg(text, 'table.selectAll')}
														data-table-select-all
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
							<tbody
								class={[
									inlineEdit.editing === null && 'select-none',
									refreshing && 'opacity-60 transition-opacity'
								]}
							>
								{#if win.on}<tr aria-hidden="true" {@attach win.anchor}>
										<td
											colspan={span}
											class="border-0! p-0! text-[0px] leading-none"
											style:height="{win.before}px"
										></td>
									</tr>{/if}
								{#each win.slice(displayItems) as item, j (item.kind === 'draft' ? `draft:${item.draft.id}` : item.kind === 'group' ? `group:${item.key}` : item.kind === 'detail' ? `detail:${item.row['id'] ?? item.index}` : (item.row['id'] ?? item.index))}
									{@const displayIndex = win.start + j}
									{#if item.kind === 'draft'}
										{@const draftRow = item.row}
										{@const draft = item.draft}
										<tr
											class="group/row cursor-pointer [--row-bg:color-mix(in_oklab,var(--color-info)_6%,var(--color-card))] hover:[--row-bg:color-mix(in_oklab,var(--color-info)_11%,var(--color-card))] [&>td]:bg-[var(--row-bg)] [&>td]:transition-colors focus-visible:[&>td]:bg-accent outline-none"
											data-local-draft={draft.id}
											tabindex={0}
											{@attach win.measure(winKey(displayIndex))}
											onclick={(e) => {
												const own =
													e.target instanceof Element
														? e.target.closest(
																'a, button, input, select, textarea, label, [role=dialog]'
															)
														: null;
												if (own !== null && e.currentTarget.contains(own)) return;
												openDraft(draft);
											}}
											onkeydown={(e) => {
												if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
													e.preventDefault();
													openDraft(draft);
												}
											}}
										>
											{#each renderedColSlots as slot (slot.key)}
												{#if slot.kind === 'spacer'}
													<td
														aria-hidden="true"
														data-col-spacer={slot.side}
														class="border-r-0! p-0!"
														style={`width:${slot.width}px`}
													></td>
												{:else}
													{@const c = slot.col}
													{@const ci = slot.ci}
													{@const col = colOf(c)}
													{@const w = cols.locked
														? cols.resolved_width(col.field)
														: cols.width_of(col.field)}
													{@const isPinned = ci < pinCount}
													{@const val = valueAt(draftRow, col.field)}
													{@const draftKind = kindOf(col.field)}
													{@const draftRef = refOf(draftRow, col.field)}
													<td
														data-column-cell={col.field}
														class={[
															isPinned ? 'sticky z-[1]' : 'relative',
															numeric(col.field) && 'text-right font-mono tabular-nums',
															ci === 0 && 'text-[13px] font-medium'
														]}
														style={[sized(w), isPinned ? `left:${cols.left_of(ci)}px` : '']
															.filter(Boolean)
															.join(';') || undefined}
													>
														<div
															class={['truncate', !cols.locked && w === undefined && 'max-w-80']}
														>
															{#if val !== undefined && val !== null && val !== ''}
																<Value
																	{ctx}
																	value={val}
																	kind={draftKind}
																	row={draftRow}
																	ref={draftRef}
																	name={col.field}
																	dense
																	link={false}
																/>
															{/if}
														</div>
													</td>
												{/if}
											{/each}
											{#if cols.locked}<td
													aria-hidden="true"
													data-table-filler
													class="border-r-0! p-0!"
												></td>{/if}
											{#if hasOverlay}
												<td
													class={['sticky z-[2] p-0!', selectable ? 'w-9' : 'w-0']}
													style={overlayEdge}
												>
													{#if !hasActions}
														<ApprovalAccent
															{ctx}
															row={draftRow}
															on_open={() => openDraft(draft)}
															on_discard={() => discardCreateDraft(draft)}
														/>
													{/if}
												</td>
											{/if}
											{#if hasActions}
												<td
													class={['z-[3] has-[[aria-expanded=true]]:z-[20]', ACTS_EDGE]}
													data-row-actions
												>
													<ApprovalAccent
														{ctx}
														row={draftRow}
														on_open={() => openDraft(draft)}
														on_discard={() => discardCreateDraft(draft)}
													/>
												</td>
											{/if}
										</tr>
									{:else if item.kind === 'group'}
										{@const collapsed = collapsedGroups.has(item.key)}
										<tr
											data-group-header={item.key}
											data-group-collapsed={collapsed || undefined}
											{@attach win.measure(winKey(displayIndex))}
										>
											<td
												colspan={span}
												class="bg-muted/40 hover:bg-muted/65 h-8! p-0! transition-colors"
											>
												<button
													type="button"
													aria-expanded={!collapsed}
													class="text-foreground flex h-8 w-full cursor-pointer items-center gap-2 px-3 text-left text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
													onclick={() => toggleGroup(item.key)}
												>
													<Glyph
														name="right"
														class={[
															'text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none',
															!collapsed && 'rotate-90'
														]
															.filter(Boolean)
															.join(' ')}
													/>
													<span class="truncate">{item.label}</span>
													<span
														class="bg-muted text-muted-foreground rounded-full px-1.5 py-0.5 text-micro font-normal tabular-nums"
														data-group-count
													>
														{item.count}
													</span>
												</button>
											</td>
										</tr>
									{:else if item.kind === 'detail' && row_detail}
										{@const parentSelected = recordRow(item.row) && selected.has(item.row.id)}
										<tr
											class={parentSelected
												? 'bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] [&>td]:border-b-[color-mix(in_oklab,var(--color-brand)_22%,var(--color-border))]'
												: 'bg-[color-mix(in_oklab,var(--color-background)_62%,var(--color-card))]'}
											data-row-detail={item.row['id'] ?? item.index}
											data-parent-selected={parentSelected || undefined}
											{@attach win.measure(winKey(displayIndex))}
										>
											<td colspan={span} class="h-auto! p-0! align-top whitespace-normal!">
												<div
													data-row-detail-pin
													class={[
														'sticky left-0 w-0 min-w-[min(100%,var(--table-detail-width,100%))] max-w-[var(--table-detail-width,100%)] overflow-x-clip',
														parentSelected && 'shadow-[inset_2.5px_0_0_0_var(--color-brand)]'
													]}
												>
													{@render row_detail(item.row)}
												</div>
											</td>
										</tr>
									{:else}
										{@const row = item.row}
										{@const i = item.index}
										{@const key = rowKey(i)}
										{@const reorderAttrs =
											canReorderRows && recordRow(row) ? rowReorder.item_attrs(row.id) : null}
										<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
										{@const held = approvalOf(row)}
										{@const editDraft = editDraftOf(row)}
										{@const editDraftFull = editDraftFullOf(row)}
										{@const editDraftRow = recordRow(row)
											? (editDraftPresented.get(String(row.id)) ?? null)
											: null}
										{@const change = changeOf(row)}
										{@const isSelected = recordRow(row) && selected.has(row.id)}
										{@const hasOpenDetail = isDetailOpen(row, i)}
										{@const isRowLocked =
											hasAnyEditableColumn &&
											!allRowsLocked &&
											(exposed?.locks ?? []).some((lock) => matchesLock(row, lock.where))}
										<tr
											class={[
												'group/row [&>td]:bg-[var(--row-bg)] [&>td]:transition-colors',
												hasOpenDetail &&
													(isSelected
														? '[&>td]:border-b-[color-mix(in_oklab,var(--color-brand)_18%,var(--color-border))]!'
														: '[&>td]:border-border/35!'),
												isSelected
													? '[--row-bg:color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] hover:[--row-bg:color-mix(in_oklab,var(--color-brand)_14%,var(--color-card))]'
													: isRowLocked
														? '[--row-bg:color-mix(in_oklab,var(--color-background)_52%,var(--color-card))] hover:[--row-bg:color-mix(in_oklab,var(--color-background)_42%,var(--color-card))]'
														: '[--row-bg:var(--color-card)] hover:[--row-bg:color-mix(in_oklab,var(--color-muted)_45%,var(--color-card))]',
												(opens || selectable) && 'focus-visible:[&>td]:bg-accent outline-none',
												(selecting || (opens && !inlineEditEnabled)) && 'cursor-pointer',
												row_class?.(row),
												reorderAttrs?.['data-dragging'] !== undefined && 'opacity-50',
												reorderAttrs?.['data-drop-edge'] === 'start' &&
													'[&>td]:shadow-[inset_0_2px_0_0_var(--color-brand)]',
												reorderAttrs?.['data-drop-edge'] === 'end' &&
													'[&>td]:shadow-[inset_0_-2px_0_0_var(--color-brand)]',
												change !== undefined && CHANGE_ROW[change]
											]}
											data-row-change={change}
											draggable={reorderAttrs?.draggable}
											data-dragging={reorderAttrs?.['data-dragging']}
											data-drop-target={reorderAttrs?.['data-drop-target']}
											data-drop-edge={reorderAttrs?.['data-drop-edge']}
											data-selected={isSelected || undefined}
											data-approval={held?.status}
											data-edit-draft={editDraft !== null || undefined}
											data-pending-delete={held?.pending_delete}
											{@attach marks(row, change)}
											title={held === null ? undefined : approvalText(text, held)}
											{@attach win.measure(winKey(displayIndex))}
											{@attach row_trailing ? swipe.row(key) : undefined}
											{@attach canReorderRows && recordRow(row)
												? rowReorder.item(row.id)
												: undefined}
											tabindex={opens || selectable || canReorderRows ? 0 : undefined}
											onpointerdown={reorderAttrs?.onpointerdown}
											ondragstart={reorderAttrs?.ondragstart}
											ondragover={reorderAttrs?.ondragover}
											ondragleave={reorderAttrs?.ondragleave}
											ondrop={reorderAttrs?.ondrop}
											ondragend={reorderAttrs?.ondragend}
											onclick={(e) => {
												if (canReorderRows && rowReorder.just_dragged()) return;
												if (suppressNextCellClick) {
													suppressNextCellClick = false;
													return;
												}
												if (
													!inlineEditEnabled ||
													(selectable && recordRow(row) && (selecting || e.metaKey || e.ctrlKey))
												) {
													rowPress(e, row);
												}
											}}
											onkeydown={(e) => {
												if (reorderAttrs !== null) {
													reorderAttrs.onkeydown(e);
													if (e.defaultPrevented) return;
												}
												if (row_trailing) swipe.row_attrs(key).onkeydown(e);
												if (e.target === e.currentTarget) {
													if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
														const rowEls = [
															...(tableEl?.querySelectorAll<HTMLTableRowElement>(
																':scope > tbody > tr[tabindex="0"]'
															) ?? [])
														];
														const pos = rowEls.indexOf(e.currentTarget);
														const nextRow = rowEls[pos + (e.key === 'ArrowDown' ? 1 : -1)];
														if (nextRow !== undefined) {
															e.preventDefault();
															nextRow.focus();
														}
													} else if (opens && e.key === 'Enter') {
														e.preventDefault();
														open(row);
													} else if (
														selectable &&
														recordRow(row) &&
														(e.key === ' ' || e.key === 'x' || e.key === 'X')
													) {
														e.preventDefault();
														toggleRowCheck(row.id, !selected.has(row.id), e.shiftKey);
													}
												}
											}}
										>
											{#each renderedColSlots as slot (slot.key)}
												{#if slot.kind === 'spacer'}
													<td
														aria-hidden="true"
														data-col-spacer={slot.side}
														class="border-r-0! p-0!"
														style={`width:${slot.width}px`}
													></td>
												{:else}
													{@const c = slot.col}
													{@const ci = slot.ci}
													{@const col = colOf(c)}
													{@const w = cols.locked
														? cols.resolved_width(col.field)
														: cols.width_of(col.field)}
													{@const isPinned = ci < pinCount}
													{@const isSlot = activeSlotField === col.field}
													{@const gridCoord = { row: i, col: ci }}
													{@const isCellFocused = activeCell?.row === i && activeCell?.col === ci}
													{@const rangeBounds = cellRange.bounds}
													{@const isCellInRange = cellRange.contains(gridCoord)}
													{@const isCellEditing = inlineEdit.is_editing(`${i}:${ci}`)}
													{@const isPopoverOpen = popoverEdit?.row === i && popoverEdit?.col === ci}
													{@const isDirty = isCellDirty(row, col.field)}
													{@const cellErr = cellErrorOf(row, col.field)}
													{@const draftDiff =
														!isSlot &&
														!isCellEditing &&
														!isPopoverOpen &&
														!isDirty &&
														cellErr === null &&
														editDraftFull !== null
															? diffEditDraftCell(editDraftFull, col.field, valueAt(row, col.field))
															: ({ kind: 'unchanged' } as const)}
													{@const draftDiffTone =
														draftDiff.kind === 'added' || draftDiff.kind === 'changed'
															? ('added' as const)
															: draftDiff.kind === 'removed'
																? ('removed' as const)
																: null}
													{@const cellEditReason = hasAnyEditableColumn
														? inlineEditReason(row, col.field)
														: null}
													{@const isColReadonly =
														hasAnyEditableColumn && !allRowsLocked && !isColumnInlineEditable(c)}
													{@const isCellReadonly = hasAnyEditableColumn && cellEditReason !== null}
													{@const isRowLockedOnly =
														isCellReadonly && !isColReadonly && !allRowsLocked}
													{@const isCellConditional =
														hasAnyEditableColumn &&
														!isCellReadonly &&
														isColumnConditional(col.field)}
													{@const isRangeMulti = isCellInRange && fillPlan !== null}
													{@const isRangeAnchor =
														isRangeMulti &&
														fillPlan !== null &&
														i === fillPlan.anchorCoord.row &&
														ci === fillPlan.anchorCoord.col}
													{@const rangeCompat =
														isRangeMulti && !isRangeAnchor && fillPlan !== null
															? fillPlan.anchorEditable
																? canFillTarget(
																		fillPlan.anchorRow,
																		fillPlan.anchorField,
																		row,
																		col.field
																	)
																: { ok: false as const, reason: msg(text, 'table.anchorReadonly') }
															: { ok: true as const }}
													{@const isRangeLocked = isRangeMulti && isCellReadonly}
													{@const isRangeMismatch =
														isRangeMulti && !isRangeAnchor && !isCellReadonly && !rangeCompat.ok}
													{@const isRangeSkipped = isRangeLocked || isRangeMismatch}
													{@const isFillCorner =
														!isSlot &&
														kind === 'model' &&
														hasAnyEditableColumn &&
														(rangeBounds !== null
															? i === rangeBounds.bottom &&
																ci === rangeBounds.right &&
																(fillPlan !== null
																	? fillPlan.anchorEditable
																	: isInlineEditable(row, col.field))
															: isCellFocused && isInlineEditable(row, col.field))}
													{@const cellShadows = isSlot
														? ''
														: [
																ci === 0 && isSelected
																	? 'inset 2.5px 0 0 0 var(--color-brand)'
																	: '',
																isPinned && ci === pinCount - 1
																	? 'inset -1px 0 0 0 var(--color-border)'
																	: '',
																isCellInRange &&
																multiple &&
																rangeBounds !== null &&
																i === rangeBounds.top
																	? 'inset 0 2px 0 0 var(--color-brand)'
																	: '',
																isCellInRange &&
																multiple &&
																rangeBounds !== null &&
																i === rangeBounds.bottom
																	? 'inset 0 -2px 0 0 var(--color-brand)'
																	: '',
																isCellInRange &&
																multiple &&
																rangeBounds !== null &&
																ci === rangeBounds.left
																	? 'inset 2px 0 0 0 var(--color-brand)'
																	: '',
																isCellInRange &&
																multiple &&
																rangeBounds !== null &&
																ci === rangeBounds.right
																	? 'inset -2px 0 0 0 var(--color-brand)'
																	: ''
															]
																.filter(Boolean)
																.join(', ')}
													{@const fileDropEnabled = isFileDropWritable(row, col.field)}
													{@const isFileDropActive =
														fileDropEnabled &&
														dropTarget !== null &&
														recordRow(row) &&
														dropTarget.rowId === row.id &&
														dropTarget.field === col.field}
													<td
														tabindex={isCellFocused ||
														((matrix || inlineEditEnabled) &&
															activeCell === null &&
															i === 0 &&
															ci === 0)
															? 0
															: -1}
														onfocusin={(e) => {
															if (
																(!matrix && !inlineEditEnabled) ||
																!(e.target instanceof Element) ||
																e.target.closest('td[data-column-cell]') !== e.currentTarget
															)
																return;
															if (e.target instanceof HTMLInputElement && matrix)
																editor.enter(e.target);
															if (!isCellFocused && dragMode.kind === 'none')
																cellRange.start(gridCoord);
														}}
														data-column-cell={col.field}
														data-column-slot={isSlot || undefined}
														data-column-dragging={isSlot || undefined}
														data-file-drop-active={isFileDropActive || undefined}
														data-cell-dirty={isDirty || undefined}
														data-draft-diff={draftDiff.kind !== 'unchanged'
															? draftDiff.kind
															: undefined}
														data-cell-error={cellErr ?? undefined}
														data-cell-readonly={isCellReadonly ||
															(matrix && !col.cell && !col.edit) ||
															undefined}
														data-cell-conditional={isCellConditional || undefined}
														data-cell-state={isRangeMulti
															? isRangeLocked
																? 'locked'
																: isRangeMismatch
																	? 'mismatch'
																	: 'compatible'
															: undefined}
														data-cell-anchor={isRangeAnchor || undefined}
														data-cell-compatible={(isRangeMulti && !isRangeSkipped) || undefined}
														data-cell-mismatch={isRangeMismatch || undefined}
														data-cell-skipped={isRangeSkipped || undefined}
														data-cell-focused={isCellFocused || undefined}
														data-cell-selected={isCellInRange || undefined}
														data-cell-range={(isCellInRange && multiple) || undefined}
														data-cell-editing={isCellEditing || isPopoverOpen || undefined}
														title={cellErr !== null
															? msg(text, 'table.invalidTitle', { reason: cellErr })
															: isRangeMismatch && !rangeCompat.ok
																? rangeCompat.reason
																: isCellReadonly
																	? (cellEditReason ?? undefined)
																	: isCellConditional
																		? msg(text, 'table.conditionalCell')
																		: draftDiff.kind === 'removed'
																			? `${fullText(row, col.field) || '—'} → —`
																			: draftDiff.kind === 'added'
																				? `— → ${(editDraftRow ? fullText(row, col.field, editDraftRow) : show(draftDiff.next, client?.locale)) || '—'}`
																				: draftDiff.kind === 'changed'
																					? `${fullText(row, col.field) || '—'} → ${(editDraftRow ? fullText(row, col.field, editDraftRow) : show(draftDiff.next, client?.locale)) || '—'}`
																					: undefined}
														{@attach gridFocus.cell(gridCoord)}
														ondragover={(e) => {
															if (
																!fileDropEnabled ||
																!recordRow(row) ||
																rowReorder.dragging !== null
															)
																return;
															e.preventDefault();
															if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
															if (dropTarget?.rowId !== row.id || dropTarget?.field !== col.field) {
																dropTarget = { rowId: row.id, field: col.field };
															}
														}}
														ondragleave={(e) => {
															if (!fileDropEnabled || !recordRow(row)) return;
															if (
																e.currentTarget instanceof Node &&
																e.relatedTarget instanceof Node &&
																e.currentTarget.contains(e.relatedTarget)
															)
																return;
															if (dropTarget?.rowId === row.id && dropTarget?.field === col.field) {
																dropTarget = null;
															}
														}}
														ondrop={(e) => handleFileDrop(e, row, col.field)}
														onmousedown={(e) => {
															if (
																e.button !== 0 ||
																isCellEditing ||
																isPopoverOpen ||
																isEditableTarget(e.target)
															)
																return;
															if (
																e.target instanceof Element &&
																e.target.closest(
																	'button, a, label, [role=spinbutton], [data-cell-popover], [data-row-reorder], [data-row-detail-toggle]'
																)
															)
																return;
															if (!selecting && !e.metaKey && !e.ctrlKey) e.preventDefault();
														}}
														onclickcapture={(e) => {
															if (
																e.shiftKey &&
																cellClickSelects &&
																!selecting &&
																!isCellEditing &&
																!isPopoverOpen
															) {
																e.preventDefault();
																e.stopPropagation();
															}
														}}
														onpointerdown={(e) => {
															if (
																e.button !== 0 ||
																isCellEditing ||
																isPopoverOpen ||
																selecting ||
																e.metaKey ||
																e.ctrlKey
															)
																return;
															if (
																!(e.target instanceof Element) ||
																e.target.closest('td[data-column-cell]') !== e.currentTarget ||
																e.target.closest(
																	'[data-cell-popover], [data-row-reorder], [data-row-open], [data-row-detail-toggle]'
																)
															)
																return;
															const widget =
																isEditableTarget(e.target) ||
																e.target.closest('button, a, label, [role=spinbutton]') !== null;
															if (widget && !cellClickSelects) return;
															if (canReorderRows) e.stopPropagation();
															suppressNextCellClick = false;
															if (e.shiftKey && (cellClickSelects || activeCell !== null)) {
																e.preventDefault();
																suppressNextCellClick = true;
																cellRange.extend(gridCoord);
																e.currentTarget.focus({ preventScroll: true });
															} else if (cellClickSelects) {
																cellRange.start(gridCoord);
																// Native controls keep their click, caret and keyboard handling.
																if (widget) {
																	if (e.pointerType === 'mouse')
																		dragMode = { kind: 'pending_range', anchor: gridCoord };
																	return;
																}
																e.preventDefault();
																dragMode = { kind: 'range', moved: false };
																e.currentTarget.focus({ preventScroll: true });
															} else if (!e.shiftKey) {
																dragMode = { kind: 'pending_range', anchor: gridCoord };
															}
														}}
														onpointerenter={(e) => {
															if (dragMode.kind === 'pending_range') {
																if (
																	gridCoord.row !== dragMode.anchor.row ||
																	gridCoord.col !== dragMode.anchor.col
																) {
																	const anchor = dragMode.anchor;
																	dragMode = { kind: 'range', moved: true };
																	cellRange.start(anchor);
																	cellRange.extend(gridCoord);
																	e.currentTarget.focus({ preventScroll: true });
																}
															} else if (dragMode.kind === 'range' || dragMode.kind === 'fill') {
																cellRange.extend(gridCoord);
																if (dragMode.kind === 'range') {
																	dragMode = { kind: 'range', moved: true };
																	e.currentTarget.focus({ preventScroll: true });
																}
															}
														}}
														onclick={(e) => {
															if (isCellEditing || isPopoverOpen || isEditableTarget(e.target)) {
																e.stopPropagation();
																return;
															}
															if (
																e.target instanceof Element &&
																e.target.closest('button, a, [data-cell-popover]')
															)
																return;
															if (suppressNextCellClick) {
																e.stopPropagation();
																suppressNextCellClick = false;
																return;
															}
															if (
																matrix &&
																!e.shiftKey &&
																!e.metaKey &&
																!e.ctrlKey &&
																e.target instanceof Element &&
																!e.target.closest('label, [role=spinbutton], [data-segment]') &&
																editor.activate(e.currentTarget)
															) {
																e.stopPropagation();
																return;
															}
															if (cellClickSelects) {
																if (!selecting && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
																	e.stopPropagation();
																	if (!isCellFocused || multiple) {
																		cellRange.start(gridCoord);
																		e.currentTarget.focus({ preventScroll: true });
																	} else if (
																		coarsePointer.current &&
																		inlineEditEnabled &&
																		kind === 'model' &&
																		!col.cell &&
																		!isCellReadonly
																	) {
																		cellRange.start(gridCoord);
																		startInlineEdit(i, ci);
																	}
																}
															} else if (!selecting && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
																if (activeCell !== null) clearCellSelection();
															}
														}}
														ondblclick={(e) => {
															if (
																!inlineEditEnabled ||
																isCellEditing ||
																isPopoverOpen ||
																isEditableTarget(e.target)
															)
																return;
															if (
																e.target instanceof Element &&
																e.target.closest('button, a, [data-cell-popover]')
															)
																return;
															if (kind === 'model' && !col.cell) {
																e.stopPropagation();
																cellRange.start(gridCoord);
																startInlineEdit(i, ci);
															}
														}}
														class={[
															'outline-none',
															isPinned ? 'sticky z-[1]' : 'relative',
															isColReadonly && 'border-l border-border/35',
															isFileDropActive &&
																'outline-2 -outline-offset-2 outline-dashed outline-brand bg-[color-mix(in_oklab,var(--color-brand)_10%,var(--color-card))]! z-[3]',
															!selecting &&
																(isCellReadonly
																	? 'cursor-default'
																	: hasAnyEditableColumn &&
																		'cursor-cell hover:bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]!'),
															!isSelected &&
																!isRangeMulti &&
																!isSlot &&
																cellErr === null &&
																isColReadonly &&
																'bg-[color-mix(in_oklab,var(--color-background)_58%,var(--color-card))]! text-muted-foreground/65',
															!isSelected &&
																!isRangeMulti &&
																!isSlot &&
																cellErr === null &&
																isRowLockedOnly &&
																'text-muted-foreground/65',
															isRangeLocked &&
																!isSlot &&
																cellErr === null &&
																'bg-[color-mix(in_oklab,var(--color-background)_62%,var(--color-card))]! text-muted-foreground/65',
															isSlot &&
																'bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]! after:pointer-events-none after:absolute after:inset-0 after:border-x-[1.5px] after:border-dashed after:border-x-[color-mix(in_oklab,var(--color-brand)_60%,var(--color-border))] group-last/row:after:border-b-[1.5px] group-last/row:after:border-b-[color-mix(in_oklab,var(--color-brand)_60%,var(--color-border))] [&>*]:invisible',
															cellErr !== null &&
																!isSlot &&
																'bg-[color-mix(in_oklab,var(--color-destructive)_11%,var(--color-card))]! ring-destructive z-[2] ring-1 ring-inset',
															isDirty &&
																!isSelected &&
																!isSlot &&
																!isCellInRange &&
																cellErr === null &&
																'bg-[color-mix(in_oklab,var(--color-warning)_10%,var(--color-card))]!',
															draftDiffTone === 'added' &&
																!isSelected &&
																!isSlot &&
																!isCellInRange &&
																'bg-[color-mix(in_oklab,var(--color-success)_10%,var(--color-card))]! text-tone-success-text! ring-1 ring-inset ring-tone-success-border [&_[data-readonly]]:text-inherit!',
															draftDiffTone === 'removed' &&
																!isSelected &&
																!isSlot &&
																!isCellInRange &&
																'bg-[color-mix(in_oklab,var(--color-destructive)_10%,var(--color-card))]! text-tone-destructive-text! ring-1 ring-inset ring-tone-destructive-border line-through [&_[data-readonly]]:text-inherit!',
															isCellInRange &&
																!isSlot &&
																!isCellReadonly &&
																!isRangeMismatch &&
																cellErr === null &&
																(isRangeAnchor
																	? 'bg-[color-mix(in_oklab,var(--color-brand)_22%,var(--color-card))]!'
																	: 'bg-[color-mix(in_oklab,var(--color-brand)_14%,var(--color-card))]!'),
															isRangeMismatch &&
																!isSlot &&
																cellErr === null &&
																'bg-[color-mix(in_oklab,var(--color-muted)_30%,var(--color-card))]! outline-1 -outline-offset-2 outline-dotted outline-brand/70',
															isCellFocused &&
																!matrix &&
																!isSlot &&
																!multiple &&
																(cellErr !== null
																	? 'ring-destructive z-[2] ring-2 ring-inset'
																	: isCellReadonly
																		? 'ring-muted-foreground/45 z-[2] ring-2 ring-inset'
																		: isCellConditional
																			? 'z-[2] outline-2 -outline-offset-2 outline-dashed outline-brand'
																			: 'ring-brand z-[2] ring-2 ring-inset'),
															isCellFocused && !isSlot && isRangeMulti && 'z-[2]',
															numeric(col.field) && 'text-right font-mono tabular-nums',
															ci === 0 && 'text-[13px] font-medium',
															ci === 0 &&
																opens &&
																inlineEditEnabled &&
																!isSlot &&
																'[@media(hover:none)]:pr-16!',
															embedded && 'align-middle',
															row_trailing &&
																ci === ordered.length - 1 &&
																'pr-9! pointer-coarse:pr-10!'
														]}
														style={[
															sized(w),
															isPinned ? `left:${cols.left_of(ci)}px` : '',
															cellShadows ? `box-shadow:${cellShadows}` : ''
														]
															.filter(Boolean)
															.join(';') || undefined}
													>
														{#if isCellEditing}
															{@const liveCheck = parseInlineValue(
																row,
																col.field,
																inlineEdit.draft
															)}
															<input
																{@attach inlineEdit.input}
																type="text"
																inputmode={inlineInputMode(col.field)}
																enterkeyhint="next"
																autocomplete="off"
																value={inlineEdit.draft}
																aria-label={colLabel(c)}
																aria-invalid={!liveCheck.ok ? 'true' : undefined}
																title={!liveCheck.ok ? liveCheck.reason : undefined}
																oninput={(e) => (inlineEdit.draft = e.currentTarget.value)}
																onkeydown={(e) =>
																	editKey(
																		e,
																		gridCoord,
																		shownRows.length,
																		ordered.length,
																		inlineEdit,
																		gridFocus
																	)}
																onblur={() => inlineEdit.commit('focus-out')}
																data-inline-editor={col.field}
																class={[
																	'text-foreground h-8 w-full min-w-0 bg-transparent text-xs outline-none',
																	!liveCheck.ok && 'text-destructive',
																	numeric(col.field) && 'text-right font-mono tabular-nums'
																]}
															/>
														{:else if kind === 'local' && on_change && col.edit && !col.cell}
															{@const value = valueAt(row, col.field)}
															<input
																data-matrix-input
																class="h-8 w-full min-w-0 bg-transparent outline-none"
																aria-label={colLabel(c)}
																type={typeof value === 'number' ? 'number' : 'text'}
																inputmode={typeof value === 'number' ? 'decimal' : undefined}
																step={typeof value === 'number' ? 'any' : undefined}
																value={String(value ?? '')}
																onchange={(e) => edit(row, col.field, e.currentTarget.value)}
															/>
														{:else}
															{#if isPopoverOpen && popoverEdit !== null}
																{@const activeEdit = popoverEdit}
																{@const relSpec = relationOf(activeEdit.field)}
																{@const editorKind =
																	kindOf(activeEdit.field) ??
																	(relSpec !== undefined
																		? {
																				kind: 'ref' as const,
																				to:
																					relSpec.targets.length === 1
																						? (relSpec.targets[0] ?? '')
																						: [...relSpec.targets]
																			}
																		: undefined)}
																<Popover.Root
																	open={true}
																	on_open_change={(o) => {
																		if (!o) editSession = { kind: 'idle' };
																	}}
																>
																	<Popover.Trigger>
																		{#snippet child({ props })}
																			<div {...props} class="truncate">
																				{@render cell(row, col)}
																			</div>
																		{/snippet}
																	</Popover.Trigger>
																	<Popover.Content
																		bind:ref={popoverPanelEl}
																		align="start"
																		side="bottom"
																		class="z-50 w-64 p-2 text-xs"
																		data-cell-popover={col.field}
																		data-inline-editor={col.field}
																		on_open_auto_focus={(event) => {
																			if (coarsePointer.current) {
																				event.preventDefault();
																				return;
																			}
																			const input =
																				popoverPanelEl?.querySelector<HTMLInputElement>(
																					'[data-cell-combobox-search]'
																				) ?? null;
																			if (input !== null) {
																				event.preventDefault();
																				input.focus({ preventScroll: true });
																				const len = input.value.length;
																				input.setSelectionRange(len, len);
																			}
																		}}
																	>
																		{#if activeEdit.widget === 'state' || activeEdit.widget === 'enum' || activeEdit.widget === 'relation'}
																			{@const opts = popoverChoices(activeEdit)}
																			<div class="flex flex-col gap-1.5">
																				<div
																					class="border-input bg-background flex items-center gap-1.5 rounded-sm border px-2 py-1"
																				>
																					<Glyph
																						name="search"
																						class="text-muted-foreground size-3 shrink-0"
																					/>
																					<input
																						{@attach focusInput}
																						type="search"
																						inputmode="search"
																						enterkeyhint="search"
																						autocomplete="off"
																						autocorrect="off"
																						value={activeEdit.query}
																						placeholder={msg(text, 'table.searchField', {
																							field: colLabel(c)
																						})}
																						data-cell-combobox-search
																						oninput={(e) => {
																							if (editSession.kind === 'popover') {
																								editSession.query = e.currentTarget.value;
																								editSession.highlight = 0;
																							}
																						}}
																						onkeydown={(e) => {
																							if (e.key === 'Escape') {
																								e.preventDefault();
																								const back = {
																									row: activeEdit.row,
																									col: activeEdit.col
																								};
																								editSession = { kind: 'idle' };
																								queueMicrotask(() => gridFocus.focus(back));
																							} else if (e.key === 'ArrowDown') {
																								e.preventDefault();
																								if (
																									editSession.kind === 'popover' &&
																									opts.length > 0
																								) {
																									editSession.highlight =
																										(editSession.highlight + 1) % opts.length;
																								}
																							} else if (e.key === 'ArrowUp') {
																								e.preventDefault();
																								if (
																									editSession.kind === 'popover' &&
																									opts.length > 0
																								) {
																									editSession.highlight =
																										(editSession.highlight - 1 + opts.length) %
																										opts.length;
																								}
																							} else if (e.key === 'Enter') {
																								e.preventDefault();
																								const picked =
																									opts[activeEdit.highlight] ?? opts[0];
																								if (picked !== undefined)
																									commitPopoverEdit(picked.value, picked.label);
																							}
																						}}
																						class="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xs outline-none"
																					/>
																				</div>
																				<div
																					class="flex max-h-48 flex-col gap-0.5 overflow-y-auto"
																					role="listbox"
																				>
																					{#if activeEdit.widget === 'relation' && relationHits.loading && opts.length === 0}
																						<p class="text-muted-foreground px-2 py-1.5 text-xs">
																							{msg(text, 'table.searching')}
																						</p>
																					{:else}
																						{#each opts as opt, oi (opt.value)}
																							{@const isCurrent =
																								String(activeEdit.value ?? '') === opt.value}
																							<button
																								type="button"
																								role="option"
																								aria-selected={isCurrent}
																								data-cell-option={opt.value}
																								class={[
																									'flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors',
																									oi === activeEdit.highlight
																										? 'bg-accent text-foreground'
																										: 'hover:bg-accent/70'
																								]}
																								onclick={() =>
																									commitPopoverEdit(opt.value, opt.label)}
																							>
																								<span class="truncate font-medium">{opt.label}</span
																								>
																								{#if isCurrent}
																									<Glyph
																										name="check"
																										class="text-brand size-3 shrink-0"
																									/>
																								{/if}
																							</button>
																						{:else}
																							<p class="text-muted-foreground px-2 py-1.5 text-xs">
																								{msg(text, 'table.noMatchingOptions')}
																							</p>
																						{/each}
																					{/if}
																					{#if (activeEdit.widget === 'enum' && kindOf(activeEdit.field)?.optional === true) || (activeEdit.widget === 'relation' && (relationOf(activeEdit.field)?.optional === true || kindOf(activeEdit.field)?.optional === true))}
																						<button
																							type="button"
																							class="text-muted-foreground hover:bg-accent mt-0.5 border-t px-2 pt-1.5 pb-1 text-left text-xs"
																							onclick={() => commitPopoverEdit(null)}
																						>
																							{msg(text, 'view.clearValue')}
																						</button>
																					{/if}
																				</div>
																				{#if activeEdit.widget === 'state'}
																					<p class="text-muted-foreground border-t pt-1 text-tiny">
																						{msg(text, 'table.legalTransitionsHint')}
																					</p>
																				{/if}
																			</div>
																		{:else if editorKind !== undefined}
																			<div class="flex flex-col gap-2">
																				<div
																					class="text-muted-foreground flex items-center justify-between text-micro font-medium"
																				>
																					<span>
																						{colLabel(c)}{activeEdit.targets.length > 1
																							? ` · ${msg(text, 'table.popoverCells', { n: activeEdit.targets.length })}`
																							: ''}
																					</span>
																					{#if isColumnConditional(activeEdit.field)}
																						<span
																							class="border-brand/60 text-brand-text rounded border border-dashed px-1 text-tiny"
																						>
																							{msg(text, 'table.approvalBadge')}
																						</span>
																					{/if}
																				</div>
																				<Editor
																					{ctx}
																					kind={editorKind}
																					name={activeEdit.field}
																					value={activeEdit.value}
																					row={presentRow(row)}
																					relation={relSpec}
																					on_change={(nextVal) => {
																						if (editSession.kind !== 'popover') return;
																						editSession.value = nextVal;
																						if (
																							relSpec !== undefined &&
																							relSpec.targets.length === 1
																						) {
																							commitPopoverEdit(nextVal);
																						}
																					}}
																				/>
																				{#if relSpec === undefined || relSpec.targets.length > 1}
																					<div
																						class="flex items-center justify-end gap-1.5 border-t pt-2"
																					>
																						<Button
																							variant="ghost"
																							class="h-6 px-2 text-xs"
																							onclick={() => (editSession = { kind: 'idle' })}
																						>
																							{msg(text, 'record.cancel')}
																						</Button>
																						<Button
																							variant="default"
																							class="h-6 px-2.5 text-xs"
																							data-cell-popover-apply
																							onclick={() => commitPopoverEdit(activeEdit.value)}
																						>
																							{msg(text, 'table.apply')}
																						</Button>
																					</div>
																				{/if}
																			</div>
																		{/if}
																	</Popover.Content>
																</Popover.Root>
															{:else if editWidgetOf(col.field) === 'bool' && !isCellReadonly && hasAnyEditableColumn}
																<div class="flex items-center">
																	<Checkbox
																		checked={valueAt(presentRow(row), col.field) === true}
																		on_checked_change={(checked) =>
																			stageTypedEdits([
																				{ row: i, col: ci, value: checked === true }
																			])}
																		aria-label={colLabel(c)}
																	/>
																</div>
															{:else}
																<!-- one line: every row keeps its height, a long value truncates, its full text appears only when truncated -->
																{#if ci === 0 && collapsible_detail && row_detail !== undefined && !isSlot}
																	<div class="flex min-w-0 items-center gap-1">
																		{#if rowHasDetail(row)}
																			{@const dKey = detailKeyOf(row, i)}
																			{@const dOpen = isDetailOpen(row, i)}
																			<button
																				type="button"
																				data-row-detail-toggle={dKey}
																				aria-expanded={dOpen}
																				aria-label={msg(
																					text,
																					dOpen ? 'table.collapseRow' : 'table.expandRow'
																				)}
																				class={[
																					"text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring -ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm outline-none transition-colors [--hit-target:0px] after:absolute after:inset-y-0 after:left-0 after:content-[''] focus-visible:ring-2",
																					canReorderRows ? 'after:w-7' : 'after:w-9'
																				]}
																				onclick={(e) => {
																					e.stopPropagation();
																					toggleDetail(dKey);
																				}}
																			>
																				<Glyph
																					name="right"
																					class={[
																						'size-3.5 transition-transform duration-150 motion-reduce:transition-none',
																						dOpen && 'rotate-90'
																					]
																						.filter(Boolean)
																						.join(' ')}
																				/>
																			</button>
																		{:else}
																			<span
																				class="-ml-1 inline-block size-5 shrink-0"
																				aria-hidden="true"
																			></span>
																		{/if}
																		<div
																			class={[
																				'min-w-0 flex-1 truncate [&_[data-enum-list]]:flex-nowrap [&_*:not(textarea)]:whitespace-nowrap [&_[data-readonly]>span:first-child]:truncate [&_[data-copy-value]>span:first-child]:truncate',
																				!cols.locked && w === undefined && 'max-w-80'
																			]}
																			onmouseenter={(e) => {
																				if (!col.cell)
																					syncOverflowTitle(
																						e.currentTarget,
																						fullText(row, col.field, shownRow(row))
																					);
																			}}
																		>
																			{#if canReorderRows && recordRow(row) && !isRowReorderDisabled(row.id)}
																				<button
																					type="button"
																					data-row-reorder={row.id}
																					aria-label={msg(text, 'table.reorderRow')}
																					title={msg(text, 'table.reorderHint')}
																					class="hit-expand hit-expand-start [--hit-target:0px] relative z-[1] text-muted-foreground/60 hover:text-foreground -ml-1.5 mr-1 inline-flex size-4 shrink-0 cursor-grab items-center justify-center rounded-sm align-middle opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 active:cursor-grabbing [@media(hover:none)]:opacity-100 motion-reduce:transition-none"
																					onclick={(e) => e.stopPropagation()}
																					onkeydown={(e) => {
																						if (reorderAttrs !== null) {
																							reorderAttrs.onkeydown(e);
																							if (e.defaultPrevented) e.stopPropagation();
																						}
																					}}
																				>
																					<Glyph name="grip" class="size-3" />
																				</button>
																			{/if}
																			{#if draftDiffTone === 'added' && editDraftRow !== null}
																				<Value
																					{ctx}
																					value={valueAt(editDraftRow, col.field)}
																					kind={kindOf(col.field)}
																					row={editDraftRow}
																					ref={refOf(editDraftRow, col.field)}
																					name={col.field}
																					dense
																					link={false}
																				/>
																			{:else}
																				{@render leading(row, col, change)}
																			{/if}
																		</div>
																	</div>
																{:else}
																	<div
																		class={[
																			// whatever draws the cell (a read-only field wraps by default) keeps that line
																			'truncate [&_[data-enum-list]]:flex-nowrap [&_*:not(textarea)]:whitespace-nowrap [&_[data-readonly]>span:first-child]:truncate [&_[data-copy-value]>span:first-child]:truncate',
																			!cols.locked && w === undefined && 'max-w-80'
																		]}
																		onmouseenter={(e) => {
																			if (!col.cell)
																				syncOverflowTitle(
																					e.currentTarget,
																					fullText(row, col.field, shownRow(row))
																				);
																		}}
																	>
																		{#if ci === 0 && canReorderRows && recordRow(row) && !isRowReorderDisabled(row.id) && !isSlot}
																			<button
																				type="button"
																				data-row-reorder={row.id}
																				aria-label={msg(text, 'table.reorderRow')}
																				title={msg(text, 'table.reorderHint')}
																				class="hit-expand hit-expand-start [--hit-target:0px] relative z-[1] text-muted-foreground/60 hover:text-foreground -ml-1.5 mr-1 inline-flex size-4 shrink-0 cursor-grab items-center justify-center rounded-sm align-middle opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 active:cursor-grabbing [@media(hover:none)]:opacity-100 motion-reduce:transition-none"
																				onclick={(e) => e.stopPropagation()}
																				onkeydown={(e) => {
																					if (reorderAttrs !== null) {
																						reorderAttrs.onkeydown(e);
																						if (e.defaultPrevented) e.stopPropagation();
																					}
																				}}
																			>
																				<Glyph name="grip" class="size-3" />
																			</button>
																		{/if}
																		{#if draftDiffTone === 'added' && editDraftRow !== null}
																			<Value
																				{ctx}
																				value={valueAt(editDraftRow, col.field)}
																				kind={kindOf(col.field)}
																				row={editDraftRow}
																				ref={refOf(editDraftRow, col.field)}
																				name={col.field}
																				dense
																				link={false}
																			/>
																		{:else}
																			{@render leading(row, col, ci === 0 ? change : undefined)}
																		{/if}
																	</div>
																{/if}
															{/if}
															{#if ci === 0 && isRowLocked && !isSlot}
																<span
																	data-row-locked
																	title={msg(text, 'record.locked')}
																	class="text-muted-foreground/60 pointer-events-none absolute top-1/2 right-2 z-[2] -translate-y-1/2 transition-opacity group-hover/row:opacity-0"
																>
																	<Glyph name="lock" class="size-3 shrink-0" />
																</span>
															{/if}
															{#if ci === 0 && opens && inlineEditEnabled && !isSlot}
																<div
																	class="pointer-events-none absolute top-1/2 right-1 z-[3] flex -translate-y-1/2 items-center bg-gradient-to-l from-[var(--row-bg)] via-[var(--row-bg)] to-transparent py-1 pl-6 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 motion-reduce:transition-none"
																>
																	<button
																		type="button"
																		data-row-open
																		aria-label={`${msg(text, 'table.open')} ${fullText(row, col.field, shownRow(row))}`}
																		class="hit-expand hit-expand-end [--hit-target:0px] border-border bg-card text-muted-foreground hover:text-foreground hover:border-foreground/30 inline-flex h-5 cursor-pointer items-center gap-1 rounded border px-1.5 text-micro font-medium"
																		onclick={(e) => {
																			e.stopPropagation();
																			open(row);
																		}}
																	>
																		<Glyph name="panel" class="size-2.5" />
																		<span>{msg(text, 'table.open')}</span>
																	</button>
																</div>
															{/if}
															{#if cellErr !== null && !isSlot}
																<span
																	data-error-mark
																	title={msg(text, 'table.invalidTitle', { reason: cellErr })}
																	class="border-t-destructive pointer-events-none absolute top-0 right-0 z-[2] size-0 border-t-[6px] border-l-[6px] border-l-transparent"
																></span>
															{:else if isDirty && !isSlot}
																<span
																	data-dirty-mark
																	title={msg(text, 'table.modifiedTitle', {
																		was: show(committedValue(row, col.field), client?.locale) || '—'
																	})}
																	class="border-t-warning pointer-events-none absolute top-0 right-0 z-[2] size-0 border-t-[6px] border-l-[6px] border-l-transparent"
																></span>
															{/if}
															{#if isFillCorner}
																<!-- svelte-ignore a11y_no_static_element_interactions -->
																<span
																	data-fill-handle
																	title={msg(text, 'table.dragFillHint')}
																	class="bg-brand border-card absolute right-[-3px] bottom-[-3px] z-[4] size-2 cursor-crosshair rounded-[1px] border"
																	onpointerdown={(e) => startFillDrag(e, gridCoord)}
																></span>
															{/if}
														{/if}
													</td>
												{/if}
											{/each}
											{#if cols.locked}<td
													aria-hidden="true"
													data-table-filler
													class="border-r-0! p-0!"
												></td>{/if}
											{#if hasOverlay}
												<td
													class={['sticky z-[2] p-0!', selectable ? 'w-9' : 'w-0']}
													style={overlayEdge}
												>
													{#if !hasActions}
														<ApprovalAccent
															{ctx}
															{row}
															draft={editDraft}
															on_discard={editDraft !== null && recordRow(row)
																? () => discardEditDraft(String(row.id))
																: undefined}
														/>
													{/if}
													{#if selectable && recordRow(row)}
														<div
															class={[
																'flex h-full w-9 items-center justify-center transition-opacity motion-reduce:transition-none',
																selecting || isSelected
																	? 'pointer-events-auto opacity-100'
																	: 'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100'
															]}
															data-row-select
														>
															<label
																class="flex size-full min-h-9 min-w-9 cursor-pointer items-center justify-center"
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
																	onchange={(e) =>
																		toggleRowCheck(row.id, e.currentTarget.checked, false)}
																/>
															</label>
														</div>
													{/if}
													{#if row_trailing}
														<div
															class={[
																'absolute top-1/2 flex -translate-y-1/2 flex-nowrap items-center bg-[var(--row-bg)] transition-opacity',
																selectable ? 'right-9' : 'right-0',
																revealed === key
																	? 'pointer-events-auto opacity-100'
																	: 'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100'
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
												<td
													class={['z-[3] has-[[aria-expanded=true]]:z-[20]', ACTS_EDGE]}
													data-row-actions
												>
													<RowMenu {ctx} actions={rowMenu(row)} />
													<ApprovalAccent
														{ctx}
														{row}
														draft={editDraft}
														on_discard={editDraft !== null && recordRow(row)
															? () => discardEditDraft(String(row.id))
															: undefined}
													/>
												</td>
											{/if}
										</tr>
									{/if}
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
						{#each win.slice(displayItems) as item, j (item.kind === 'draft' ? `draft:${item.draft.id}` : item.kind === 'group' ? `group:${item.key}` : item.kind === 'detail' ? `detail:${item.row['id'] ?? item.index}` : (item.row['id'] ?? item.index))}
							{@const displayIndex = win.start + j}
							{#if item.kind === 'draft'}
								{@const draftRow = item.row}
								{@const draft = item.draft}
								{@const [lead, ...rest] = cardCols}
								{@const populatedFields = rest.filter((c) => {
									const v = valueAt(draftRow, c.field);
									return v !== null && v !== undefined && v !== '';
								})}
								<li
									class="relative flex min-w-0 items-center gap-2 bg-[color-mix(in_oklab,var(--color-info)_6%,var(--color-card))] px-3 py-2.5 transition-colors select-none hover:bg-[color-mix(in_oklab,var(--color-info)_11%,var(--color-card))]"
									data-local-draft={draft.id}
									{@attach win.measure(winKey(displayIndex))}
								>
									<ApprovalAccent
										{ctx}
										row={draftRow}
										on_open={() => openDraft(draft)}
										on_discard={() => discardCreateDraft(draft)}
									/>
									<RowCard
										opens={true}
										fields={populatedFields.map((c) => ({
											field: c.field,
											label: colLabel(c),
											card_label: c.card_label
										}))}
										on_press={(e) => {
											const own =
												e.target instanceof Element
													? e.target.closest(
															'a, button, input, select, textarea, label, [role=dialog]'
														)
													: null;
											if (
												own !== null &&
												e.currentTarget instanceof Element &&
												e.currentTarget.contains(own)
											)
												return;
											openDraft(draft);
										}}
										on_open={() => openDraft(draft)}
									>
										{#snippet title()}
											{#if lead !== undefined && valueAt(draftRow, lead.field) != null && valueAt(draftRow, lead.field) !== ''}
												<Value
													{ctx}
													value={valueAt(draftRow, lead.field) ?? null}
													kind={kindOf(lead.field)}
													row={draftRow}
													ref={refOf(draftRow, lead.field)}
													name={lead.field}
													dense
													link={false}
												/>
											{/if}
										{/snippet}
										{#snippet value(field)}
											<Value
												{ctx}
												value={valueAt(draftRow, field) ?? null}
												kind={kindOf(field)}
												row={draftRow}
												ref={refOf(draftRow, field)}
												name={field}
												dense
												link={false}
											/>
										{/snippet}
									</RowCard>
								</li>
							{:else if item.kind === 'group'}
								{@const collapsed = collapsedGroups.has(item.key)}
								<li
									class="bg-muted/40"
									data-group-header={item.key}
									data-group-collapsed={collapsed || undefined}
									{@attach win.measure(winKey(displayIndex))}
								>
									<button
										type="button"
										aria-expanded={!collapsed}
										class="text-foreground flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs font-medium"
										onclick={() => toggleGroup(item.key)}
									>
										<Glyph
											name="right"
											class={[
												'text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none',
												!collapsed && 'rotate-90'
											]
												.filter(Boolean)
												.join(' ')}
										/>
										<span class="truncate">{item.label}</span>
										<span
											class="bg-muted text-muted-foreground rounded-full px-1.5 py-0.5 text-micro font-normal tabular-nums"
											data-group-count
										>
											{item.count}
										</span>
									</button>
								</li>
							{:else if item.kind === 'detail' && row_detail}
								{@const parentSelected = recordRow(item.row) && selected.has(item.row.id)}
								<li
									class={[
										'min-w-0 p-0 transition-colors',
										parentSelected
											? 'bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] shadow-[inset_2.5px_0_0_0_var(--color-brand)]'
											: 'bg-[color-mix(in_oklab,var(--color-background)_62%,var(--color-card))]'
									]}
									data-row-detail={item.row['id'] ?? item.index}
									data-parent-selected={parentSelected || undefined}
									{@attach win.measure(winKey(displayIndex))}
								>
									{@render row_detail(item.row)}
								</li>
							{:else}
								{@const row = item.row}
								{@const i = item.index}
								{@const key = rowKey(i)}
								{@const [lead, ...rest] = cardCols}
								{@const fields = mobileCardFields(row, rest)}
								{@const isSelected = recordRow(row) && selected.has(row.id)}
								{@const editDraft = editDraftOf(row)}
								{@const change = changeOf(row)}
								{@const cardMenu = rowMenu(row)}
								<li
									class={[
										'relative flex min-w-0 items-center gap-2 px-3 py-2.5 transition-colors select-none',
										isSelected
											? 'bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] shadow-[inset_2.5px_0_0_var(--color-brand)]'
											: 'hover:bg-muted/40',
										row_class?.(row),
										change !== undefined && CHANGE_CARD[change]
									]}
									data-row-change={change}
									{@attach marks(row, change)}
									data-selected={isSelected || undefined}
									data-edit-draft={editDraft !== null || undefined}
									{@attach cardHold(row)}
									{@attach row_trailing ? swipe.row(key) : undefined}
									{@attach win.measure(winKey(displayIndex))}
								>
									<ApprovalAccent
										{ctx}
										{row}
										draft={editDraft}
										on_discard={editDraft !== null && recordRow(row)
											? () => discardEditDraft(String(row.id))
											: undefined}
									/>
									{#if selectable && recordRow(row)}
										<!-- the whole start of the card is the box's, so a thumb need not aim; the footer's box stands under it -->
										<label
											class="-my-2.5 -mr-2 -ml-3 flex w-10 shrink-0 cursor-pointer items-center justify-center self-stretch"
											data-row-select
										>
											<input
												type="checkbox"
												class={SELECT_BOX}
												aria-label={msg(text, 'table.select')}
												checked={selected.has(row.id)}
												onchange={(e) => toggleRowCheck(row.id, e.currentTarget.checked, false)}
											/>
										</label>
									{/if}
									{#if collapsible_detail && rowHasDetail(row)}
										{@const dKey = detailKeyOf(row, i)}
										{@const dOpen = isDetailOpen(row, i)}
										<button
											type="button"
											data-row-detail-toggle={dKey}
											aria-expanded={dOpen}
											aria-label={msg(text, dOpen ? 'table.collapseRow' : 'table.expandRow')}
											class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring -ml-1 inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-sm outline-none transition-colors focus-visible:ring-2"
											onclick={(e) => {
												e.stopPropagation();
												toggleDetail(dKey);
											}}
										>
											<Glyph
												name="right"
												class={[
													'size-3.5 transition-transform duration-150 motion-reduce:transition-none',
													dOpen && 'rotate-90'
												]
													.filter(Boolean)
													.join(' ')}
											/>
										</button>
									{/if}
									<!-- the card opens the record; once a row is selected it selects, as a row of the grid does -->
									<RowCard
										{opens}
										fields={fields.map((c) => ({
											field: c.field,
											label: colLabel(c),
											card_label: c.card_label
										}))}
										on_press={(e) => rowPress(e, row)}
										on_open={() => open(row)}
									>
										{#snippet title()}{#if change !== undefined}{@render changeBadge(
													row,
													change
												)}{' '}{/if}{@const written = recordText(exposed, row)}{@const titled =
												recordText(
													exposed,
													shownRow(row)
												)}{#if (exposed?.record_label !== undefined || typeof row['$label'] === 'string' || exposed?.label.length === 0) && lead?.cell === undefined && written}<span
													data-record-label
												>
													{#if titled === written}{written}{:else}<Translated
															original={written}
															class="line-clamp-2"
														>
															{titled}
														</Translated>{/if}
												</span>{:else if lead !== undefined}{@render cell(row, lead)}{/if}{/snippet}
										{#snippet value(field)}{@const c = fields.find(
												(x) => x.field === field
											)}{#if c}{@render cell(row, c)}{/if}{/snippet}
									</RowCard>
									{#if row_trailing}
										<div
											class={[
												'bg-card absolute top-1/2 right-2 -translate-y-1/2 rounded-sm transition-opacity [@media(hover:none)]:static [@media(hover:none)]:shrink-0 [@media(hover:none)]:translate-y-0 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100',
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
									{#if cardMenu.length > 0}<div class="shrink-0">
											<RowMenu {ctx} actions={cardMenu} />
										</div>{/if}
								</li>
							{/if}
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
	{:else if integrated}
		<div
			class="bg-card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-control border border-border"
			data-table-card
		>
			{#if header !== undefined}
				<div class="shrink-0">{@render header()}</div>
			{:else if toolbar !== false}
				<ViewToolbar
					{ctx}
					{landmark}
					config={toolbar}
					model={model || undefined}
					view={canFilter ? vs : undefined}
					{catalog}
					{source}
					author={where}
					hidden_author={hidden_where}
					sortable={sorts}
					groupable={groupable.length > 0 ? groupable : undefined}
					groupBy={activeGroupBy}
					onGroupBy={setGroupBy}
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
					locked={modelReadonly || (inlineEditEnabled && !hasAnyEditableColumn)
						? msg(text, 'table.readonly')
						: allRowsLocked
							? msg(text, 'table.locked')
							: false}
					integrated
				/>
			{/if}
			{#if notice}<p
					role={notice.kind === 'error' ? 'alert' : 'status'}
					class={[
						'shrink-0 border-b border-border px-3 py-1.5 text-xs',
						notice.kind === 'error'
							? 'bg-tone-destructive-bg text-tone-destructive-text'
							: 'text-muted-foreground'
					]}
				>
					{notice.message}
				</p>{/if}
			{#if summary !== undefined}
				<div class="min-w-0 shrink-0 border-b border-border" data-table-summary>
					{@render summary()}
				</div>
			{/if}
			<ReadGate
				{ctx}
				state={displayView}
				what={model === '' ? catalogText(text, 'table.rows', 'these rows') : label(text, model)}
			>
				{#snippet children(rows)}{@render content(rows)}{/snippet}
			</ReadGate>
		</div>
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
