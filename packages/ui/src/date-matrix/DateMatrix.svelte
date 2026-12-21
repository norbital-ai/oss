<!--
@component
An Entity × Date operational spreadsheet matrix (rosters, pricing floor boards, capacity schedules) with 2D cell selection, drag-fill, Excel TSV copy/paste, per-cell validation, explicit/auto save modes, locks, grants, period navigation, Repeat previous, and mobile day-strip reflow.

Like every view it fills a bounded parent, and its grid scrolls inside its card, so the dates and the entities stay in view. Where nothing bounds it, the window does.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import { Effect, Predicate } from 'effect';
	import type { Json, UiContext } from '../client/contract.js';
	import type { ActionGrant } from '../kinds/context.js';

	/** One entity row in a `DateMatrix`. */
	export type DateMatrixRow = {
		/** Stable row identifier. */
		readonly id: string;
		/** Primary display label rendered in the sticky left column. */
		readonly label: string;
		/** Optional secondary line rendered beneath `label`. */
		readonly sublabel?: string;
	};
	/** One date column in a `DateMatrix`. */
	export type DateMatrixColumn = {
		/** Stable column identifier (typically an ISO date `YYYY-MM-DD`). */
		readonly id: string;
		/** Primary column header label (e.g. day of month). */
		readonly label: string;
		/** Optional secondary column header label (e.g. weekday). */
		readonly sublabel?: string;
		/** Whether this date falls on a weekend for subtle shading. */
		readonly weekend?: boolean;
		/** Whether this column represents today. */
		readonly today?: boolean;
		/** Whether this column is locked against edits. */
		readonly locked?: boolean;
		/** Tooltip reason shown when `locked` is `true`. */
		readonly lock_reason?: string;
	};
	/** One staged or committed cell change emitted by `DateMatrix`. */
	export type DateMatrixChange = {
		/** Entity row id. */
		readonly row: string;
		/** Date column id. */
		readonly column: string;
		/** New raw cell string value. */
		readonly value: string;
	};
	type DateMatrixSharedProps = {
		/** Optional heading shown at the top-left of the matrix toolbar. */
		readonly title?: string;
		/** Optional syntactic/semantic validator; returning a message marks the cell red and blocks Save. */
		readonly validate?: (rowId: string, colId: string, raw: string) => string | null;
		/** Optional per-cell lock reason (in addition to column `locked`); returning a reason locks the cell. */
		readonly cell_locked?: (rowId: string, colId: string) => string | null;
		/** Optional CSS class for rendering a value as a compact badge (e.g. shift codes). */
		readonly cell_badge?: (value: string) => string | null;
		/** Right-align values in tabular monospace and display numeric selection Sum in the footer. */
		readonly numeric?: boolean;
		/** How edits commit: `'explicit'` stages dirty cells until Save/⌘S (default); `'auto'` debounces saves. */
		readonly save_mode?: 'explicit' | 'auto';
		/** Debounce delay in ms when `save_mode="auto"`. Default 800. */
		readonly auto_save_ms?: number;
		/** Extra controls rendered at the right edge of the matrix header (e.g. month switcher). */
		readonly header_actions?: Snippet;
	};
	/** Callback-backed props for `DateMatrix`. */
	export type DateMatrixCallbackProps = DateMatrixSharedProps & {
		/** Absent in callback mode; omit to pass `rows`, `columns`, and `value` callbacks directly. */
		readonly of?: undefined;
		/** Entity rows on the vertical axis (sticky left column). */
		readonly rows: readonly DateMatrixRow[];
		/** Date columns on the horizontal axis. */
		readonly columns: readonly DateMatrixColumn[];
		/** Committed cell string value for `(rowId, colId)`. */
		readonly value: (rowId: string, colId: string) => string;
		/** Caller's write grant for this matrix (`'allow'` default). */
		readonly grant?: ActionGrant;
		/** Commit handler receiving the deduplicated batch of changed cells. */
		readonly on_save?: (
			changes: readonly DateMatrixChange[]
		) => Effect.Effect<unknown, Error> | Promise<unknown> | void;
		/** Optional provider returning previous-period cell values to stage when clicking `Repeat previous`. */
		readonly on_repeat_previous?: () =>
			| readonly DateMatrixChange[]
			| Promise<readonly DateMatrixChange[]>;
	};
	/** Model-bound props for `DateMatrix`, wired directly to Fuselage queries, grants, locks, and atomic writes. */
	export type DateMatrixModelProps = DateMatrixSharedProps & {
		/** The page context (`ctx`), passed whole. */
		readonly ctx: UiContext;
		/** Cell model name whose records occupy `(row_key, date)` cells. */
		readonly of: string;
		/** Entity model name rendered along the vertical axis. */
		readonly rows: string;
		/** Foreign-key field on `of` referencing the entity model `rows`. */
		readonly row_key: string;
		/** Date field (`YYYY-MM-DD`) on `of` placing each record into a date column. */
		readonly date: string;
		/** Value field on `of` read and edited in each matrix cell. */
		readonly value: string;
		/** Active calendar period span: `'week'` (7 days) or `'month'` (full calendar month). Default `'month'`. */
		readonly span?: 'week' | 'month';
		/** Initial anchor date (`YYYY-MM-DD`); defaults to the workspace clock's today. */
		readonly initial_date?: string;
		/** Optional additional `where` filter applied to cell records of `of`. */
		readonly where?: Json;
		/** Optional additional `where` filter applied to entity records of `rows`. */
		readonly row_where?: Json;
	};
	/** Props of the prebuilt `DateMatrix` operational grid primitive (callback mode or model-bound `of` mode). */
	export type DateMatrixProps = DateMatrixCallbackProps | DateMatrixModelProps;
</script>

