<!--
@component
An Entity × Date operational spreadsheet matrix (rosters, pricing floor boards, capacity schedules) with 2D cell selection, drag-fill, Excel TSV copy/paste, per-cell validation, explicit/auto save modes, locks, grants, and mobile day-strip reflow.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import { Effect } from 'effect';
	import type { ActionGrant } from '../kinds/context.js';

	/** One entity row in a `DateMatrix`. */
	export type DateMatrixRow = {
		readonly id: string;
		readonly label: string;
		readonly sublabel?: string;
	};
	/** One date column in a `DateMatrix`. */
	export type DateMatrixColumn = {
		readonly id: string;
		readonly label: string;
		readonly sublabel?: string;
		readonly weekend?: boolean;
		readonly today?: boolean;
		readonly locked?: boolean;
		readonly lock_reason?: string;
	};
	/** One staged or committed cell change emitted by `DateMatrix`. */
	export type DateMatrixChange = {
		readonly row: string;
		readonly column: string;
		readonly value: string;
	};
	/** Props of the prebuilt `DateMatrix` operational grid primitive. */
	export type DateMatrixProps = {
		/** Optional heading shown at the top-left of the matrix toolbar. */
		title?: string;
		/** Entity rows on the vertical axis (sticky left column). */
		rows: readonly DateMatrixRow[];
		/** Date columns on the horizontal axis. */
		columns: readonly DateMatrixColumn[];
		/** Committed cell string value for `(rowId, colId)`. */
		value: (rowId: string, colId: string) => string;
		/** Optional syntactic/semantic validator; returning a message marks the cell red and blocks Save. */
		validate?: (rowId: string, colId: string, raw: string) => string | null;
		/** Optional per-cell lock reason (in addition to column `locked`); returning a reason locks the cell. */
		cell_locked?: (rowId: string, colId: string) => string | null;
		/** Optional CSS class for rendering a value as a compact badge (e.g. shift codes). */
		cell_badge?: (value: string) => string | null;
		/** Right-align values in tabular monospace and display numeric selection Sum in the footer. */
		numeric?: boolean;
		/** Caller's write grant for this matrix (`'allow'` default). */
		grant?: ActionGrant;
		/** How edits commit: `'explicit'` stages dirty cells until Save/⌘S (default); `'auto'` debounces saves. */
		save_mode?: 'explicit' | 'auto';
		/** Debounce delay in ms when `save_mode="auto"`. Default 800. */
		auto_save_ms?: number;
		/** Commit handler receiving the deduplicated batch of changed cells. */
		on_save?: (changes: readonly DateMatrixChange[]) => Effect.Effect<unknown, Error> | Promise<unknown> | void;
		/** Extra controls rendered at the right edge of the matrix header (e.g. month switcher). */
		header_actions?: Snippet;
	};
</script>

