// Headless data-table column layout behavior: persisted column order, user/author/auto-locked
// pixel widths (preventing column width drift while scrolling virtualized rows), pinned left
// offsets, hidden columns, page size and guarded drag-and-drop column reordering.
import { Result, Schema } from 'effect';
import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { PersistedState, watch } from './reactive.svelte.js';
import { create_reorder } from './reorder.svelte.js';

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
	/** Whether a leading checkbox column is rendered (reserves 32px for pinned offsets). */
	readonly selectable?: () => boolean;
	/** Whether a trailing row-actions column is rendered. */
	readonly has_actions?: () => boolean;
	/** Whether the grid layout is actively rendered with rows (gates initial width capture). */
	readonly active?: () => boolean;
	/** Minimum column width in px when locking auto-measured columns (default `64`). */
	readonly min_width?: number;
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
	const specByField = $derived(new Map(columnSpecs.map((c, i) => [c.field, { spec: c, index: i }])));
	const rankByField = $derived(new Map(arranged.map((f, i) => [f, i])));

	const orderedFields = $derived.by(() => {
		const sorted = [...columnSpecs].sort((a, b) => {
			const ra = rankByField.get(a.field) ?? arranged.length + (specByField.get(a.field)?.index ?? 0);
			const rb = rankByField.get(b.field) ?? arranged.length + (specByField.get(b.field)?.index ?? 0);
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

	const pinCount = $derived.by(() => {
		let n = 0;
		for (const f of orderedFields) {
			if (pinnedSet.has(f)) n++;
			else break;
		}
		return n;
	});

	const explicitWidth = (field: string): number | undefined =>
		widths[field] ?? specByField.get(field)?.spec.width;

	const resolvedWidth = (field: string): number | undefined =>
		explicitWidth(field) ?? autoWidths[field];

	const hasActions = $derived(options.has_actions?.() ?? false);

	const locked = $derived(
		orderedFields.length > 0 &&
			orderedFields.every((f) => resolvedWidth(f) !== undefined) &&
			(!hasActions || actionsWidth !== null)
	);

	const totalWidth = $derived(
		orderedFields.reduce((sum, f) => sum + (resolvedWidth(f) ?? 0), 0) +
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

	const reorder = create_reorder({
		items: () => orderedFields,
		orientation: 'horizontal',
		disabled: () => resizingField !== null,
		ignore: 'button, a, input, [data-column-resize], [role="separator"]',
		can_drop: (from, to) => pinnedSet.has(from) === pinnedSet.has(to),
		label: (f) => specByField.get(f)?.spec.label ?? f,
		on_reorder: (_from, _to, next) => {
			arranged = [...next, ...hidden];
			persist();
		}
	});

	// Capture initial natural header widths once per unmeasured column so scrolling never shifts widths.
	$effect(() => {
		if (options.active?.() === false) return;
		const fields = orderedFields;
		const currentWidths = widths;
		const currentAuto = untrack(() => autoWidths);
		let nextAuto: Record<string, number> | null = null;
		for (const f of fields) {
			if (currentWidths[f] !== undefined || specByField.get(f)?.spec.width !== undefined) continue;
			if (currentAuto[f] !== undefined) continue;
			const el = headerEls.get(f);
			if (el === undefined) continue;
			const w = Math.ceil(el.getBoundingClientRect().width);
			if (w > 0) {
				nextAuto ??= { ...currentAuto };
				nextAuto[f] = Math.max(minWidth, w);
			}
		}
		if (nextAuto !== null) autoWidths = nextAuto;
		if (hasActions && untrack(() => actionsWidth) === null && actionsHeaderEl !== null) {
			const w = Math.ceil(actionsHeaderEl.getBoundingClientRect().width);
			if (w > 0) actionsWidth = Math.max(40, w);
		}
	});

	function header(field: string): Attachment<HTMLElement> {
		return (el) => {
			headerEls.set(field, el);
			const sync = () => {
				const w = Math.round(el.getBoundingClientRect().width);
				if (w > 0 && untrack(() => measured[field]) !== w) {
					measured = { ...untrack(() => measured), [field]: w };
				}
			};
			sync();
			const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
			ro?.observe(el);
			return () => {
				ro?.disconnect();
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
		pinned = pinnedSet.has(field) ? pinned.filter((x) => x !== field) : [...pinned, field];
		persist();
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
		get over() {
			return reorder.over;
		},
		is_pinned: (field: string) => pinnedSet.has(field),
		is_hidden: (field: string) => hiddenSet.has(field),
		is_resized: (field: string) => widths[field] !== undefined,
		width_of: explicitWidth,
		resolved_width: resolvedWidth,
		measured_width: (field: string) => resolvedWidth(field) ?? measured[field] ?? 120,
		left_of: (index: number) => leftOffsets[index] ?? 0,
		drop_edge: (field: string) => reorder.drop_edge(field),
		header_attrs: (field: string) => reorder.item_attrs(field),
		cell_drop_attrs: (field: string) => {
			const attrs = reorder.item_attrs(field);
			return {
				ondragover: attrs.ondragover,
				ondragleave: attrs.ondragleave,
				ondrop: attrs.ondrop
			};
		},
		move_by: (field: string, delta: number) => reorder.move_by(field, delta),
		set_width,
		reset_width,
		toggle_pin,
		toggle_hidden,
		set_size,
		set_resizing,
		header,
		actions_header
	};
}