<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import type { RowApproval } from '../client/contract.js';
	import { fuselage_of, optional_fuselage_of } from '../client/context.js';
	import { adjacentCell, editKey } from '../behaviors/matrix.js';
	import { async_action } from '../effect/index.js';
	import {
		create_cell_range,
		create_grid_focus,
		create_inline_edit,
		Debounced,
		format_shortcut,
		register_shortcut_scope,
		text_to_cells,
		watch,
		type GridCell
	} from '../behaviors/index.js';
	import { actOutcome, notify, outcomeText } from '../actions/outcome.js';
	import { approvalOf, approvalText, lockText } from '../approval/row.js';
	import { and } from '../filter/scope.js';
	import { pendingUnload } from '../form/unload.js';
	import { parse, problem, value_object, type Value } from '../kinds/kind.js';
	import { recordText } from '../kinds/record-text.js';
	import type { Row } from '../model/types.js';
	import { page_of, request_json } from '../read/request.js';
	import { mapped, queryState } from '../read/state.js';
	import { matchesLock } from '../record/lock.js';
	import { Button } from '../primitives/button/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import SteadyLabel from '../primitives/steady-label/steady-label.svelte';
	import { ui_text } from '../primitives/utils.js';
	import { fill, label } from '../text/messages.js';
	import { toast } from '../toast/toast.svelte.js';

	let props: DateMatrixProps = $props();
	const t = ui_text();

	const modelProps = $derived(props.of !== undefined ? props : null);
	const callbackProps = $derived(props.of === undefined ? props : null);

	const fuselage = $derived(modelProps !== null ? optional_fuselage_of(modelProps.ctx) : undefined);
	const catalog = $derived(modelProps?.ctx.ui.kinds.catalog ?? {});
	const locale = $derived(modelProps?.ctx.ui.kinds.locale ?? fuselage?.locale ?? 'en');
	const exposure = $derived(modelProps !== null ? catalog[modelProps.of] : undefined);
	const valueKind = $derived(modelProps !== null ? exposure?.fields[modelProps.value] : undefined);

	const title = $derived(props.title);
	const validate = $derived(props.validate);
	const cell_locked = $derived(props.cell_locked);
	const cell_badge = $derived(props.cell_badge);
	const numeric = $derived(
		props.numeric ??
			(valueKind !== undefined && ['int', 'number', 'decimal', 'money'].includes(valueKind.kind))
	);
	const save_mode = $derived(props.save_mode ?? 'explicit');
	const auto_save_ms = $derived(props.auto_save_ms ?? 800);
	const header_actions = $derived(props.header_actions);

	// ── ISO date arithmetic (UTC calendar dates so YYYY-MM-DD never shifts across zones) ──
	function parseIsoDate(iso: string): Date {
		const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
		if (m !== null) return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
		const now = new Date();
		return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
	}
	function formatIsoDate(d: Date): string {
		const y = String(d.getUTCFullYear()).padStart(4, '0');
		const m = String(d.getUTCMonth() + 1).padStart(2, '0');
		const day = String(d.getUTCDate()).padStart(2, '0');
		return `${y}-${m}-${day}`;
	}
	function addIsoDays(iso: string, delta: number): string {
		const d = parseIsoDate(iso);
		d.setUTCDate(d.getUTCDate() + delta);
		return formatIsoDate(d);
	}
	function startOfIsoWeek(iso: string): string {
		const d = parseIsoDate(iso);
		const dow = d.getUTCDay();
		const offset = (dow + 6) % 7;
		d.setUTCDate(d.getUTCDate() - offset);
		return formatIsoDate(d);
	}
	function startOfIsoMonth(iso: string): string {
		const d = parseIsoDate(iso);
		return formatIsoDate(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)));
	}
	function daysInIsoMonth(iso: string): number {
		const d = parseIsoDate(iso);
		return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
	}
	function shiftIsoPeriod(anchor: string, span: 'week' | 'month', delta: -1 | 1): string {
		if (span === 'week') return addIsoDays(anchor, delta * 7);
		const d = parseIsoDate(anchor);
		return formatIsoDate(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + delta, 1)));
	}

	const todayIso = $derived.by(() => {
		if (fuselage !== undefined) return fuselage.clock('day').today;
		return formatIsoDate(new Date());
	});

	let navigatedAnchor = $state<string | null>(null);
	watch(
		() => modelProps?.initial_date,
		() => {
			navigatedAnchor = null;
		}
	);
	const activeSpan = $derived<'week' | 'month'>(modelProps?.span ?? 'month');
	const activeAnchor = $derived(navigatedAnchor ?? modelProps?.initial_date ?? todayIso);

	const periodColumns = $derived.by((): readonly DateMatrixColumn[] => {
		if (modelProps === null) return [];
		const start = activeSpan === 'week' ? startOfIsoWeek(activeAnchor) : startOfIsoMonth(activeAnchor);
		const count = activeSpan === 'week' ? 7 : daysInIsoMonth(activeAnchor);
		const out: DateMatrixColumn[] = [];
		for (let i = 0; i < count; i++) {
			const iso = addIsoDays(start, i);
			const d = parseIsoDate(iso);
			const dow = d.getUTCDay();
			out.push({
				id: iso,
				label: String(d.getUTCDate()),
				sublabel: d.toLocaleDateString(locale, { weekday: 'short', timeZone: 'UTC' }),
				weekend: dow === 0 || dow === 6,
				today: iso === todayIso
			});
		}
		return out;
	});
	const periodStart = $derived(periodColumns[0]?.id ?? activeAnchor);
	const periodEnd = $derived(periodColumns.at(-1)?.id ?? activeAnchor);
	const periodLabel = $derived.by(() => {
		if (modelProps === null) return '';
		if (activeSpan === 'month') {
			return parseIsoDate(periodStart).toLocaleDateString(locale, {
				month: 'long',
				year: 'numeric',
				timeZone: 'UTC'
			});
		}
		const a = parseIsoDate(periodStart);
		const b = parseIsoDate(periodEnd);
		const year = b.getUTCFullYear() !== parseIsoDate(todayIso).getUTCFullYear() ? 'numeric' : undefined;
		return `${a.toLocaleDateString(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' })} – ${b.toLocaleDateString(locale, { month: 'short', day: 'numeric', year, timeZone: 'UTC' })}`;
	});

	function stepPeriod(delta: -1 | 1) {
		navigatedAnchor = shiftIsoPeriod(activeAnchor, activeSpan, delta);
		clearSelection();
	}
	function goToday() {
		navigatedAnchor = todayIso;
		clearSelection();
	}

	// ── Model-bound queries ──
	const entityQuery = $derived.by(() => {
		if (modelProps === null || fuselage === undefined) return null;
		const rowExp = catalog[modelProps.rows];
		const fields = rowExp !== undefined && rowExp.label.length > 0 ? [...new Set(rowExp.label)] : undefined;
		return queryState(
			mapped(
				fuselage.model_query(
					modelProps.rows,
					request_json({
						[modelProps.rows]: {
							...(modelProps.row_where === undefined ? {} : { where: modelProps.row_where }),
							...(fields === undefined ? {} : { fields }),
							limit: 500
						}
					}),
					'list'
				),
				(answer) => page_of(answer, modelProps.rows)
			)
		);
	});
	const cellQuery = $derived.by(() => {
		if (modelProps === null || fuselage === undefined) return null;
		const rangeWhere: Json = { [modelProps.date]: { gte: periodStart, lte: periodEnd } };
		const combined = and(modelProps.where, rangeWhere);
		return queryState(
			mapped(
				fuselage.model_query(
					modelProps.of,
					request_json({
						[modelProps.of]: {
							...(combined === undefined ? {} : { where: combined }),
							limit: 5000
						}
					}),
					'list'
				),
				(answer) => page_of(answer, modelProps.of)
			)
		);
	});

	function extractRowKey(raw: Value | undefined): string | null {
		if (typeof raw === 'string' && raw !== '') return raw;
		if (value_object(raw) && typeof raw['id'] === 'string' && raw['id'] !== '') return raw['id'];
		return null;
	}
	function extractDateKey(raw: Value | undefined): string | null {
		if (typeof raw === 'string' && raw.length >= 10) return raw.slice(0, 10);
		return null;
	}
	function rawStringFromValue(raw: Value | undefined): string {
		if (raw === null || raw === undefined) return '';
		if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
		return JSON.stringify(raw);
	}

	const keyOf = (rowId: string, colId: string) => `${rowId}\u0000${colId}`;

	const cellMap = $derived.by((): ReadonlyMap<string, Row> => {
		const map = new Map<string, Row>();
		if (modelProps === null || cellQuery === null || cellQuery.kind !== 'ready') return map;
		for (const row of cellQuery.value.rows) {
			const rk = extractRowKey(row[modelProps.row_key]);
			const dk = extractDateKey(row[modelProps.date]);
			if (rk !== null && dk !== null) map.set(keyOf(rk, dk), row);
		}
		return map;
	});

	const rows = $derived.by((): readonly DateMatrixRow[] => {
		if (callbackProps !== null) return callbackProps.rows;
		if (modelProps === null || entityQuery === null || entityQuery.kind !== 'ready') return [];
		const rowExp = catalog[modelProps.rows];
		return entityQuery.value.rows.map((row) => ({
			id: row.id,
			label: recordText(rowExp, row) || row.id
		}));
	});
	const columns = $derived<readonly DateMatrixColumn[]>(
		callbackProps !== null ? callbackProps.columns : periodColumns
	);

	// ── Grants & per-cell locks ──
	const updateGrant = $derived.by((): ActionGrant => {
		if (callbackProps !== null) return callbackProps.grant ?? 'allow';
		if (exposure === undefined) return 'unsupported';
		return exposure.grants?.update ?? (exposure.update !== undefined ? 'allow' : 'unsupported');
	});
	const createGrant = $derived.by((): ActionGrant => {
		if (callbackProps !== null) return callbackProps.grant ?? 'allow';
		if (exposure === undefined) return 'unsupported';
		return exposure.grants?.create ?? (exposure.create !== undefined ? 'allow' : 'unsupported');
	});
	const valueReadonly = $derived(
		modelProps !== null && exposure?.readonly_fields?.[modelProps.value] !== undefined
	);
	const valueColumnConditional = $derived(
		modelProps !== null &&
			(exposure?.grants?.conditional_columns?.includes(modelProps.value) ?? false)
	);
	const canUpdateExisting = $derived(
		callbackProps !== null
			? updateGrant === 'allow' || updateGrant === 'conditional'
			: !valueReadonly &&
				(updateGrant === 'allow' || updateGrant === 'conditional') &&
				(exposure?.update === undefined ||
					(modelProps !== null && exposure.update.columns.includes(modelProps.value)))
	);
	const canCreateNew = $derived(
		callbackProps !== null
			? createGrant === 'allow' || createGrant === 'conditional'
			: !valueReadonly &&
				(createGrant === 'allow' || createGrant === 'conditional') &&
				(exposure?.create === undefined ||
					(modelProps !== null && exposure.create.columns.includes(modelProps.value)))
	);
	const grant = $derived.by((): ActionGrant => {
		if (callbackProps !== null) return callbackProps.grant ?? 'allow';
		if (valueReadonly) return 'denied';
		if (canUpdateExisting || canCreateNew) {
			if (
				valueColumnConditional ||
				(!canUpdateExisting && createGrant === 'conditional') ||
				(!canCreateNew && updateGrant === 'conditional') ||
				(updateGrant === 'conditional' && createGrant === 'conditional')
			) {
				return 'conditional';
			}
			return 'allow';
		}
		if (updateGrant === 'denied' || createGrant === 'denied') return 'denied';
		return 'unsupported';
	});

	type DragMode = 'none' | 'range' | 'fill';
	let gridEl = $state<HTMLElement | null>(null);
	let activeCell = $state<GridCell | null>(null);
	/** The day the phone shows; until one is picked, today's when it is here. */
	let mobileDay = $state<string | null>(null);
	let dragMode = $state<DragMode>('none');
	let staged = $state<ReadonlyMap<string, string>>(new Map());
	let undoStack = $state<readonly ReadonlyMap<string, string>[]>([]);
	let cellErrors = $state<ReadonlyMap<string, string>>(new Map());
	let lastCopied: { readonly text: string; readonly osWritten: boolean } | null = null;

	const canWrite = $derived(grant === 'allow' || grant === 'conditional');
	const isConditional = $derived(grant === 'conditional');
	const isReadonlyTable = $derived(!canWrite);
	const canSave = $derived(modelProps !== null || callbackProps?.on_save !== undefined);
	const canRepeatPrevious = $derived(
		canWrite && (modelProps !== null || callbackProps?.on_repeat_previous !== undefined)
	);
	const stagedCount = $derived(staged.size);
	const errorCount = $derived(cellErrors.size);

	function committedValue(rowId: string, colId: string): string {
		if (callbackProps !== null) return callbackProps.value(rowId, colId);
		if (modelProps === null) return '';
		const row = cellMap.get(keyOf(rowId, colId));
		return row === undefined ? '' : rawStringFromValue(row[modelProps.value]);
	}
	function approvalAt(r: number, c: number): RowApproval | null {
		if (modelProps === null) return null;
		const row = rows[r];
		const col = columns[c];
		if (row === undefined || col === undefined) return null;
		const record = cellMap.get(keyOf(row.id, col.id));
		return record === undefined ? null : approvalOf(record);
	}
	function lockReasonAt(r: number, c: number): string | null {
		if (!canWrite) return grant === 'denied' ? t('no_grant') : t('readOnly');
		const row = rows[r];
		const col = columns[c];
		if (row === undefined || col === undefined) return t('unavailable');
		if (col.locked) return col.lock_reason ?? t('lockedPeriod');
		if (modelProps !== null) {
			const record = cellMap.get(keyOf(row.id, col.id));
			if (record !== undefined) {
				if (!canUpdateExisting) return updateGrant === 'denied' ? t('no_grant') : t('readOnly');
				const locks = exposure?.locks;
				if (locks !== undefined) {
					for (const lock of locks) {
						if (matchesLock(record, lock.where) && !(lock.except?.includes(modelProps.value) ?? false)) {
							return t('state_locked');
						}
					}
				}
				const held = approvalOf(record);
				if (held !== null && (held.pending_delete === true || held.status === 'Pending')) {
					return fuselage !== undefined ? lockText(fuselage, held) : t('under_approval');
				}
			} else if (!canCreateNew) {
				return createGrant === 'denied' ? t('no_grant') : t('readOnly');
			}
		}
		return cell_locked?.(row.id, col.id) ?? null;
	}
	function displayAt(r: number, c: number): string {
		const row = rows[r];
		const col = columns[c];
		if (row === undefined || col === undefined) return '';
		const k = keyOf(row.id, col.id);
		return staged.has(k) ? (staged.get(k) ?? '') : committedValue(row.id, col.id);
	}
	function isDirtyAt(r: number, c: number): boolean {
		const row = rows[r];
		const col = columns[c];
		return row !== undefined && col !== undefined && staged.has(keyOf(row.id, col.id));
	}
	function errorAt(r: number, c: number): string | null {
		const row = rows[r];
		const col = columns[c];
		return row !== undefined && col !== undefined ? (cellErrors.get(keyOf(row.id, col.id)) ?? null) : null;
	}
	function validateCell(rowId: string, colId: string, raw: string): string | null {
		const custom = validate?.(rowId, colId, raw) ?? null;
		if (custom !== null) return custom;
		if (modelProps !== null && valueKind !== undefined && raw !== '') {
			const parsed = parse(valueKind, raw, t);
			if ('error' in parsed) return parsed.error;
			return problem(valueKind, parsed.value, t);
		}
		return null;
	}
	function decodeCellValue(raw: string): Value {
		if (valueKind !== undefined) {
			const parsed = parse(valueKind, raw);
			return 'value' in parsed ? parsed.value : raw;
		}
		return raw === '' ? null : raw;
	}

	const cellRange = create_cell_range({
		rows: () => rows.length,
		cols: () => columns.length
	});
	const gridFocus = create_grid_focus({
		rows: () => rows.length,
		cols: () => columns.length,
		active: () => activeCell,
		on_move: (cell, { shift, from }) => {
			activeCell = cell;
			if (shift) {
				if (cellRange.range === null) cellRange.start(from ?? cell);
				cellRange.extend(cell);
			} else {
				cellRange.start(cell);
			}
		}
	});

	register_shortcut_scope('date-matrix', () => t('matrixShortcuts'), () => [
		{ keys: 'ArrowUp', label: t('matrixKeyMove') },
		{ keys: 'mod+c', label: t('matrixKeyCopy') },
		...(canWrite
			? [
					{ keys: 'Enter', label: t('matrixKeyEdit') },
					{ keys: 'mod+v', label: t('matrixKeyPaste') },
					{ keys: 'mod+d', label: t('matrixKeyFill') },
					{ keys: 'mod+z', label: t('matrixKeyUndo') },
					{ keys: 'mod+s', label: t('matrixKeySave') }
				]
			: []),
		{ keys: 'Escape', label: t('matrixKeyClear') }
	]);

	function stageBatch(
		edits: readonly { readonly row: number; readonly col: number; readonly raw: string }[],
		done?: 'matrixFilled' | 'matrixPasted' | 'matrixRepeated'
	): { readonly applied: number; readonly skipped: number; readonly invalid: number } {
		if (!canWrite || edits.length === 0) return { applied: 0, skipped: edits.length, invalid: 0 };
		const next = new Map(staged);
		const nextErrors = new Map(cellErrors);
		let applied = 0;
		let skipped = 0;
		let invalid = 0;
		let firstErr: string | null = null;
		for (const e of edits) {
			const row = rows[e.row];
			const col = columns[e.col];
			if (row === undefined || col === undefined) continue;
			if (lockReasonAt(e.row, e.col) !== null) {
				skipped++;
				continue;
			}
			const k = keyOf(row.id, col.id);
			const trimmed = e.raw.trim();
			const err = validateCell(row.id, col.id, trimmed);
			if (err !== null) {
				nextErrors.set(k, err);
				invalid++;
				if (firstErr === null) firstErr = err;
				continue;
			}
			nextErrors.delete(k);
			const base = committedValue(row.id, col.id);
			if (trimmed === base) next.delete(k);
			else next.set(k, trimmed);
			applied++;
		}
		cellErrors = nextErrors;
		if (applied > 0) {
			undoStack = [...undoStack.slice(-29), staged];
			staged = next;
		}
		if (applied === 0 && firstErr !== null) {
			toast.error(firstErr);
		} else if (done !== undefined && applied > 0) {
			const parts = [fill(t(done), { n: applied })];
			if (invalid > 0) parts.push(fill(t('matrixInvalid'), { n: invalid }));
			if (skipped > 0) parts.push(fill(t('matrixLocked'), { n: skipped }));
			parts.push(
				save_mode === 'auto'
					? t('matrixAutoSaving')
					: fill(t('matrixSaveHint'), { keys: format_shortcut('mod+s') })
			);
			toast.success(parts.join(' · '));
		}
		return { applied, skipped, invalid };
	}

	const inlineEdit = create_inline_edit({
		value: (key) => {
			const [rStr, cStr] = key.split(':');
			const r = Number(rStr);
			const c = Number(cStr);
			return Number.isFinite(r) && Number.isFinite(c) ? displayAt(r, c) : '';
		},
		commit: (key, draft) => {
			const [rStr, cStr] = key.split(':');
			const r = Number(rStr);
			const c = Number(cStr);
			if (!Number.isFinite(r) || !Number.isFinite(c)) return;
			if (draft.trim() === displayAt(r, c)) return;
			stageBatch([{ row: r, col: c, raw: draft }]);
		}
	});

	function beginEdit(r: number, c: number, initialChar?: string) {
		const lock = lockReasonAt(r, c);
		if (lock !== null) {
			toast.error(lock);
			return;
		}
		activeCell = { row: r, col: c };
		inlineEdit.begin(`${r}:${c}`, initialChar === undefined ? 'double-click' : 'imperative', initialChar);
	}

	function discardAll() {
		if (stagedCount === 0 && errorCount === 0) return;
		staged = new Map();
		undoStack = [];
		cellErrors = new Map();
		toast.success(t('matrixDiscarded'));
	}
	function undoLast() {
		const prev = undoStack.at(-1);
		if (prev === undefined) return;
		staged = prev;
		undoStack = undoStack.slice(0, -1);
	}

	const saveAction = async_action<readonly DateMatrixChange[], readonly DateMatrixChange[], Error>(
		(changes) => {
			if (modelProps !== null) {
				const client = fuselage_of(modelProps.ctx);
				const updates: Value[] = [];
				const creates: Value[] = [];
				for (const ch of changes) {
					const existing = cellMap.get(keyOf(ch.row, ch.column));
					const typedVal = decodeCellValue(ch.value);
					if (existing !== undefined) {
						const rev = existing['revision'];
						updates.push({
							target: { id: existing.id, ...(typeof rev === 'number' ? { revision: rev } : {}) },
							set: { [modelProps.value]: typedVal }
						});
					} else {
						creates.push({
							[modelProps.row_key]: ch.row,
							[modelProps.date]: ch.column,
							[modelProps.value]: typedVal
						});
					}
				}
				const acts: Record<string, Value> = {};
				if (updates.length > 0) acts[`${modelProps.of}.update`] = updates;
				if (creates.length > 0) acts[`${modelProps.of}.create`] = creates;
				if (Object.keys(acts).length === 0) return Effect.succeed(changes);
				return actOutcome(client.act(acts)).pipe(
					Effect.flatMap((outcome) => {
						if (outcome.kind === 'committed' || outcome.kind === 'pending_approval') {
							notify(client, outcome);
							return Effect.succeed(changes);
						}
						return Effect.fail(new Error(outcomeText(client, outcome)));
					}),
					Effect.mapError((err) => (err instanceof Error ? err : new Error(String(err))))
				);
			}
			const onSave = callbackProps?.on_save;
			if (onSave === undefined) return Effect.succeed(changes);
			const res = onSave(changes);
			if (Effect.isEffect(res)) return res.pipe(Effect.as(changes));
			if (res !== undefined && typeof res === 'object' && res !== null && 'then' in res) {
				return Effect.tryPromise({
					try: () => Promise.resolve(res),
					catch: (err) => (err instanceof Error ? err : new Error(String(err)))
				}).pipe(Effect.as(changes));
			}
			return Effect.succeed(changes);
		}
	);
	const saving = $derived(saveAction.phase.status === 'running');
	/** A write's conflict or unknown outcome in the kit's words; any other failure in its own. */
	const failureText = (error: Error): string => {
		const tag = Predicate.hasProperty(error, '_tag') ? error._tag : undefined;
		return tag === 'ActConflict' ? t('conflict') : tag === 'ActUnknown' ? t('unknown') : error.message;
	};
	watch(
		() => saveAction.phase,
		(phase) => {
			if (phase.status === 'succeeded') {
				const remaining = new Map(staged);
				for (const ch of phase.value) {
					const k = keyOf(ch.row, ch.column);
					if (remaining.get(k) === ch.value) remaining.delete(k);
				}
				staged = remaining;
				if (remaining.size === 0) undoStack = [];
				saveAction.reset();
			} else if (phase.status === 'failed') {
				toast.error(failureText(phase.error));
				saveAction.reset();
			}
		}
	);
	function saveAll() {
		if (saving || stagedCount === 0 || errorCount > 0 || !canSave) return;
		const changes: DateMatrixChange[] = [];
		for (const [k, val] of staged.entries()) {
			const sep = k.indexOf('\u0000');
			if (sep < 0) continue;
			changes.push({ row: k.slice(0, sep), column: k.slice(sep + 1), value: val });
		}
		if (changes.length === 0) return;
		saveAction.run(changes);
	}

	// ── Repeat previous period ──
	const repeatAction = async_action<void, readonly DateMatrixChange[], Error>(() => {
		if (modelProps !== null) {
			const client = fuselage_of(modelProps.ctx);
			const prevAnchor = shiftIsoPeriod(activeAnchor, activeSpan, -1);
			const prevStart =
				activeSpan === 'week' ? startOfIsoWeek(prevAnchor) : startOfIsoMonth(prevAnchor);
			const prevCount = activeSpan === 'week' ? 7 : daysInIsoMonth(prevAnchor);
			const prevEnd = addIsoDays(prevStart, prevCount - 1);
			const prevWhere = and(modelProps.where, {
				[modelProps.date]: { gte: prevStart, lte: prevEnd }
			});
			const ofModel = modelProps.of;
			const rowKeyField = modelProps.row_key;
			const dateField = modelProps.date;
			const valueField = modelProps.value;
			const spanKind = activeSpan;
			const curMonthPrefix = periodStart.slice(0, 7);
			return client
				.query(
					request_json({
						[ofModel]: {
							...(prevWhere === undefined ? {} : { where: prevWhere }),
							limit: 5000
						}
					})
				)
				.pipe(
					Effect.map((answer) => {
						const prevRows = page_of(answer, ofModel)?.rows ?? [];
						const mappedChanges: DateMatrixChange[] = [];
						for (const rec of prevRows) {
							const rk = extractRowKey(rec[rowKeyField]);
							const dk = extractDateKey(rec[dateField]);
							if (rk === null || dk === null) continue;
							const targetCol =
								spanKind === 'week' ? addIsoDays(dk, 7) : `${curMonthPrefix}-${dk.slice(8, 10)}`;
							mappedChanges.push({
								row: rk,
								column: targetCol,
								value: rawStringFromValue(rec[valueField])
							});
						}
						return mappedChanges;
					}),
					Effect.mapError((err) => (err instanceof Error ? err : new Error(String(err))))
				);
		}
		const provider = callbackProps?.on_repeat_previous;
		if (provider === undefined) return Effect.succeed([]);
		return Effect.tryPromise({
			try: () => Promise.resolve(provider()),
			catch: (err) => (err instanceof Error ? err : new Error(String(err)))
		});
	});
	const repeating = $derived(repeatAction.phase.status === 'running');
	watch(
		() => repeatAction.phase,
		(phase) => {
			if (phase.status === 'succeeded') {
				const rowIndex = new Map(rows.map((r, i) => [r.id, i]));
				const colIndex = new Map(columns.map((c, i) => [c.id, i]));
				const b = cellRange.bounds;
				const edits: { row: number; col: number; raw: string }[] = [];
				for (const ch of phase.value) {
					const r = rowIndex.get(ch.row);
					const c = colIndex.get(ch.column);
					if (r === undefined || c === undefined) continue;
					if (b !== null && (r < b.top || r > b.bottom || c < b.left || c > b.right)) continue;
					edits.push({ row: r, col: c, raw: ch.value });
				}
				if (edits.length === 0) {
					toast.info(t('matrixRepeatNone'));
				} else {
					stageBatch(edits, 'matrixRepeated');
				}
				repeatAction.reset();
			} else if (phase.status === 'failed') {
				toast.error(phase.error.message);
				repeatAction.reset();
			}
		}
	);
	function repeatPrevious() {
		if (!canRepeatPrevious || repeating) return;
		repeatAction.run(undefined);
	}

	const autoSavePending = new Debounced(
		() => (save_mode === 'auto' && !saving && stagedCount > 0 && errorCount === 0 ? staged : null),
		untrack(() => Math.max(150, auto_save_ms))
	);
	onDestroy(autoSavePending.cancel);
	watch(
		() => autoSavePending.current,
		(snap) => {
			if (save_mode === 'auto' && snap !== null && snap === staged && stagedCount > 0 && errorCount === 0 && !saving) {
				saveAll();
			}
		}
	);

	const rangeSummary = $derived.by(() => {
		const b = cellRange.bounds;
		if (b === null) return null;
		const rSpan = b.bottom - b.top + 1;
		const cSpan = b.right - b.left + 1;
		const count = rSpan * cSpan;
		let sum = 0;
		let nums = 0;
		let compatible = 0;
		let locked = 0;
		const anchorLocked = lockReasonAt(b.top, b.left) !== null;
		for (let r = b.top; r <= b.bottom; r++) {
			for (let c = b.left; c <= b.right; c++) {
				if (r !== b.top || c !== b.left) {
					if (lockReasonAt(r, c) !== null) locked++;
					else if (!anchorLocked) compatible++;
				}
				if (numeric) {
					const n = Number(displayAt(r, c).replace(/[^0-9.-]/g, ''));
					if (Number.isFinite(n) && displayAt(r, c).trim() !== '') {
						sum += n;
						nums++;
					}
				}
			}
		}
		return { count, rSpan, cSpan, sum: nums > 0 ? sum : null, compatible, locked, anchorLocked };
	});

	function fillFromTopLeft() {
		const b = cellRange.bounds;
		if (b === null || !canWrite || lockReasonAt(b.top, b.left) !== null) return;
		const src = displayAt(b.top, b.left);
		const edits: { row: number; col: number; raw: string }[] = [];
		for (let r = b.top; r <= b.bottom; r++) {
			for (let c = b.left; c <= b.right; c++) {
				if (r === b.top && c === b.left) continue;
				edits.push({ row: r, col: c, raw: src });
			}
		}
		stageBatch(edits, 'matrixFilled');
	}

	function startFillDrag(e: PointerEvent, cell: GridCell) {
		e.stopPropagation();
		e.preventDefault();
		dragMode = 'fill';
		const anchor =
			cellRange.bounds !== null ? { row: cellRange.bounds.top, col: cellRange.bounds.left } : cell;
		cellRange.start(anchor);
		cellRange.extend(cell);
		activeCell = anchor;
	}
	function finishPointerDrag() {
		if (dragMode === 'fill') {
			dragMode = 'none';
			fillFromTopLeft();
		} else if (dragMode === 'range') {
			dragMode = 'none';
		}
	}

	function selectedTsv(): string {
		return (
			cellRange.to_text((cell) => displayAt(cell.row, cell.col)) ||
			(activeCell !== null ? displayAt(activeCell.row, activeCell.col) : '')
		);
	}
	function copySelection() {
		const tsv = selectedTsv();
		if (tsv === '') return;
		lastCopied = { text: tsv, osWritten: false };
		const copied = fill(t('matrixCopied'), { n: rangeSummary?.count ?? 1 });
		const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
		if (typeof write === 'function') {
			void write.call(navigator.clipboard, tsv).then(
				() => {
					lastCopied = { text: tsv, osWritten: true };
					toast.success(copied);
				},
				() => toast.success(copied)
			);
			return;
		}
		toast.success(copied);
	}
	function handleCopy(e: ClipboardEvent) {
		if (inlineEdit.editing !== null) return;
		const tsv = selectedTsv();
		if (tsv === '') return;
		e.preventDefault();
		e.clipboardData?.setData('text/plain', tsv);
		lastCopied = { text: tsv, osWritten: e.clipboardData !== null };
		toast.success(fill(t('matrixCopied'), { n: rangeSummary?.count ?? 1 }));
	}
	function applyPasteText(raw: string) {
		const origin =
			cellRange.bounds !== null ? { row: cellRange.bounds.top, col: cellRange.bounds.left } : activeCell;
		if (origin === null || !canWrite || raw === '') return;
		const matrix = text_to_cells(raw);
		const mRows = matrix.length;
		const mCols = matrix.reduce((acc, rowVals) => Math.max(acc, rowVals.length), 0);
		if (mRows === 0 || mCols === 0) return;
		const b = cellRange.bounds;
		const selRows = b !== null ? b.bottom - b.top + 1 : 1;
		const selCols = b !== null ? b.right - b.left + 1 : 1;
		const tile =
			(mRows === 1 && mCols === 1) ||
			(selRows >= mRows && selCols >= mCols && (selRows > 1 || selCols > 1));
		const maxRows = Math.min(tile ? selRows : mRows, rows.length - origin.row);
		const maxCols = Math.min(tile ? selCols : mCols, columns.length - origin.col);
		const edits: { row: number; col: number; raw: string }[] = [];
		for (let dr = 0; dr < maxRows; dr++) {
			const srcRow = matrix[dr % mRows];
			if (srcRow === undefined || srcRow.length === 0) continue;
			for (let dc = 0; dc < maxCols; dc++) {
				const cellRaw = srcRow[dc % srcRow.length];
				if (cellRaw !== undefined) edits.push({ row: origin.row + dr, col: origin.col + dc, raw: cellRaw });
			}
		}
		const res = stageBatch(edits, 'matrixPasted');
		if (res.applied > 0 && maxRows > 0 && maxCols > 0) {
			cellRange.start(origin);
			cellRange.extend({ row: origin.row + maxRows - 1, col: origin.col + maxCols - 1 });
			activeCell = origin;
		}
	}
	function handlePaste(e: ClipboardEvent) {
		if (inlineEdit.editing !== null) return;
		const osRaw = e.clipboardData?.getData('text/plain') ?? '';
		const raw =
			lastCopied !== null && !lastCopied.osWritten
				? lastCopied.text
				: osRaw !== ''
					? osRaw
					: (lastCopied?.text ?? '');
		if (raw === '') return;
		e.preventDefault();
		applyPasteText(raw);
	}
	/** The phone's strip keeps the day it lists in view, whenever the strip itself comes to show. */
	const revealDay = (day: HTMLElement) => {
		const shown = new ResizeObserver(() => day.scrollIntoView({ block: 'nearest', inline: 'center' }));
		shown.observe(day);
		return () => shown.disconnect();
	};
	function clearSelection() {
		activeCell = null;
		cellRange.clear();
		inlineEdit.commit('focus-out');
	}
	function leaveGrid(event: PointerEvent | FocusEvent) {
		if (!gridEl || activeCell === null) return;
		const target = event.target;
		if (target instanceof Element && gridEl.contains(target) && target.closest('td[data-cell-row], [data-matrix-footer]')) return;
		clearSelection();
	}
