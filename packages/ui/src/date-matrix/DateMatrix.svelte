<!--
@component
An Entity × Date operational spreadsheet matrix (rosters, pricing floor boards, capacity schedules) with 2D cell selection, drag-fill, Excel TSV copy/paste, per-cell validation, locks, grants, and mobile day-strip reflow.

Like every view it fills a bounded parent, and its grid scrolls inside its card, so the dates and the entities stay in view. Where nothing bounds it, the window does.
-->
<script lang="ts" module>
	import { Effect, Predicate } from 'effect';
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
	/** Props of the prebuilt `DateMatrix` operational grid primitive. */
	export type DateMatrixProps = {
		/** Optional syntactic/semantic validator; returning a message marks the cell red and blocks Save. */
		readonly validate?: (rowId: string, colId: string, raw: string) => string | null;
		/** Optional per-cell lock reason (in addition to column `locked`); returning a reason locks the cell. */
		readonly cell_locked?: (rowId: string, colId: string) => string | null;
		/** Right-align values in tabular monospace and display numeric selection Sum in the footer. */
		readonly numeric?: boolean;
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
	};
</script>

<script lang="ts">
	import { adjacentCell, editKey } from '../behaviors/matrix.js';
	import { async_action } from '../effect/index.js';
	import {
		create_cell_range,
		create_grid_focus,
		create_inline_edit,
		format_shortcut,
		register_shortcut_scope,
		text_to_cells,
		watch,
		type GridCell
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
	import { pendingUnload } from '../form/unload.js';
	import { Button } from '../primitives/button/index.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import SteadyLabel from '../primitives/steady-label/steady-label.svelte';
	import { ui_text } from '../primitives/utils.js';
	import { fill } from '../text/messages.js';
	import Changed from '../kinds/changed.svelte';
	import { toast } from '../toast/toast.svelte.js';

	let {
		validate,
		cell_locked,
		numeric = false,
		rows,
		columns,
		value,
		grant = 'allow',
		on_save
	}: DateMatrixProps = $props();
	const t = ui_text();

	const keyOf = (rowId: string, colId: string) => `${rowId}\u0000${colId}`;

	type DragMode = 'none' | 'range' | 'fill';
	let gridEl = $state<HTMLElement | null>(null);
	let activeCell = $state<GridCell | null>(null);
	/** The day the phone shows; until one is picked, today's when it is here. */
	let mobileDay = $state<string | null>(null);
	/** Value present when a mobile cell input was focused, so Escape restores it even after live staging. */
	let mobileFocusOrigin: { readonly key: string; readonly value: string } | null = null;
	let dragMode = $state<DragMode>('none');
	let sheet = $state<Staged<string>>(noStaged());
	const staged = $derived(sheet.edits);
	const cellErrors = $derived(sheet.errors);
	let lastCopied: Copied | null = null;

	const canWrite = $derived(grant === 'allow' || grant === 'conditional');
	const isConditional = $derived(grant === 'conditional');
	const isReadonlyTable = $derived(!canWrite);
	const canSave = $derived(on_save !== undefined);
	const stagedCount = $derived(staged.size);
	const errorCount = $derived(cellErrors.size);

	function lockReasonAt(r: number, c: number): string | null {
		if (!canWrite) return grant === 'denied' ? t('no_grant') : t('readOnly');
		const row = rows[r];
		const col = columns[c];
		if (row === undefined || col === undefined) return t('unavailable');
		if (col.locked) return col.lock_reason ?? t('lockedPeriod');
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
		return row !== undefined && col !== undefined
			? (cellErrors.get(keyOf(row.id, col.id)) ?? null)
			: null;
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

	register_shortcut_scope(
		'date-matrix',
		() => t('matrixShortcuts'),
		() => [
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
		]
	);

	function stageBatch(
		edits: readonly { readonly row: number; readonly col: number; readonly raw: string }[],
		done?: 'matrixFilled' | 'matrixPasted',
		options?: { readonly silent?: boolean }
	): { readonly applied: number; readonly skipped: number; readonly invalid: number } {
		if (!canWrite || edits.length === 0) return { applied: 0, skipped: edits.length, invalid: 0 };
		const verdicts: Verdict<string>[] = [];
		for (const e of edits) {
			const row = rows[e.row];
			const col = columns[e.col];
			if (row === undefined || col === undefined) continue;
			if (lockReasonAt(e.row, e.col) !== null) {
				verdicts.push({ kind: 'skip' });
				continue;
			}
			const key = keyOf(row.id, col.id);
			const trimmed = e.raw.trim();
			const reason = validate?.(row.id, col.id, trimmed) ?? null;
			verdicts.push(
				reason !== null
					? { kind: 'invalid', key, reason }
					: trimmed === value(row.id, col.id)
						? { kind: 'same', key }
						: { kind: 'set', key, value: trimmed }
			);
		}
		const step = stage(sheet, verdicts);
		sheet = step.state;
		const { applied, skipped, invalid, refusal: firstErr } = step;
		if (applied === 0 && firstErr !== null && options?.silent !== true) {
			toast.error(firstErr);
		} else if (done !== undefined && applied > 0) {
			const parts = [fill(t(done), { n: applied })];
			if (invalid > 0) parts.push(fill(t('matrixInvalid'), { n: invalid }));
			if (skipped > 0) parts.push(fill(t('matrixLocked'), { n: skipped }));
			parts.push(fill(t('matrixSaveHint'), { keys: format_shortcut('mod+s') }));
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
		inlineEdit.begin(
			`${r}:${c}`,
			initialChar === undefined ? 'double-click' : 'imperative',
			initialChar
		);
	}

	function discardAll() {
		if (stagedCount === 0 && errorCount === 0) return;
		sheet = noStaged();
		toast.success(t('matrixDiscarded'));
	}
	function undoLast() {
		sheet = undoStaged(sheet);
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
	/** A write's conflict or unknown outcome in the kit's words; any other failure in its own. */
	const failureText = (error: Error): string => {
		const tag = Predicate.hasProperty(error, '_tag') ? error._tag : undefined;
		return tag === 'ActConflict'
			? t('conflict')
			: tag === 'ActUnknown'
				? t('unknown')
				: error.message;
	};
	watch(
		() => saveAction.phase,
		(phase) => {
			if (phase.status === 'succeeded') {
				sheet = saved(
					sheet,
					phase.value.map((ch) => ({ key: keyOf(ch.row, ch.column), value: ch.value })),
					(a, b) => a === b
				);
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
			cellRange.bounds !== null
				? { row: cellRange.bounds.top, col: cellRange.bounds.left }
				: activeCell;
		if (origin === null || !canWrite || raw === '') return;
		const b = cellRange.bounds;
		const {
			entries,
			rows: maxRows,
			cols: maxCols
		} = pastePlan(
			text_to_cells(raw),
			origin,
			b !== null
				? { rows: b.bottom - b.top + 1, cols: b.right - b.left + 1 }
				: { rows: 1, cols: 1 },
			{ rows: rows.length, cols: columns.length }
		);
		const res = stageBatch(entries, 'matrixPasted');
		if (res.applied > 0 && maxRows > 0 && maxCols > 0) {
			cellRange.start(origin);
			cellRange.extend({ row: origin.row + maxRows - 1, col: origin.col + maxCols - 1 });
			activeCell = origin;
		}
	}
	function handlePaste(e: ClipboardEvent) {
		if (inlineEdit.editing !== null) return;
		const osRaw = e.clipboardData?.getData('text/plain') ?? '';
		const raw = pasteText(lastCopied, osRaw);
		if (raw === '') return;
		e.preventDefault();
		applyPasteText(raw);
	}
	/** The phone's strip keeps the day it lists in view, whenever the strip itself comes to show. */
	const revealDay = (day: HTMLElement) => {
		const shown = new ResizeObserver(() =>
			day.scrollIntoView({ block: 'nearest', inline: 'center' })
		);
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
		if (
			target instanceof Element &&
			gridEl.contains(target) &&
			target.closest('td[data-cell-row], [data-matrix-footer]')
		)
			return;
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
	{#if isReadonlyTable}
		<header class="border-border flex border-b px-3 py-2">
			<span
				data-view-locked
				class="border-border bg-muted/50 text-muted-foreground inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium"
			>
				<Glyph name="lock" class="size-2.5 shrink-0" />
				<span>{t('readOnly')}</span>
			</span>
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
			if (
				(e.metaKey || e.ctrlKey) &&
				e.key.toLowerCase() === 'a' &&
				rows.length > 0 &&
				columns.length > 0
			) {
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
			if (
				(e.metaKey || e.ctrlKey) &&
				e.key.toLowerCase() === 'v' &&
				!e.isTrusted &&
				lastCopied !== null
			) {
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
			if (
				(e.metaKey || e.ctrlKey) &&
				e.key.toLowerCase() === 'z' &&
				!e.shiftKey &&
				sheet.undo.length > 0
			) {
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
					<th
						class="bg-surface-table-header sticky left-0 z-30 min-w-44 max-w-[14rem] border-r px-3 py-1.5 text-left font-medium text-muted-foreground"
					>
						{t('matrixItem')}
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
				{#if rows.length === 0 || columns.length === 0}
					<tr>
						<td colspan={Math.max(1, columns.length + 1)} class="h-auto! border-b-0 p-0">
							<EmptyState variant="inset" title={t('noResults')} />
						</td>
					</tr>
				{/if}
				{#each rows as row, r (row.id)}
					<tr class="group/row" data-matrix-row={row.id}>
						<td class="bg-card sticky left-0 z-10 max-w-[14rem] border-r px-3 py-1">
							<div class="truncate text-[13px] font-medium">{row.label}</div>
							{#if row.sublabel}
								<div class="text-muted-foreground truncate text-micro">{row.sublabel}</div>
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
							{@const isAnchor =
								isMulti && bounds !== null && r === bounds.top && c === bounds.left}
							{@const isEditing = inlineEdit.is_editing(`${r}:${c}`)}
							{@const dirty = isDirtyAt(r, c)}
							{@const err = errorAt(r, c)}
							{@const val = displayAt(r, c)}
							{@const isFillCorner =
								canWrite &&
								(bounds !== null
									? r === bounds.bottom &&
										c === bounds.right &&
										lockReasonAt(bounds.top, bounds.left) === null
									: isFocused && !isLocked)}
							{@const shadows = [
								isMulti && bounds !== null && r === bounds.top
									? 'inset 0 2px 0 0 var(--color-brand)'
									: '',
								isMulti && bounds !== null && r === bounds.bottom
									? 'inset 0 -2px 0 0 var(--color-brand)'
									: '',
								isMulti && bounds !== null && c === bounds.left
									? 'inset 2px 0 0 0 var(--color-brand)'
									: '',
								isMulti && bounds !== null && c === bounds.right
									? 'inset -2px 0 0 0 var(--color-brand)'
									: ''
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
								data-cell-state={isMulti ? (isLocked ? 'locked' : 'compatible') : undefined}
								title={err !== null ? `${t('invalid')}: ${err}` : (lockReason ?? undefined)}
								{@attach gridFocus.cell(coord)}
								onpointerdown={(e) => {
									if (e.button !== 0 || isEditing) return;
									if (e.pointerType === 'touch') {
										activeCell = coord;
										cellRange.start(coord);
										return;
									}
									e.preventDefault();
									activeCell = coord;
									cellRange.cell_attrs(coord).onpointerdown(e);
									e.currentTarget.focus({ preventScroll: true });
								}}
								onpointerenter={() => {
									if (cellRange.dragging || dragMode === 'fill') cellRange.extend(coord);
								}}
								onclick={(e) => {
									if (!isLocked && !isEditing && 'pointerType' in e && e.pointerType === 'touch')
										beginEdit(r, c);
								}}
								ondblclick={() => beginEdit(r, c)}
								class={[
									'relative px-2 py-0 outline-none pointer-coarse:h-9',
									numeric ? 'text-right font-mono tabular-nums' : 'text-center',
									isLocked
										? 'cursor-default'
										: 'cursor-cell hover:bg-[color-mix(in_oklab,var(--color-brand)_6%,var(--color-card))]!',
									isLocked && err === null && 'bg-muted! text-muted-foreground',
									!isLocked && col.weekend && !inRange && !dirty && err === null && 'bg-muted/20',
									err !== null &&
										'bg-[color-mix(in_oklab,var(--color-destructive)_11%,var(--color-card))]! ring-destructive z-[2] ring-1 ring-inset',
									dirty &&
										!inRange &&
										err === null &&
										'bg-[color-mix(in_oklab,var(--color-warning)_10%,var(--color-card))]!',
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
										inputmode={numeric ? 'decimal' : undefined}
										enterkeyhint="next"
										autocomplete="off"
										aria-label={`${row.label} · ${col.id}`}
										value={inlineEdit.draft}
										oninput={(e) => (inlineEdit.draft = e.currentTarget.value)}
										onkeydown={(e) =>
											editKey(e, coord, rows.length, columns.length, inlineEdit, gridFocus)}
										onblur={() => inlineEdit.commit('focus-out')}
										class={[
											'absolute inset-0 size-full min-w-0 bg-transparent px-2 text-xs outline-none',
											numeric ? 'text-right font-mono tabular-nums' : 'text-center'
										]}
									/>
								{:else if dirty}
									{@const former = value(row.id, col.id)}
									{#snippet was()}{former}{/snippet}
									{#snippet now()}{val}{/snippet}
									<Changed
										dense
										was={former === '' ? undefined : was}
										now={val === '' ? undefined : now}
									/>
								{:else}
									<span class="block truncate">{val || '—'}</span>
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
	<div
		class="flex max-h-[calc(100dvh-6rem)] min-h-0 flex-1 flex-col gap-1 px-2 py-1 @xl:hidden"
		data-matrix-mobile
	>
		{#if columns.length > 0}
			{@const picked = columns.findIndex((col) => col.id === mobileDay)}
			{@const safeIndex = Math.max(
				0,
				picked === -1 ? columns.findIndex((col) => col.today) : picked
			)}
			{@const activeCol = columns[safeIndex]}
			<div class="flex shrink-0 items-center gap-1 pb-1">
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="size-8 shrink-0"
					disabled={safeIndex <= 0}
					aria-label={t('previousDay')}
					data-matrix-prev-day
					onclick={() => {
						const prev = columns[safeIndex - 1];
						if (prev !== undefined) mobileDay = prev.id;
					}}
				>
					<Glyph name="left" class="size-3.5" />
				</Button>
				<div
					class="flex min-w-0 flex-1 snap-x snap-proximity gap-1 overflow-x-auto [&>button]:snap-center"
				>
					{#each columns as col, ci (col.id)}
						{@const colHasError = rows.some((_, r) => errorAt(r, ci) !== null)}
						{@const colHasDirty = rows.some((_, r) => isDirtyAt(r, ci))}
						{@const colLocked =
							col.locked === true || rows.every((_, r) => lockReasonAt(r, ci) !== null)}
						<button
							type="button"
							aria-pressed={ci === safeIndex}
							{@attach ci === safeIndex ? revealDay : undefined}
							onclick={() => (mobileDay = col.id)}
							class={[
								'relative isolate flex shrink-0 flex-col items-center justify-center rounded-control px-2.5 py-1 text-xs transition-colors active:bg-accent focus-visible:outline-2 focus-visible:outline-ring',
								ci === safeIndex
									? 'text-brand-text font-medium before:absolute before:inset-x-0 before:inset-y-1 before:-z-10 before:rounded-control before:bg-brand/10'
									: 'text-muted-foreground'
							]}
						>
							<span>{col.label}</span>
							{#if col.sublabel}<span class="text-tiny opacity-75">{col.sublabel}</span>{/if}
							{#if colHasError || colHasDirty || colLocked}
								<span class="mt-0.5 flex h-1.5 items-center gap-0.5" aria-hidden="true">
									{#if colHasError}
										<span class="bg-destructive size-1.5 rounded-full" data-day-error></span>
									{:else if colHasDirty}
										<span class="bg-warning size-1.5 rounded-full" data-day-dirty></span>
									{/if}
									{#if colLocked && !isReadonlyTable}
										<Glyph name="lock" class="size-2 opacity-60" />
									{/if}
								</span>
							{/if}
						</button>
					{/each}
				</div>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="size-8 shrink-0"
					disabled={safeIndex >= columns.length - 1}
					aria-label={t('nextDay')}
					data-matrix-next-day
					onclick={() => {
						const next = columns[safeIndex + 1];
						if (next !== undefined) mobileDay = next.id;
					}}
				>
					<Glyph name="right" class="size-3.5" />
				</Button>
			</div>
			{#if activeCol !== undefined}
				<div class="divide-border-subtle min-h-0 divide-y overflow-y-auto" data-matrix-scroll>
					{#each rows as row, r (row.id)}
						{@const lock = lockReasonAt(r, safeIndex)}
						{@const err = errorAt(r, safeIndex)}
						{@const val = displayAt(r, safeIndex)}
						<div class="flex flex-col py-1" data-matrix-mobile-row={row.id}>
							<div
								class="flex min-h-9 items-center justify-between gap-2 ps-2 pointer-coarse:min-h-10"
							>
								<div class="min-w-0">
									<div class="truncate text-sm font-medium">{row.label}</div>
									{#if row.sublabel}<div class="text-muted-foreground truncate text-xs">
											{row.sublabel}
										</div>{/if}
								</div>
								{#if lock !== null}
									<span
										class="bg-muted text-muted-foreground inline-flex min-h-9 w-28 shrink-0 items-center justify-end gap-1 truncate rounded-control px-2 text-xs pointer-coarse:min-h-9"
									>
										<Glyph name="lock" class="size-3" />
										{val || '—'}
									</span>
								{:else}
									{@const former = isDirtyAt(r, safeIndex) ? value(row.id, activeCol.id) : ''}
									{#if former !== ''}<del
											class="text-destructive ml-auto shrink-0 text-xs tabular-nums"
											data-before
											aria-label={t('previousValue')}>{former}</del
										>{/if}
									<input
										type="text"
										inputmode={numeric ? 'decimal' : undefined}
										enterkeyhint="next"
										autocomplete="off"
										aria-label={`${row.label} · ${activeCol.id}`}
										value={val}
										aria-invalid={err !== null ? 'true' : undefined}
										onfocus={() => {
											mobileFocusOrigin = { key: keyOf(row.id, activeCol.id), value: val };
										}}
										oninput={(e) =>
											stageBatch(
												[{ row: r, col: safeIndex, raw: e.currentTarget.value }],
												undefined,
												{ silent: true }
											)}
										onchange={(e) =>
											stageBatch([{ row: r, col: safeIndex, raw: e.currentTarget.value }])}
										onkeydown={(e) => {
											if (e.isComposing || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey)
												return;
											const input = e.currentTarget;
											if (e.key === 'Escape') {
												e.preventDefault();
												e.stopPropagation();
												const cellKey = keyOf(row.id, activeCol.id);
												const revert =
													mobileFocusOrigin?.key === cellKey ? mobileFocusOrigin.value : val;
												stageBatch([{ row: r, col: safeIndex, raw: revert }], undefined, {
													silent: true
												});
												input.value = revert;
												input.select();
												return;
											}
											if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
											e.preventDefault();
											const reverse = e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey);
											const fields = [
												...(input.closest('[data-matrix-scroll]')?.querySelectorAll('input') ?? [])
											];
											const next = fields[fields.indexOf(input) + (reverse ? -1 : 1)];
											if (next) {
												next.focus();
												next.select();
											} else if (e.key === 'Enter') input.blur();
										}}
										class={[
											'h-9 w-28 shrink-0 rounded-control border border-border-control bg-surface-input px-2 text-xs outline-none focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring',
											err !== null &&
												'border-destructive text-destructive ring-1 ring-destructive ring-inset',
											numeric && 'text-right font-mono tabular-nums'
										]}
									/>
								{/if}
							</div>
							{#if err !== null}
								<p role="alert" class="text-destructive pt-0.5 ps-2 text-xs" data-mobile-cell-error>
									{err}
								</p>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		{:else}
			<EmptyState variant="inset" title={t('noResults')} />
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
						· {fill(t('matrixSum'), { n: rangeSummary.sum.toLocaleString('en') })}
					</span>
				{/if}
				{#if rangeSummary.compatible > 0 && canWrite}
					<Button
						variant="outline"
						class="h-7 px-2 text-xs pointer-coarse:min-h-9"
						onclick={fillFromTopLeft}
					>
						{fill(t('matrixFill'), { n: rangeSummary.compatible, keys: format_shortcut('mod+d') })}
					</Button>
				{/if}
				{#if rangeSummary.locked > 0}
					<span class="inline-flex items-center gap-1 text-micro tabular-nums">
						<Glyph name="lock" class="size-2.5 opacity-70" />
						{fill(t('matrixLocked'), { n: rangeSummary.locked })}
					</span>
				{/if}
				<Button
					variant="outline"
					class="h-7 gap-1 px-2 text-xs pointer-coarse:min-h-9"
					onclick={copySelection}
				>
					<Glyph name="copy" class="size-3" />{t('copy')}
				</Button>
			{:else}
				<span class="tabular-nums">
					{fill(t('matrixSize'), { rows: rows.length, dates: columns.length })}
				</span>
			{/if}
		</div>
		{#if stagedCount > 0 || errorCount > 0}
			<div class="flex flex-wrap items-center gap-1.5" data-dirty-bar>
				{#if errorCount > 0}
					<span
						class="text-destructive inline-flex items-center gap-1 font-medium tabular-nums"
						data-cell-error-count
					>
						<span class="bg-destructive size-1.5 rounded-full"></span>
						{fill(t('matrixInvalid'), { n: errorCount })}
					</span>
				{/if}
				{#if stagedCount > 0}
					<span
						class="text-tone-warning-text inline-flex items-center gap-1 font-medium tabular-nums"
						data-dirty-count
					>
						<span class="bg-warning size-1.5 rounded-full"></span>
						{fill(t('matrixUnsaved'), { n: stagedCount })}
					</span>
				{/if}
				{#if sheet.undo.length > 0}
					<Button
						variant="ghost"
						class="h-7 px-2 text-xs pointer-coarse:min-h-9"
						data-dirty-undo
						onclick={undoLast}>{t('undo')}</Button
					>
				{/if}
				<Button
					variant="ghost"
					class="h-7 px-2 text-xs pointer-coarse:min-h-9"
					data-dirty-discard
					disabled={saving}
					onclick={discardAll}
				>
					{t('discard')}
				</Button>
				{#if stagedCount > 0 && canSave}
					{@const idleSave = isConditional ? t('requestApproval') : t('save')}
					{@const pendingSave = t('saving')}
					<Button
						variant="default"
						class={[
							'h-7 px-2.5 text-xs pointer-coarse:min-h-9',
							isConditional && 'border border-dashed'
						]}
						disabled={saving || errorCount > 0}
						data-dirty-save
						onclick={saveAll}
					>
						<SteadyLabel
							text={saving ? pendingSave : idleSave}
							other={saving ? idleSave : pendingSave}
						/>
					</Button>
				{/if}
			</div>
		{/if}
	</footer>
</section>