<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { async_action } from '../effect/index.js';
	import {
		create_cell_range,
		create_grid_focus,
		create_inline_edit,
		Debounced,
		text_to_cells,
		watch,
		type GridCell
	} from '../behaviors/index.js';
	import { Button } from '../primitives/button/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { toast } from '../toast/toast.svelte.js';

	let {
		title,
		rows,
		columns,
		value,
		validate,
		cell_locked,
		cell_badge,
		numeric = false,
		grant = 'allow',
		save_mode = 'explicit',
		auto_save_ms = 800,
		on_save,
		header_actions
	}: DateMatrixProps = $props();

	type DragMode = 'none' | 'range' | 'fill';
	let gridEl = $state<HTMLElement | null>(null);
	let activeCell = $state<GridCell | null>(null);
	let mobileColIndex = $state(0);
	let dragMode = $state<DragMode>('none');
	let staged = $state<ReadonlyMap<string, string>>(new Map());
	let undoStack = $state<readonly ReadonlyMap<string, string>[]>([]);
	let cellErrors = $state<ReadonlyMap<string, string>>(new Map());
	let lastCopied: { readonly text: string; readonly osWritten: boolean } | null = null;

	const keyOf = (rowId: string, colId: string) => `${rowId}\u0000${colId}`;
	const canWrite = $derived(grant === 'allow' || grant === 'conditional');
	const isConditional = $derived(grant === 'conditional');
	const isReadonlyTable = $derived(!canWrite);
	const stagedCount = $derived(staged.size);
	const errorCount = $derived(cellErrors.size);

	function lockReasonAt(r: number, c: number): string | null {
		if (!canWrite) return grant === 'denied' ? 'No edit permission' : 'Read-only';
		const row = rows[r];
		const col = columns[c];
		if (row === undefined || col === undefined) return 'Unavailable';
		if (col.locked) return col.lock_reason ?? 'Locked period';
		return cell_locked?.(row.id, col.id) ?? null;
	}
	function displayAt(r: number, c: number): string {
		const row = rows[r];
		const col = columns[c];
		if (row === undefined || col === undefined) return '';
		const k = keyOf(row.id, col.id);
		return staged.has(k) ? (staged.get(k) ?? '') : value(row.id, col.id);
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

	const cellRange = create_cell_range({
		rows: () => rows.length,
		cols: () => columns.length
	});
	const gridFocus = create_grid_focus({
		rows: () => rows.length,
		cols: () => columns.length,
		active: () => activeCell,
		on_move: (cell, { shift }) => {
			activeCell = cell;
			if (shift) {
				if (cellRange.range === null) cellRange.start(cell);
				cellRange.extend(cell);
			} else {
				cellRange.start(cell);
			}
		}
	});

	function stageBatch(
		edits: readonly { readonly row: number; readonly col: number; readonly raw: string }[],
		label?: string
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
			const err = validate?.(row.id, col.id, trimmed) ?? null;
			if (err !== null) {
				nextErrors.set(k, err);
				invalid++;
				if (firstErr === null) firstErr = err;
				continue;
			}
			nextErrors.delete(k);
			const base = value(row.id, col.id);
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
		} else if (label !== undefined && applied > 0) {
			const parts: string[] = [];
			if (invalid > 0) parts.push(`${invalid} invalid`);
			if (skipped > 0) parts.push(`${skipped} locked`);
			const suffix = parts.length > 0 ? ` (${parts.join(', ')})` : '';
			const tail = save_mode === 'auto' ? ' · Auto-saving…' : ' · Save or ⌘S';
			toast.success(`${label} ${applied} cell${applied === 1 ? '' : 's'}${suffix}${tail}`);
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
		toast.success('Discarded unsaved changes');
	}
	function undoLast() {
		const prev = undoStack.at(-1);
		if (prev === undefined) return;
		staged = prev;
		undoStack = undoStack.slice(0, -1);
	}
	const saveAction = async_action<readonly DateMatrixChange[], readonly DateMatrixChange[], Error>(
		(changes) => {
			if (on_save === undefined) return Effect.succeed(changes);
			const res = on_save(changes);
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
				toast.error(phase.error.message);
				saveAction.reset();
			}
		}
	);
	function saveAll() {
		if (saving || stagedCount === 0 || errorCount > 0 || on_save === undefined) return;
		const changes: DateMatrixChange[] = [];
		for (const [k, val] of staged.entries()) {
			const sep = k.indexOf('\u0000');
			if (sep < 0) continue;
			changes.push({ row: k.slice(0, sep), column: k.slice(sep + 1), value: val });
		}
		if (changes.length === 0) return;
		saveAction.run(changes);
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
		stageBatch(edits, 'Filled');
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
		return cellRange.to_text((cell) => displayAt(cell.row, cell.col)) ||
			(activeCell !== null ? displayAt(activeCell.row, activeCell.col) : '');
	}
	function copySelection() {
		const tsv = selectedTsv();
		if (tsv === '') return;
		lastCopied = { text: tsv, osWritten: false };
		const b = cellRange.bounds;
		const n = b === null ? 1 : (b.bottom - b.top + 1) * (b.right - b.left + 1);
		const msg = n === 1 ? 'Copied cell' : `Copied ${n} cells`;
		const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
		if (typeof write === 'function') {
			void write.call(navigator.clipboard, tsv).then(
				() => {
					lastCopied = { text: tsv, osWritten: true };
					toast.success(msg);
				},
				() => toast.success(msg)
			);
			return;
		}
		toast.success(msg);
	}
	function handleCopy(e: ClipboardEvent) {
		if (inlineEdit.editing !== null) return;
		const tsv = selectedTsv();
		if (tsv === '') return;
		e.preventDefault();
		e.clipboardData?.setData('text/plain', tsv);
		lastCopied = { text: tsv, osWritten: e.clipboardData !== null };
		const b = cellRange.bounds;
		const n = b === null ? 1 : (b.bottom - b.top + 1) * (b.right - b.left + 1);
		toast.success(n === 1 ? 'Copied cell' : `Copied ${n} cells`);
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
		const res = stageBatch(edits, 'Pasted');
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
	function clearSelection() {
		activeCell = null;
		cellRange.clear();
		inlineEdit.cancel();
	}
</script>

<svelte:window
	onpointerup={finishPointerDrag}
	onpointercancel={finishPointerDrag}
	onpointerdown={(e) => {
		if (activeCell === null && cellRange.range === null) return;
		const target = e.target instanceof Element ? e.target : null;
		if (
			target !== null &&
			gridEl !== null &&
			gridEl.contains(target) &&
			(target.closest('tbody td[data-cell-row]') !== null ||
				target.closest('[data-matrix-footer]') !== null)
		) {
			return;
		}
		clearSelection();
	}}
/>

<section
	bind:this={gridEl}
	class="@container bg-card border-border flex min-w-0 flex-col overflow-hidden rounded-md border"
	data-view="date-matrix"
>
	{#if title || header_actions || isReadonlyTable}
		<header class="border-border flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
			<div class="flex min-w-0 items-center gap-2">
				{#if title}
					<h2 class="truncate text-sm font-semibold" data-view-title>{title}</h2>
				{/if}
				{#if isReadonlyTable}
					<span
						data-view-locked
						class="border-border bg-muted/50 text-muted-foreground inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
					>
						<Glyph name="lock" class="size-2.5 shrink-0" />
						<span>Read-only</span>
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
		class="hidden overflow-x-auto outline-none @xl:block"
		oncopy={handleCopy}
		onpaste={handlePaste}
		onkeydown={(e) => {
			if (inlineEdit.editing !== null) return;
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
				if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'].includes(e.key)) {
					if (e.key === 'Tab') {
						e.preventDefault();
						const nextCol = e.shiftKey
							? Math.max(0, activeCell.col - 1)
							: Math.min(columns.length - 1, activeCell.col + 1);
						const next = { row: activeCell.row, col: nextCol };
						activeCell = next;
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
						Entity
					</th>
					{#each columns as col (col.id)}
						<th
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
							title={col.locked ? (col.lock_reason ?? 'Locked period') : undefined}
						>
							<div class="flex items-center justify-center gap-1">
								<span>{col.label}</span>
								{#if col.locked && !isReadonlyTable}
									<Glyph name="lock" class="size-2.5 opacity-60" />
								{/if}
							</div>
							{#if col.sublabel}
								<div class="text-[10px] font-normal opacity-75">{col.sublabel}</div>
							{/if}
						</th>
					{/each}
				</tr>
			</thead>
			<tbody>
				{#each rows as row, r (row.id)}
					<tr class="group/row">
						<td class="bg-card sticky left-0 z-10 border-r px-3 py-1">
							<div class="truncate text-[13px] font-medium">{row.label}</div>
							{#if row.sublabel}
								<div class="text-muted-foreground truncate text-[11px]">{row.sublabel}</div>
							{/if}
						</td>
						{#each columns as col, c (col.id)}
							{@const coord = { row: r, col: c }}
							{@const lockReason = lockReasonAt(r, c)}
							{@const isLocked = lockReason !== null}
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
								inRange && bounds !== null && r === bounds.top ? 'inset 0 2px 0 0 var(--color-brand)' : '',
								inRange && bounds !== null && r === bounds.bottom ? 'inset 0 -2px 0 0 var(--color-brand)' : '',
								inRange && bounds !== null && c === bounds.left ? 'inset 2px 0 0 0 var(--color-brand)' : '',
								inRange && bounds !== null && c === bounds.right ? 'inset -2px 0 0 0 var(--color-brand)' : ''
							]
								.filter(Boolean)
								.join(', ')}
							<td
								tabindex={isFocused ? 0 : -1}
								data-cell-row={r}
								data-cell-col={c}
								data-cell-focused={isFocused || undefined}
								data-cell-selected={inRange || undefined}
								data-cell-dirty={dirty || undefined}
								data-cell-error={err ?? undefined}
								data-cell-readonly={isLocked || undefined}
								data-cell-state={isMulti ? (isLocked ? 'locked' : 'compatible') : undefined}
								title={err !== null ? `Invalid: ${err}` : lockReason ?? undefined}
								{@attach gridFocus.cell(coord)}
								onpointerdown={(e) => {
									if (e.button !== 0 || isEditing) return;
									e.preventDefault();
									e.currentTarget.focus({ preventScroll: true });
									activeCell = coord;
									cellRange.cell_attrs(coord).onpointerdown(e);
								}}
								onpointerenter={() => {
									if (cellRange.dragging || dragMode === 'fill') cellRange.extend(coord);
								}}
								ondblclick={() => beginEdit(r, c)}
								class={[
									'relative px-2 py-0 outline-none transition-colors',
									numeric ? 'text-right font-mono tabular-nums' : 'text-center',
									isLocked ? 'cursor-default' : 'cursor-cell hover:bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]!',
									isLocked && err === null && 'bg-[color-mix(in_oklab,var(--color-background)_58%,var(--color-card))]! text-muted-foreground/65',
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
									<input
										{@attach inlineEdit.input}
										type="text"
										value={inlineEdit.draft}
										oninput={(e) => (inlineEdit.draft = e.currentTarget.value)}
										onkeydown={(e) => {
											if (e.key === 'Enter') {
												e.preventDefault();
												inlineEdit.commit('enter-key');
												const next = { row: Math.min(rows.length - 1, r + 1), col: c };
												activeCell = next;
												gridFocus.focus(next);
											} else if (e.key === 'Tab') {
												e.preventDefault();
												inlineEdit.commit('tab-key');
												const nextCol = e.shiftKey
													? Math.max(0, c - 1)
													: Math.min(columns.length - 1, c + 1);
												const next = { row: r, col: nextCol };
												activeCell = next;
												gridFocus.focus(next);
											} else if (e.key === 'Escape') {
												e.preventDefault();
												inlineEdit.cancel('escape-key');
											}
										}}
										onblur={() => inlineEdit.commit('focus-out')}
										class={[
											'bg-background border-brand h-7 w-full rounded-sm border px-1 text-xs outline-none',
											numeric ? 'text-right font-mono tabular-nums' : 'text-center'
										]}
									/>
								{:else if badgeClass !== null}
									<span class={['inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium', badgeClass]}>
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
								{/if}
								{#if isFillCorner}
									<!-- svelte-ignore a11y_no_static_element_interactions -->
									<span
										data-fill-handle
										title="Drag to expand and fill from top-left"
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
	<div class="flex flex-col gap-2 p-2.5 @xl:hidden" data-matrix-mobile>
		{#if columns.length > 0}
			{@const safeIndex = Math.min(mobileColIndex, columns.length - 1)}
			{@const activeCol = columns[safeIndex]}
			<div class="flex gap-1 overflow-x-auto pb-1">
				{#each columns as col, ci (col.id)}
					<button
						type="button"
						onclick={() => (mobileColIndex = ci)}
						class={[
							'flex shrink-0 flex-col items-center rounded-md border px-2.5 py-1 text-xs transition-colors',
							ci === safeIndex
								? 'border-brand bg-brand/10 text-brand-text font-medium'
								: 'border-border text-muted-foreground'
						]}
					>
						<span>{col.label}</span>
						{#if col.sublabel}<span class="text-[10px] opacity-75">{col.sublabel}</span>{/if}
					</button>
				{/each}
			</div>
			{#if activeCol !== undefined}
				<div class="divide-border divide-y rounded-md border">
					{#each rows as row, r (row.id)}
						{@const lock = lockReasonAt(r, safeIndex)}
						{@const err = errorAt(r, safeIndex)}
						{@const val = displayAt(r, safeIndex)}
						<div class="flex items-center justify-between gap-3 px-3 py-2">
							<div class="min-w-0">
								<div class="truncate text-sm font-medium">{row.label}</div>
								{#if row.sublabel}<div class="text-muted-foreground truncate text-xs">{row.sublabel}</div>{/if}
							</div>
							{#if lock !== null}
								<span class="text-muted-foreground inline-flex items-center gap-1 text-xs">
									<Glyph name="lock" class="size-3" />
									{val || '—'}
								</span>
							{:else}
								<input
									type="text"
									value={val}
									aria-invalid={err !== null ? 'true' : undefined}
									onchange={(e) => stageBatch([{ row: r, col: safeIndex, raw: e.currentTarget.value }])}
									class={[
										'bg-background h-8 w-24 rounded-sm border px-2 text-xs outline-none',
										err !== null ? 'border-destructive text-destructive' : 'border-input',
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
					{rangeSummary.count === 1 ? '1 cell' : `${rangeSummary.rSpan}×${rangeSummary.cSpan} matrix`}
				</span>
				{#if rangeSummary.sum !== null}
					<span class="font-mono tabular-nums">· Sum {rangeSummary.sum.toLocaleString()}</span>
				{/if}
				{#if rangeSummary.compatible > 0 && canWrite}
					<Button variant="outline" class="h-6 px-2 text-xs" onclick={fillFromTopLeft}>
						Fill {rangeSummary.compatible} (⌘D)
					</Button>
				{/if}
				{#if rangeSummary.locked > 0}
					<span class="inline-flex items-center gap-1 text-[11px] tabular-nums">
						<Glyph name="lock" class="size-2.5 opacity-70" />
						{rangeSummary.locked} locked
					</span>
				{/if}
				<Button variant="outline" class="h-6 gap-1 px-2 text-xs" onclick={copySelection}>
					<Glyph name="copy" class="size-3" />Copy
				</Button>
			{:else}
				<span class="tabular-nums">{rows.length} rows × {columns.length} dates</span>
			{/if}
		</div>
		{#if stagedCount > 0 || errorCount > 0}
			<div class="flex flex-wrap items-center gap-1.5" data-dirty-bar>
				{#if errorCount > 0}
					<span class="text-destructive inline-flex items-center gap-1 font-medium tabular-nums" data-cell-error-count>
						<span class="bg-destructive size-1.5 rounded-full"></span>
						{errorCount === 1 ? '1 invalid cell' : `${errorCount} invalid cells`}
					</span>
				{/if}
				{#if stagedCount > 0}
					<span class="text-warning inline-flex items-center gap-1 font-medium tabular-nums" data-dirty-count>
						<span class="bg-warning size-1.5 rounded-full"></span>
						{save_mode === 'auto' && !saving
							? `${stagedCount} change${stagedCount === 1 ? '' : 's'} · auto-saving…`
							: `${stagedCount} unsaved change${stagedCount === 1 ? '' : 's'}`}
					</span>
				{/if}
				{#if undoStack.length > 0}
					<Button variant="ghost" class="h-6 px-1.5 text-xs" data-dirty-undo onclick={undoLast}>Undo</Button>
				{/if}
				<Button variant="ghost" class="h-6 px-1.5 text-xs" data-dirty-discard disabled={saving} onclick={discardAll}>
					Discard
				</Button>
				{#if save_mode === 'explicit' && stagedCount > 0 && on_save !== undefined}
					<Button
						variant="default"
						class={['h-6 px-2.5 text-xs', isConditional && 'border border-dashed']}
						disabled={saving || errorCount > 0}
						data-dirty-save
						onclick={saveAll}
					>
						{saving ? 'Saving…' : isConditional ? 'Submit for approval' : 'Save changes'}
					</Button>
				{/if}
			</div>
		{/if}
	</footer>
</section>