</script>

<svelte:window
	onbeforeunload={pendingUnload(() => stagedCount > 0)}
	onpointerup={finishPointerDrag}
	onpointercancel={finishPointerDrag}
	onpointerdown={leaveGrid}
	onfocusin={leaveGrid}
/>

<section
	bind:this={gridEl}
	class="@container bg-card border-border flex h-full min-h-72 min-w-0 flex-1 flex-col overflow-hidden rounded-md border"
	data-view="date-matrix"
>
	{#if title || header_actions || isReadonlyTable || modelProps !== null}
		<header class="border-border flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
			<div class="flex min-w-0 items-center gap-2">
				{#if title}
					<h2 class="truncate text-sm font-semibold" data-view-title>{title}</h2>
				{/if}
				{#if modelProps !== null}
					<div class="flex items-center gap-0.5" data-matrix-nav>
						<Button
							variant="ghost"
							size="icon"
							class="size-7"
							aria-label={t('matrixPrevious')}
							data-matrix-prev
							onclick={() => stepPeriod(-1)}
						>
							<Glyph name="left" class="size-3.5" />
						</Button>
						<Button
							variant="ghost"
							class="h-7 px-2 text-xs"
							data-matrix-today
							onclick={goToday}
						>
							{t('today')}
						</Button>
						<Button
							variant="ghost"
							size="icon"
							class="size-7"
							aria-label={t('matrixNext')}
							data-matrix-next
							onclick={() => stepPeriod(1)}
						>
							<Glyph name="right" class="size-3.5" />
						</Button>
						<span class="text-foreground ml-1 text-xs font-medium select-none" data-matrix-period>
							{periodLabel}
						</span>
					</div>
				{/if}
				{#if isReadonlyTable}
					<span
						data-view-locked
						class="border-border bg-muted/50 text-muted-foreground inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium"
					>
						<Glyph name="lock" class="size-2.5 shrink-0" />
						<span>{t('readOnly')}</span>
					</span>
				{/if}
			</div>
			{#if header_actions}
				<div class="flex flex-wrap items-center gap-1.5">
					{@render header_actions()}
				</div>
			{/if}
		</header>
	{/if}

	<!-- Desktop Container (>= 640px): 2D Entity × Date Spreadsheet Grid -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="hidden max-h-[calc(100dvh-6rem)] min-h-0 flex-1 scroll-pt-12 scroll-pl-44 overflow-auto outline-none [overflow-anchor:none] @xl:block"
		data-matrix-scroll
		oncopy={handleCopy}
		onpaste={handlePaste}
		onkeydown={(e) => {
			if (e.defaultPrevented || e.isComposing || inlineEdit.editing !== null) return;
			if (e.key === 'Escape') {
				if (activeCell !== null || cellRange.range !== null) {
					e.preventDefault();
					clearSelection();
				}
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && rows.length > 0 && columns.length > 0) {
				e.preventDefault();
				cellRange.start({ row: 0, col: 0 });
				cellRange.extend({ row: rows.length - 1, col: columns.length - 1 });
				if (activeCell === null) activeCell = { row: 0, col: 0 };
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && !e.isTrusted) {
				e.preventDefault();
				copySelection();
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v' && !e.isTrusted && lastCopied !== null) {
				e.preventDefault();
				applyPasteText(lastCopied.text);
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && cellRange.bounds !== null) {
				e.preventDefault();
				fillFromTopLeft();
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && stagedCount > 0) {
				e.preventDefault();
				saveAll();
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey && undoStack.length > 0) {
				e.preventDefault();
				undoLast();
				return;
			}
			if (activeCell !== null) {
				if (e.key === 'Enter' || e.key === 'F2') {
					e.preventDefault();
					beginEdit(activeCell.row, activeCell.col);
					return;
				}
				if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
					e.preventDefault();
					beginEdit(activeCell.row, activeCell.col, e.key);
					return;
				}
				if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Tab'].includes(e.key)) {
					if (e.key === 'Tab') {
						const next = adjacentCell(activeCell, rows.length, columns.length, e.shiftKey);
						if (!next) return;
						e.preventDefault();
						gridFocus.focus(next);
					} else {
						gridFocus.grid_attrs().onkeydown(e);
						if (gridFocus.active !== null) activeCell = gridFocus.active;
					}
				}
			}
		}}
	>
		<table
			role="grid"
			class="min-w-full border-separate border-spacing-0 text-xs select-none [&_td]:h-9 [&_td]:border-b [&_td]:border-border/70 [&_tbody>tr:last-child>td]:border-b-0 [&_th]:border-b [&_th]:border-border"
		>
			<thead class="bg-surface-table-header sticky top-0 z-20">
				<tr>
					<th class="bg-surface-table-header sticky left-0 z-30 min-w-44 border-r px-3 py-1.5 text-left font-medium text-muted-foreground">
						{modelProps === null || fuselage === undefined ? t('matrixItem') : label(fuselage, modelProps.rows)}
					</th>
					{#each columns as col (col.id)}
						<th
							data-matrix-col={col.id}
							data-col-today={col.today || undefined}
							data-col-weekend={col.weekend || undefined}
							class={[
								'min-w-[4.5rem] px-2 py-1 text-center font-medium',
								col.locked
									? 'bg-[color-mix(in_oklab,var(--color-background)_62%,var(--color-surface-table-header))] text-muted-foreground/75'
									: col.today
										? 'bg-brand/10 text-brand-text'
										: col.weekend
											? 'bg-muted/35 text-muted-foreground/75'
											: 'text-muted-foreground'
							]}
							title={col.locked ? (col.lock_reason ?? t('lockedPeriod')) : undefined}
						>
							<div class="flex items-center justify-center gap-1">
								<span>{col.label}</span>
								{#if col.locked && !isReadonlyTable}
									<Glyph name="lock" class="size-2.5 opacity-60" />
								{/if}
							</div>
							{#if col.sublabel}
								<div class="text-tiny font-normal opacity-75">{col.sublabel}</div>
							{/if}
						</th>
					{/each}
				</tr>
			</thead>
			<tbody>
				{#each rows as row, r (row.id)}
					<tr class="group/row" data-matrix-row={row.id}>
						<td class="bg-card sticky left-0 z-10 border-r px-3 py-1">
							<div class="truncate text-[13px] font-medium">{row.label}</div>
							{#if row.sublabel}
								<div class="text-muted-foreground truncate text-micro">{row.sublabel}</div>
							{/if}
						</td>
						{#each columns as col, c (col.id)}
							{@const coord = { row: r, col: c }}
							{@const lockReason = lockReasonAt(r, c)}
							{@const isLocked = lockReason !== null}
							{@const heldApproval = approvalAt(r, c)}
							{@const isFocused = activeCell?.row === r && activeCell?.col === c}
							{@const bounds = cellRange.bounds}
							{@const inRange = cellRange.contains(coord)}
							{@const isMulti = inRange && rangeSummary !== null && rangeSummary.count > 1}
							{@const isAnchor = isMulti && bounds !== null && r === bounds.top && c === bounds.left}
							{@const isEditing = inlineEdit.is_editing(`${r}:${c}`)}
							{@const dirty = isDirtyAt(r, c)}
							{@const err = errorAt(r, c)}
							{@const val = displayAt(r, c)}
							{@const badgeClass = cell_badge?.(val) ?? null}
							{@const isFillCorner =
								canWrite &&
								(bounds !== null
									? r === bounds.bottom && c === bounds.right && lockReasonAt(bounds.top, bounds.left) === null
									: isFocused && !isLocked)}
							{@const shadows = [
								isMulti && bounds !== null && r === bounds.top ? 'inset 0 2px 0 0 var(--color-brand)' : '',
								isMulti && bounds !== null && r === bounds.bottom ? 'inset 0 -2px 0 0 var(--color-brand)' : '',
								isMulti && bounds !== null && c === bounds.left ? 'inset 2px 0 0 0 var(--color-brand)' : '',
								isMulti && bounds !== null && c === bounds.right ? 'inset -2px 0 0 0 var(--color-brand)' : ''
							]
								.filter(Boolean)
								.join(', ')}
							<td
								tabindex={isFocused || (activeCell === null && r === 0 && c === 0) ? 0 : -1}
								onfocus={() => {
									if (!isFocused) {
										activeCell = coord;
										cellRange.start(coord);
									}
								}}
								data-cell-row={r}
								data-cell-col={c}
								data-cell-focused={isFocused || undefined}
								data-cell-selected={inRange || undefined}
								data-cell-dirty={dirty || undefined}
								data-cell-error={err ?? undefined}
								data-cell-readonly={isLocked || undefined}
								data-cell-approval={heldApproval !== null ? heldApproval.status : undefined}
								data-cell-state={isMulti ? (isLocked ? 'locked' : 'compatible') : undefined}
								title={err !== null
									? `${t('invalid')}: ${err}`
									: heldApproval !== null && fuselage !== undefined
										? approvalText(fuselage, heldApproval)
										: (lockReason ?? undefined)}
								{@attach gridFocus.cell(coord)}
								onpointerdown={(e) => {
									if (e.button !== 0 || isEditing) return;
									e.preventDefault();
									activeCell = coord;
									cellRange.cell_attrs(coord).onpointerdown(e);
									e.currentTarget.focus({ preventScroll: true });
								}}
								onpointerenter={() => {
									if (cellRange.dragging || dragMode === 'fill') cellRange.extend(coord);
								}}
								onclick={(e) => {
									if (!isLocked && !isEditing && 'pointerType' in e && e.pointerType === 'touch') beginEdit(r, c);
								}}
								ondblclick={() => beginEdit(r, c)}
								class={[
									'relative px-2 py-0 outline-none pointer-coarse:h-11',
									numeric ? 'text-right font-mono tabular-nums' : 'text-center',
									isLocked ? 'cursor-default' : 'cursor-cell hover:bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]!',
									isLocked && err === null && 'bg-muted! text-muted-foreground',
									!isLocked && col.weekend && !inRange && !dirty && err === null && 'bg-muted/20',
									err !== null && 'bg-[color-mix(in_oklab,var(--color-destructive)_11%,var(--color-card))]! ring-destructive z-[2] ring-1 ring-inset',
									dirty && !inRange && err === null && 'bg-[color-mix(in_oklab,var(--color-warning)_10%,var(--color-card))]!',
									inRange &&
										!isLocked &&
										err === null &&
										(isAnchor
											? 'bg-[color-mix(in_oklab,var(--color-brand)_22%,var(--color-card))]!'
											: 'bg-[color-mix(in_oklab,var(--color-brand)_14%,var(--color-card))]!'),
									isFocused &&
										!isMulti &&
										(err !== null
											? 'ring-destructive z-[2] ring-2 ring-inset'
											: isLocked
												? 'ring-muted-foreground/45 z-[2] ring-2 ring-inset'
												: isConditional
													? 'z-[2] outline-2 -outline-offset-2 outline-dashed outline-brand'
													: 'ring-brand z-[2] ring-2 ring-inset')
								]}
								style={shadows ? `box-shadow:${shadows}` : undefined}
							>
								{#if isEditing}
									<span class="invisible" aria-hidden="true">{val || '—'}</span>
									<input
										{@attach inlineEdit.input}
										type="text"
										aria-label={`${row.label} · ${col.id}`}
										value={inlineEdit.draft}
										oninput={(e) => (inlineEdit.draft = e.currentTarget.value)}
										onkeydown={(e) => editKey(e, coord, rows.length, columns.length, inlineEdit, gridFocus)}
										onblur={() => inlineEdit.commit('focus-out')}
										class={[
											'absolute inset-0 size-full min-w-0 bg-transparent px-2 text-xs outline-none',
											numeric ? 'text-right font-mono tabular-nums' : 'text-center'
										]}
									/>
								{:else if badgeClass !== null}
									<span class={['inline-flex items-center rounded px-1.5 py-0.5 text-micro font-medium', badgeClass]}>
										{val}
									</span>
								{:else}
									<span class="truncate">{val || '—'}</span>
								{/if}
								{#if err !== null}
									<span
										data-error-mark
										class="border-t-destructive pointer-events-none absolute top-0 right-0 z-[2] size-0 border-t-[6px] border-l-[6px] border-l-transparent"
									></span>
								{:else if dirty}
									<span
										data-dirty-mark
										class="border-t-warning pointer-events-none absolute top-0 right-0 z-[2] size-0 border-t-[6px] border-l-[6px] border-l-transparent"
									></span>
								{:else if heldApproval !== null}
									<span
										data-approval-mark
										class="bg-warning pointer-events-none absolute top-1 right-1 z-[2] size-1.5 rounded-full"
									></span>
								{/if}
								{#if isFillCorner}
									<!-- svelte-ignore a11y_no_static_element_interactions -->
									<span
										data-fill-handle
										title={t('matrixDragFill')}
										class="bg-brand border-card absolute right-[-3px] bottom-[-3px] z-[4] size-2 cursor-crosshair rounded-[1px] border"
										onpointerdown={(e) => startFillDrag(e, coord)}
									></span>
								{/if}
							</td>
						{/each}
					</tr>
				{/each}
			</tbody>
		</table>
	</div>

	<!-- Mobile Container (< 640px): Day-strip switcher over entity list -->
	<div class="flex max-h-[calc(100dvh-6rem)] min-h-0 flex-1 flex-col gap-1 px-2 py-1 @xl:hidden" data-matrix-mobile>
		{#if columns.length > 0}
			{@const picked = columns.findIndex((col) => col.id === mobileDay)}
			{@const safeIndex = Math.max(0, picked === -1 ? columns.findIndex((col) => col.today) : picked)}
			{@const activeCol = columns[safeIndex]}
			<div class="flex shrink-0 snap-x snap-proximity gap-1 overflow-x-auto pb-1 [&>button]:snap-center">
				{#each columns as col, ci (col.id)}
					<button
						type="button"
						aria-pressed={ci === safeIndex}
						{@attach ci === safeIndex ? revealDay : undefined}
						onclick={() => (mobileDay = col.id)}
						class={[
							'relative isolate flex shrink-0 flex-col items-center justify-center rounded-control px-2.5 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring',
							ci === safeIndex
								? 'text-brand-text font-medium before:absolute before:inset-x-0 before:inset-y-1 before:-z-10 before:rounded-control before:bg-brand/10'
								: 'text-muted-foreground'
						]}
					>
						<span>{col.label}</span>
						{#if col.sublabel}<span class="text-tiny opacity-75">{col.sublabel}</span>{/if}
					</button>
				{/each}
			</div>
			{#if activeCol !== undefined}
				<div class="divide-border-subtle min-h-0 divide-y overflow-y-auto" data-matrix-scroll>
					{#each rows as row, r (row.id)}
						{@const lock = lockReasonAt(r, safeIndex)}
						{@const err = errorAt(r, safeIndex)}
						{@const val = displayAt(r, safeIndex)}
						<div class="flex min-h-9 items-center justify-between gap-2 ps-2 pointer-coarse:min-h-11">
							<div class="min-w-0">
								<div class="truncate text-sm font-medium">{row.label}</div>
								{#if row.sublabel}<div class="text-muted-foreground truncate text-xs">{row.sublabel}</div>{/if}
							</div>
							{#if lock !== null}
								<span class="bg-muted text-muted-foreground inline-flex min-h-9 w-24 shrink-0 items-center justify-end gap-1 truncate px-2 text-xs pointer-coarse:min-h-11">
									<Glyph name="lock" class="size-3" />
									{val || '—'}
								</span>
							{:else}
								<input
									type="text"
									aria-label={`${row.label} · ${activeCol.id}`}
									value={val}
									aria-invalid={err !== null ? 'true' : undefined}
									onchange={(e) => stageBatch([{ row: r, col: safeIndex, raw: e.currentTarget.value }])}
									onkeydown={(e) => {
										if (e.isComposing || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
										const input = e.currentTarget;
										if (e.key === 'Escape') {
											e.preventDefault();
											e.stopPropagation();
											input.value = val;
											input.select();
											return;
										}
										if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
										e.preventDefault();
										const reverse = e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey);
										const fields = [...(input.closest('[data-matrix-scroll]')?.querySelectorAll('input') ?? [])];
										const next = fields[fields.indexOf(input) + (reverse ? -1 : 1)];
										if (next) {
											next.focus();
											next.select();
										} else if (e.key === 'Enter') input.blur();
									}}
									class={[
										'h-9 w-24 shrink-0 bg-transparent px-2 text-xs outline-none focus:ring-2 focus:ring-inset focus:ring-ring',
										err !== null && 'text-destructive ring-1 ring-destructive ring-inset',
										numeric && 'text-right font-mono tabular-nums'
									]}
								/>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		{/if}
	</div>

	<footer
		class="text-muted-foreground border-border flex flex-wrap items-center justify-between gap-2 border-t px-3 py-1.5 text-xs"
		data-matrix-footer
	>
		<div class="flex flex-wrap items-center gap-2">
			{#if rangeSummary !== null}
				<span class="text-foreground font-medium tabular-nums">
					{fill(t('matrixRange'), { rows: rangeSummary.rSpan, columns: rangeSummary.cSpan })}
				</span>
				{#if rangeSummary.sum !== null}
					<span class="font-mono tabular-nums">
						· {fill(t('matrixSum'), { n: rangeSummary.sum.toLocaleString(locale) })}
					</span>
				{/if}
				{#if rangeSummary.compatible > 0 && canWrite}
					<Button variant="outline" class="h-6 px-2 text-xs" onclick={fillFromTopLeft}>
						{fill(t('matrixFill'), { n: rangeSummary.compatible, keys: format_shortcut('mod+d') })}
					</Button>
				{/if}
				{#if rangeSummary.locked > 0}
					<span class="inline-flex items-center gap-1 text-micro tabular-nums">
						<Glyph name="lock" class="size-2.5 opacity-70" />
						{fill(t('matrixLocked'), { n: rangeSummary.locked })}
					</span>
				{/if}
				<Button variant="outline" class="h-6 gap-1 px-2 text-xs" onclick={copySelection}>
					<Glyph name="copy" class="size-3" />{t('copy')}
				</Button>
			{:else}
				<span class="tabular-nums">
					{fill(t('matrixSize'), { rows: rows.length, dates: columns.length })}
				</span>
			{/if}
			{#if canRepeatPrevious}
				<Button
					variant="ghost"
					class="text-muted-foreground hover:text-foreground h-6 gap-1 px-2 text-xs"
					disabled={repeating}
					data-matrix-repeat
					onclick={repeatPrevious}
				>
					<Glyph name="rotateCcw" class="size-3" />
					{repeating ? t('matrixRepeating') : t('matrixRepeat')}
				</Button>
			{/if}
		</div>
		{#if stagedCount > 0 || errorCount > 0}
			<div class="flex flex-wrap items-center gap-1.5" data-dirty-bar>
				{#if errorCount > 0}
					<span class="text-destructive inline-flex items-center gap-1 font-medium tabular-nums" data-cell-error-count>
						<span class="bg-destructive size-1.5 rounded-full"></span>
						{fill(t('matrixInvalid'), { n: errorCount })}
					</span>
				{/if}
				{#if stagedCount > 0}
					<span class="text-warning inline-flex items-center gap-1 font-medium tabular-nums" data-dirty-count>
						<span class="bg-warning size-1.5 rounded-full"></span>
						{fill(t('matrixUnsaved'), { n: stagedCount })}
						{#if save_mode === 'auto' && !saving}· {t('matrixAutoSaving')}{/if}
					</span>
				{/if}
				{#if undoStack.length > 0}
					<Button variant="ghost" class="h-6 px-1.5 text-xs" data-dirty-undo onclick={undoLast}>{t('undo')}</Button>
				{/if}
				<Button variant="ghost" class="h-6 px-1.5 text-xs" data-dirty-discard disabled={saving} onclick={discardAll}>
					{t('discard')}
				</Button>
				{#if save_mode === 'explicit' && stagedCount > 0 && canSave}
					{@const idleSave = isConditional ? t('requestApproval') : t('save')}
					{@const pendingSave = t('saving')}
					<Button
						variant="default"
						class={['h-6 px-2.5 text-xs', isConditional && 'border border-dashed']}
						disabled={saving || errorCount > 0}
						data-dirty-save
						onclick={saveAll}
					>
						<SteadyLabel text={saving ? pendingSave : idleSave} other={saving ? idleSave : pendingSave} />
					</Button>
				{/if}
			</div>
		{/if}
	</footer>
</section>
