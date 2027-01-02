// Headless data-table column layout behavior: persisted column order, user/author/auto-locked
// pixel widths (preventing column width drift while scrolling virtualized rows), pinned left
// offsets, hidden columns, page size and pointer-capture live-draft column reordering.
import { Result, Schema } from 'effect';
import { flushSync, untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { PersistedState, watch } from './reactive.svelte.js';
import { create_reorder, type HorizontalItemBox, type ReorderDragState } from './reorder.svelte.js';

const Strings = Schema.mutable(Schema.Array(Schema.String));
const TableLayoutSchema = Schema.Struct({
	pinned: Schema.optionalKey(Strings),
	widths: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
	size: Schema.optionalKey(Schema.Number),
	order: Schema.optionalKey(Strings),
	hidden: Schema.optionalKey(Strings)
});
type TableLayout = Schema.Schema.Type<typeof TableLayoutSchema>;
const decodeTableLayout = Schema.decodeUnknownResult(Schema.fromJsonString(TableLayoutSchema));

/** Column descriptor consumed by `create_table_columns`. */
export type TableColumnSpec = {
	/** Stable field identifier for the column. */
	readonly field: string;
	/** Accessible column label used in live reorder announcements. */
	readonly label: string;
	/** Optional author-declared initial width in pixels. */
	readonly width?: number;
};

/** Options for `create_table_columns`. */
export type TableColumnsOptions = {
	/** Reactive storage key (e.g. `'ui.table.invoice'`). */
	readonly storage_key: () => string;
	/** Reactive list of authored columns in default order. */
	readonly columns: () => readonly TableColumnSpec[];
	/** Allowed page sizes for persisted page-size validation. */
	readonly sizes?: readonly number[];
	/** Author default page size when none is persisted. */
	readonly default_size?: () => number;
	/** Whether a leading checkbox column is rendered. */
	readonly selectable?: () => boolean;
	/** Whether a trailing row-actions column is rendered. */
	readonly has_actions?: () => boolean;
	/** Whether the grid layout is actively rendered with rows (gates initial width capture). */
	readonly active?: () => boolean;
	/** Disable pointer column drag (e.g. on coarse touch pointers so horizontal scroll stays native). */
	readonly drag_disabled?: () => boolean;
	/** Minimum column width in px when locking auto-measured columns (default `64`). */
	readonly min_width?: number;
	/** Called synchronously before a live swap, keyboard move or pin toggle mutates visible order. */
	readonly on_before_swap?: (next: readonly string[], draggingField: string | null) => void;
	/** Called synchronously after a live swap, keyboard move or pin toggle flushes to the DOM. */
	readonly on_after_swap?: (next: readonly string[], draggingField: string | null) => void;
	/** Called when pointer column drag starts past the movement threshold. */
	readonly on_drag_start?: (state: ReorderDragState, el: HTMLElement) => void;
	/** Called on each animation frame while pointer dragging a column. */
	readonly on_drag_move?: (state: ReorderDragState) => void;
	/** Called when pointer column drag ends (committed or canceled). */
	readonly on_drag_end?: (state: ReorderDragState, canceled: boolean) => void;
};

/** Return value of `create_table_columns`. */
export type TableColumns = ReturnType<typeof create_table_columns>;

const DEFAULT_SIZES = [10, 25, 50, 100, 200] as const;

/**
 * Headless data-table column layout manager: owns persisted order, widths, pins, visibility and
 * page size; captures initial natural widths once and locks the table to `table-layout: fixed`
 * so virtualized row scrolling never shifts column widths.
 */
export function create_table_columns(options: TableColumnsOptions) {
	const sizes = options.sizes ?? DEFAULT_SIZES;
	const minWidth = options.min_width ?? 64;
	const resolveSize = (stored: number | undefined): number =>
		sizes.find((n) => n === stored) ?? options.default_size?.() ?? sizes[1] ?? 25;

	const store = new PersistedState<TableLayout>(
		options.storage_key,
		{},
		{
			serializer: {
				serialize: (value) => JSON.stringify(value),
				deserialize: (raw) => Result.getOrElse(decodeTableLayout(raw), (): TableLayout => ({}))
			}
		}
	);

	const initial = untrack(() => store.current);
	let pinned = $state.raw<readonly string[]>(initial.pinned ?? []);
	let widths = $state.raw<Readonly<Record<string, number>>>(initial.widths ?? {});
	let arranged = $state.raw<readonly string[]>(initial.order ?? []);
	let hidden = $state.raw<readonly string[]>(initial.hidden ?? []);
	let size = $state<number>(untrack(() => resolveSize(initial.size)));

	let autoWidths = $state.raw<Readonly<Record<string, number>>>({});
	let measured = $state.raw<Readonly<Record<string, number>>>({});
	let actionsWidth = $state<number | null>(null);
	let resizingField = $state<string | null>(null);

	const headerEls = new Map<string, HTMLElement>();
	let actionsHeaderEl = $state.raw<HTMLElement | null>(null);
	let scrollEl: HTMLElement | null = null;
	let tableEl: HTMLElement | null = null;

	watch(
		options.storage_key,
		() => {
			const next = store.current;
			pinned = next.pinned ?? [];
			widths = next.widths ?? {};
			arranged = next.order ?? [];
			hidden = next.hidden ?? [];
			size = resolveSize(next.size);
			autoWidths = {};
			actionsWidth = null;
		},
		{ lazy: true }
	);

	function persist(): void {
		store.current = {
			pinned: [...pinned],
			widths: { ...widths },
			size,
			order: [...arranged],
			hidden: [...hidden]
		};
	}

	const pinnedSet = $derived(new Set(pinned));
	const hiddenSet = $derived(new Set(hidden));
	const columnSpecs = $derived(options.columns());
	const specByField = $derived(
		new Map(columnSpecs.map((c, i) => [c.field, { spec: c, index: i }]))
	);
	const rankByField = $derived(new Map(arranged.map((f, i) => [f, i])));

	const committedFields = $derived.by(() => {
		const sorted = [...columnSpecs].sort((a, b) => {
			const ra =
				rankByField.get(a.field) ?? arranged.length + (specByField.get(a.field)?.index ?? 0);
			const rb =
				rankByField.get(b.field) ?? arranged.length + (specByField.get(b.field)?.index ?? 0);
			return ra - rb;
		});
		const leading: string[] = [];
		const rest: string[] = [];
		for (const col of sorted) {
			if (hiddenSet.has(col.field)) continue;
			if (pinnedSet.has(col.field)) leading.push(col.field);
			else rest.push(col.field);
		}
		return [...leading, ...rest];
	});

	const explicitWidth = (field: string): number | undefined =>
		widths[field] ?? specByField.get(field)?.spec.width;

	const resolvedWidth = (field: string): number | undefined =>
		explicitWidth(field) ?? autoWidths[field];

	const measuredWidth = (field: string): number => resolvedWidth(field) ?? measured[field] ?? 120;

	function layoutBoxes(fields: readonly string[]): HorizontalItemBox[] {
		const scrollRect = scrollEl?.getBoundingClientRect();
		const tableLeft = tableEl?.getBoundingClientRect().left ?? scrollRect?.left ?? 0;
		const pinnedBase = scrollRect?.left ?? tableLeft;
		let prefix = 0;
		return fields.map((field) => {
			const width = measuredWidth(field);
			const isPinned = pinnedSet.has(field);
			const left = (isPinned ? pinnedBase : tableLeft) + prefix;
			prefix += width;
			return { key: field, left, width };
		});
	}

	const reorder = create_reorder({
		items: () => committedFields,
		orientation: 'horizontal',
		live: true,
		hysteresis: 6,
		touch_delay: 300,
		item_boxes: layoutBoxes,
		scroll_inset_start: () => pinnedWidth,
		auto_scroll_disabled: () => reorder.dragging !== null && pinnedSet.has(reorder.dragging),
		disabled: () => resizingField !== null || (options.drag_disabled?.() ?? false),
		ignore: 'button, a, input, [data-column-resize], [role="separator"]',
		can_drop: (from, to) => pinnedSet.has(from) === pinnedSet.has(to),
		label: (f) => specByField.get(f)?.spec.label ?? f,
		...(options.on_before_swap === undefined ? {} : { on_before_swap: options.on_before_swap }),
		...(options.on_after_swap === undefined ? {} : { on_after_swap: options.on_after_swap }),
		...(options.on_drag_start === undefined ? {} : { on_drag_start: options.on_drag_start }),
		...(options.on_drag_move === undefined ? {} : { on_drag_move: options.on_drag_move }),
		...(options.on_drag_end === undefined ? {} : { on_drag_end: options.on_drag_end }),
		on_reorder: (_from, _to, next) => {
			arranged = [...next, ...hidden];
			persist();
		}
	});

	const orderedFields = $derived<readonly string[]>(reorder.live_items);

	const pinCount = $derived.by(() => {
		let n = 0;
		for (const f of orderedFields) {
			if (pinnedSet.has(f)) n++;
			else break;
		}
		return n;
	});

	const pinnedWidth = $derived.by(() => {
		let sum = 0;
		for (let i = 0; i < pinCount; i++) {
			const f = orderedFields[i];
			if (f !== undefined) sum += measuredWidth(f);
		}
		return sum;
	});

	const SELECT_COL_WIDTH = 36;
	const selectable = $derived(options.selectable?.() ?? false);
	const hasActions = $derived(options.has_actions?.() ?? false);

	const locked = $derived(
		orderedFields.length > 0 &&
			orderedFields.every((f) => resolvedWidth(f) !== undefined) &&
			(!hasActions || actionsWidth !== null)
	);

	const totalWidth = $derived(
		orderedFields.reduce((sum, f) => sum + (resolvedWidth(f) ?? 0), 0) +
			(selectable ? SELECT_COL_WIDTH : 0) +
			(hasActions ? (actionsWidth ?? 48) : 0)
	);

	// Precomputed pinned left offsets (prefix sum) so cells read O(1) instead of reducing per cell.
	const leftOffsets = $derived.by(() => {
		const offsets: number[] = [];
		let x = 0;
		for (const f of orderedFields) {
			offsets.push(x);
			x += resolvedWidth(f) ?? measured[f] ?? 0;
		}
		return offsets;
	});

	function partition_bounds(field: string): { readonly min_x: number; readonly max_x: number } {
		const isPinned = pinnedSet.has(field);
		const scrollRect = scrollEl?.getBoundingClientRect();
		const tableLeft = tableEl?.getBoundingClientRect().left ?? scrollRect?.left ?? 0;
		const pinnedBase = scrollRect?.left ?? tableLeft;
		const width = measuredWidth(field);
		const columnsTotalWidth = orderedFields.reduce((sum, f) => sum + measuredWidth(f), 0);
		const rawMin = isPinned ? pinnedBase : tableLeft + pinnedWidth;
		const rawMax = isPinned
			? pinnedBase + pinnedWidth - width
			: tableLeft + columnsTotalWidth - width;
		if (scrollRect === undefined) {
			return { min_x: rawMin, max_x: Math.max(rawMin, rawMax) };
		}
		const visMin = isPinned ? scrollRect.left : scrollRect.left + pinnedWidth;
		const visMax = scrollRect.right - width;
		const min_x = Math.max(rawMin, visMin);
		const max_x = Math.max(min_x, Math.min(rawMax, visMax));
		return { min_x, max_x };
	}

	// Widths are read only where the browser has just laid the headers out (a ResizeObserver's boxes): never during a
	// mount or an effect, where a read would lay out the page again, once per header.
	const borderWidth = (entry: ResizeObserverEntry) => entry.borderBoxSize[0]?.inlineSize ?? 0;
	const fieldOf = new Map<Element, string>();
	const headerSizes =
		typeof ResizeObserver === 'undefined'
			? null
			: new ResizeObserver((entries) => {
					let next: Record<string, number> | null = null;
					for (const entry of entries) {
						const field = fieldOf.get(entry.target);
						const w = Math.round(borderWidth(entry));
						if (field === undefined || w <= 0 || (next ?? untrack(() => measured))[field] === w)
							continue;
						next ??= { ...untrack(() => measured) };
						next[field] = w;
					}
					if (next !== null) measured = next;
				});

	// Capture initial natural header widths once per unmeasured column so scrolling never shifts widths: the columns
	// rendered with their rows are observed afresh, and the first boxes the browser lays out (before it paints) lock them.
	$effect(() => {
		if (options.active?.() === false || typeof ResizeObserver === 'undefined') return;
		const currentWidths = widths;
		const currentAuto = untrack(() => autoWidths);
		const unmeasured = new Map<Element, string>();
		for (const f of orderedFields) {
			if (currentWidths[f] !== undefined || specByField.get(f)?.spec.width !== undefined) continue;
			if (currentAuto[f] !== undefined) continue;
			const el = headerEls.get(f);
			if (el !== undefined) unmeasured.set(el, f);
		}
		const actionsEl = hasActions && untrack(() => actionsWidth) === null ? actionsHeaderEl : null;
		if (unmeasured.size === 0 && actionsEl === null) return;
		const capture = new ResizeObserver((entries) => {
			let nextAuto: Record<string, number> | null = null;
			for (const entry of entries) {
				const w = Math.ceil(borderWidth(entry));
				if (w <= 0) continue;
				if (entry.target === actionsEl) {
					if (untrack(() => actionsWidth) === null) actionsWidth = Math.max(40, w);
					continue;
				}
				const f = unmeasured.get(entry.target);
				if (f === undefined || untrack(() => autoWidths)[f] !== undefined) continue;
				nextAuto ??= { ...untrack(() => autoWidths) };
				nextAuto[f] = Math.max(minWidth, w);
			}
			if (nextAuto !== null) autoWidths = nextAuto;
			const held = untrack(() => autoWidths);
			if (
				[...unmeasured.values()].every((f) => held[f] !== undefined) &&
				(actionsEl === null || untrack(() => actionsWidth) !== null)
			)
				capture.disconnect();
		});
		for (const el of unmeasured.keys()) capture.observe(el);
		if (actionsEl !== null) capture.observe(actionsEl);
		return () => capture.disconnect();
	});

	function header(field: string): Attachment<HTMLElement> {
		const dragAttach = reorder.item(field);
		return (el) => {
			headerEls.set(field, el);
			fieldOf.set(el, field);
			const stopDrag = dragAttach(el);
			headerSizes?.observe(el);
			return () => {
				headerSizes?.unobserve(el);
				fieldOf.delete(el);
				stopDrag?.();
				if (headerEls.get(field) === el) headerEls.delete(field);
			};
		};
	}

	const actions_header: Attachment<HTMLElement> = (el) => {
		actionsHeaderEl = el;
		return () => {
			if (actionsHeaderEl === el) actionsHeaderEl = null;
		};
	};

	const scroll_port: Attachment<HTMLElement> = (el) => {
		scrollEl = el;
		return () => {
			if (scrollEl === el) scrollEl = null;
		};
	};

	const table_node: Attachment<HTMLElement> = (el) => {
		tableEl = el;
		return () => {
			if (tableEl === el) tableEl = null;
		};
	};

	function set_width(field: string, width: number, commit = false): void {
		widths = { ...widths, [field]: width };
		if (commit) persist();
	}

	function reset_width(field: string): void {
		const { [field]: _w, ...restWidths } = widths;
		const { [field]: _a, ...restAuto } = autoWidths;
		widths = restWidths;
		autoWidths = restAuto;
		persist();
	}

	function toggle_pin(field: string): void {
		const nextPinned = pinnedSet.has(field)
			? pinned.filter((x) => x !== field)
			: [...pinned, field];
		const nextPinnedSet = new Set(nextPinned);
		const nextVisible = [
			...committedFields.filter((f) => nextPinnedSet.has(f)),
			...committedFields.filter((f) => !nextPinnedSet.has(f))
		];
		options.on_before_swap?.(nextVisible, null);
		pinned = nextPinned;
		persist();
		flushSync();
		options.on_after_swap?.(nextVisible, null);
	}

	function toggle_hidden(field: string): void {
		hidden = hiddenSet.has(field) ? hidden.filter((x) => x !== field) : [...hidden, field];
		persist();
	}

	function set_size(next: number): void {
		size = next;
		persist();
	}

	function set_resizing(field: string, active: boolean): void {
		if (active) resizingField = field;
		else if (resizingField === field) resizingField = null;
	}

	return {
		get order() {
			return orderedFields;
		},
		get pinned() {
			return pinned;
		},
		get hidden() {
			return hidden;
		},
		get widths() {
			return widths;
		},
		get size() {
			return size;
		},
		get pin_count() {
			return pinCount;
		},
		get pinned_width() {
			return pinnedWidth;
		},
		get locked() {
			return locked;
		},
		get total_width() {
			return totalWidth;
		},
		get actions_width() {
			return actionsWidth ?? 48;
		},
		get dragging() {
			return reorder.dragging;
		},
		get drag_state() {
			return reorder.drag_state;
		},
		just_dragged: () => reorder.just_dragged(),
		is_pinned: (field: string) => pinnedSet.has(field),
		is_hidden: (field: string) => hiddenSet.has(field),
		is_resized: (field: string) => widths[field] !== undefined,
		width_of: explicitWidth,
		resolved_width: resolvedWidth,
		measured_width: measuredWidth,
		left_of: (index: number) => leftOffsets[index] ?? 0,
		header_el: (field: string) => headerEls.get(field),
		partition_bounds,
		header_attrs: (field: string) => reorder.item_attrs(field),
		move_by: (field: string, delta: number) => reorder.move_by(field, delta),
		set_width,
		reset_width,
		toggle_pin,
		toggle_hidden,
		set_size,
		set_resizing,
		header,
		/** Dedicated column drag-handle attachment (`touch-action: none`, immediate touch drag without hijacking header horizontal scroll). */
		header_handle: (field: string) => reorder.handle(field),
		actions_header,
		scroll_port,
		table_node
	};
}
