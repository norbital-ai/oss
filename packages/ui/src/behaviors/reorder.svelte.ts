// Pointer + HTML5 drag + keyboard list reordering over ordered string keys.
// Supports pointer-capture drag (`item(key)` attachment) with live-draft interactive swapping,
// variable-width hysteresis, edge auto-scroll, Escape rollback, HTML5 `draggable` fallback
// (`item_attrs(key)`), `Alt+Arrow` keyboard reordering and screen-reader announcements.
import { flushSync } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { announce } from './announce.svelte.js';
import { bind_drag, create_auto_scroll } from './drag.svelte.js';

/** Axis for keyboard and pointer reordering (`'vertical'`, `'horizontal'`, or `'grid'`). */
export type ReorderOrientation = 'vertical' | 'horizontal' | 'grid';

/** Which edge of a hovered drop target receives the dragged item (`'start'` or `'end'`). */
export type ReorderDropEdge = 'start' | 'end';

/** Layout geometry of one horizontal reorder item in viewport pixels. */
export type HorizontalItemBox = {
	readonly key: string;
	readonly left: number;
	readonly width: number;
};

/** Live pointer geometry during a pointer-capture reorder gesture. */
export type ReorderDragState = {
	readonly key: string;
	readonly pointer_x: number;
	readonly pointer_y: number;
	readonly start_x: number;
	readonly start_y: number;
	readonly grab_offset_x: number;
	readonly grab_offset_y: number;
	readonly origin_left: number;
	readonly origin_top: number;
	readonly width: number;
	readonly height: number;
};

/** Options for `create_reorder`. */
export type ReorderOptions = {
	/** Ordered item keys. */
	readonly items: () => readonly string[];
	/** Invoked with `(fromIndex, toIndex, nextOrder)` when an item commits its new position. */
	readonly on_reorder: (from: number, to: number, next: readonly string[]) => void;
	/** Axis for movement (default `'vertical'`). */
	readonly orientation?: ReorderOrientation;
	/** Swap live in an ephemeral draft order during pointer drag and commit once on drop (default `false`). */
	readonly live?: boolean;
	/** Deadband in CSS px past neighbor midpoints preventing variable-width oscillation (default `6`). */
	readonly hysteresis?: number;
	/** Optional pure layout box provider for horizontal live swaps (immune to in-flight FLIP transforms). */
	readonly item_boxes?: (order: readonly string[]) => readonly HorizontalItemBox[];
	/** Optional leading inset in px (e.g. pinned column width) for horizontal edge auto-scroll. */
	readonly scroll_inset_start?: () => number;
	/** Optional predicate disabling edge auto-scroll (e.g. while dragging a pinned column). */
	readonly auto_scroll_disabled?: () => boolean;
	/** Disable reordering globally or for a specific key. */
	readonly disabled?: boolean | ((key: string) => boolean);
	/** Optional predicate restricting whether `from` may be dropped onto `to`. */
	readonly can_drop?: (from: string, to: string) => boolean;
	/** Optional CSS selector of child controls (e.g. buttons, resize handles) that suppress starting a drag. */
	readonly ignore?: string;
	/** Optional human-readable label per key for live announcements. */
	readonly label?: (key: string) => string;
	/** Called synchronously before a live draft or keyboard swap mutates order (for FLIP pre-snapshots). */
	readonly on_before_swap?: (next: readonly string[], draggingKey: string | null) => void;
	/** Called synchronously after a live draft or keyboard swap flushes to the DOM (for FLIP animation). */
	readonly on_after_swap?: (next: readonly string[], draggingKey: string | null) => void;
	/** Called when a pointer drag crosses the movement threshold. */
	readonly on_drag_start?: (state: ReorderDragState, el: HTMLElement) => void;
	/** Called on each animation frame while pointer dragging. */
	readonly on_drag_move?: (state: ReorderDragState) => void;
	/** Called when a pointer drag finishes (committed or canceled). */
	readonly on_drag_end?: (state: ReorderDragState, canceled: boolean) => void;
};

/** Return value of `create_reorder`. */
export type Reorder = ReturnType<typeof create_reorder>;

/** Returns a new array with the item at `from` moved to `to`. */
export function move_item<T>(list: readonly T[], from: number, to: number): T[] {
	if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) {
		return [...list];
	}
	const next = [...list];
	const [moved] = next.splice(from, 1);
	if (moved !== undefined) next.splice(to, 0, moved);
	return next;
}

/**
 * Pure post-swap-stable horizontal swap step: swaps `draggingKey` right when its leading right edge
 * passes a neighbor's midpoint + `hysteresis`, or left when its leading left edge passes a neighbor's
 * midpoint - `hysteresis`. Guarantees a `2 * hysteresis` anti-oscillation margin for all column widths.
 */
export function resolve_horizontal_swap(
	items: readonly string[],
	boxes: readonly HorizontalItemBox[],
	draggingKey: string,
	floatLeft: number,
	draggedWidth: number,
	canDrop: (from: string, to: string) => boolean,
	hysteresis = 6
): { readonly next: readonly string[]; readonly changed: boolean } {
	let curIdx = items.indexOf(draggingKey);
	if (curIdx < 0 || boxes.length !== items.length) {
		return { next: items, changed: false };
	}

	const next = [...items];
	const working = boxes.map((b) => ({ key: b.key, left: b.left, width: b.width }));
	const floatRight = floatLeft + draggedWidth;
	let changed = false;

	for (let guard = 0; guard < next.length; guard++) {
		const right = working[curIdx + 1];
		const cur = working[curIdx];
		if (
			cur !== undefined &&
			right !== undefined &&
			canDrop(draggingKey, right.key) &&
			floatRight > right.left + right.width / 2 + hysteresis
		) {
			next[curIdx] = right.key;
			next[curIdx + 1] = draggingKey;
			// Update working layout geometry in-place so multi-column sweeps stay exact in one pass.
			const curLeft = cur.left;
			working[curIdx] = { key: right.key, left: curLeft, width: right.width };
			working[curIdx + 1] = { key: draggingKey, left: curLeft + right.width, width: cur.width };
			curIdx++;
			changed = true;
			continue;
		}

		const left = working[curIdx - 1];
		if (
			cur !== undefined &&
			left !== undefined &&
			canDrop(draggingKey, left.key) &&
			floatLeft < left.left + left.width / 2 - hysteresis
		) {
			next[curIdx] = left.key;
			next[curIdx - 1] = draggingKey;
			const leftLeft = left.left;
			working[curIdx - 1] = { key: draggingKey, left: leftLeft, width: cur.width };
			working[curIdx] = { key: left.key, left: leftLeft + cur.width, width: left.width };
			curIdx--;
			changed = true;
			continue;
		}

		break;
	}

	return { next: changed ? next : items, changed };
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * Headless pointer + keyboard reordering behavior for queues, lanes, checklists and columns.
 */
export function create_reorder(options: ReorderOptions) {
	type ReorderMode =
		| { readonly kind: 'idle' }
		| {
				readonly kind: 'pointer_live';
				readonly key: string;
				readonly state: ReorderDragState;
				readonly draftOrder: readonly string[];
		  }
		| {
				readonly kind: 'pointer_drop';
				readonly key: string;
				readonly state: ReorderDragState;
				readonly over: string | null;
		  }
		| {
				readonly kind: 'native';
				readonly key: string;
				readonly over: string | null;
		  };

	let mode = $state.raw<ReorderMode>({ kind: 'idle' });
	let suppressNativeDrag = false;
	let justDragged = false;
	let justDraggedTimer: ReturnType<typeof setTimeout> | null = null;
	const itemEls = new Map<string, HTMLElement>();

	const orientation = options.orientation ?? 'vertical';
	const horizontal = orientation === 'horizontal';
	const grid = orientation === 'grid';
	const live = options.live === true;
	const hysteresis = options.hysteresis ?? 6;

	const isDisabled = (key: string) =>
		typeof options.disabled === 'function' ? options.disabled(key) : (options.disabled ?? false);
	const canDrop = (from: string, to: string) =>
		from !== to && !isDisabled(to) && (options.can_drop?.(from, to) ?? true);
	const labelOf = (key: string) => options.label?.(key) ?? key;

	const dragging = $derived(mode.kind === 'idle' ? null : mode.key);
	const over = $derived(mode.kind === 'pointer_drop' || mode.kind === 'native' ? mode.over : null);
	const dragState = $derived(
		mode.kind === 'pointer_live' || mode.kind === 'pointer_drop' ? mode.state : null
	);
	const liveItems = $derived<readonly string[]>(
		mode.kind === 'pointer_live' ? mode.draftOrder : options.items()
	);

	function markJustDragged(): void {
		justDragged = true;
		if (justDraggedTimer !== null) clearTimeout(justDraggedTimer);
		justDraggedTimer = setTimeout(() => {
			justDragged = false;
			justDraggedTimer = null;
		}, 0);
	}

	function measureBoxes(list: readonly string[]): HorizontalItemBox[] {
		if (options.item_boxes !== undefined) return [...options.item_boxes(list)];
		return list.map((k) => {
			const rect = itemEls.get(k)?.getBoundingClientRect();
			return { key: k, left: rect?.left ?? 0, width: rect?.width ?? 0 };
		});
	}

	function applyDraftSwap(next: readonly string[], activeKey: string): void {
		if (mode.kind !== 'pointer_live') return;
		options.on_before_swap?.(next, activeKey);
		mode = { ...mode, draftOrder: next };
		flushSync();
		options.on_after_swap?.(next, activeKey);
	}

	function evaluateLiveSwap(): void {
		if (!live || !horizontal || mode.kind !== 'pointer_live') return;
		const active = mode.state;
		const current = mode.draftOrder;
		const boxes = measureBoxes(current);
		const floatLeft = active.pointer_x - active.grab_offset_x;
		const { next, changed } = resolve_horizontal_swap(
			current,
			boxes,
			active.key,
			floatLeft,
			active.width,
			canDrop,
			hysteresis
		);
		if (changed) applyDraftSwap(next, active.key);
	}

	const scroller = create_auto_scroll({
		...(options.scroll_inset_start === undefined ? {} : { inset_start_x: options.scroll_inset_start }),
		...(options.auto_scroll_disabled === undefined ? {} : { disabled: options.auto_scroll_disabled }),
		on_scroll: () => {
			if (live && horizontal) evaluateLiveSwap();
		}
	});

	function commit(fromIndex: number, toIndex: number): void {
		const list = options.items();
		if (fromIndex < 0 || toIndex < 0 || fromIndex >= list.length || toIndex >= list.length) return;
		if (fromIndex === toIndex) return;
		const movedKey = list[fromIndex];
		const targetKey = list[toIndex];
		if (movedKey === undefined || targetKey === undefined || !canDrop(movedKey, targetKey)) return;
		const next = move_item(list, fromIndex, toIndex);
		options.on_before_swap?.(next, null);
		options.on_reorder(fromIndex, toIndex, next);
		flushSync();
		options.on_after_swap?.(next, null);
		announce(`Moved ${labelOf(movedKey)} to position ${toIndex + 1} of ${list.length}`);
	}

	function move_by(key: string, delta: number): void {
		if (isDisabled(key)) return;
		const list = options.items();
		const from = list.indexOf(key);
		if (from < 0) return;
		const to = Math.max(0, Math.min(list.length - 1, from + delta));
		commit(from, to);
	}

	function hitKey(x: number, y: number, selfKey: string): string | null {
		for (const key of options.items()) {
			if (!canDrop(selfKey, key)) continue;
			const el = itemEls.get(key);
			if (el === undefined) continue;
			const rect = el.getBoundingClientRect();
			const inside = grid
				? x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
				: horizontal
					? x >= rect.left && x <= rect.right
					: y >= rect.top && y <= rect.bottom;
			if (inside) return key;
		}
		return null;
	}

	function drop_edge(key: string): ReorderDropEdge | null {
		if (dragging === null || over !== key || !canDrop(dragging, key)) return null;
		const list = options.items();
		const from = list.indexOf(dragging);
		const to = list.indexOf(key);
		if (from < 0 || to < 0 || from === to) return null;
		return from > to ? 'start' : 'end';
	}

	return {
		get dragging() {
			return dragging;
		},
		get over() {
			return over;
		},
		get live_items() {
			return liveItems;
		},
		get drag_state() {
			return dragState;
		},
		just_dragged: () => justDragged,
		drop_edge,
		move(fromIndex: number, toIndex: number) {
			commit(fromIndex, toIndex);
		},
		move_by,
		/** Pointer drag attachment (works cleanly with live draft swapping, auto-scroll & Escape cancel). */
		item(key: string): Attachment<HTMLElement> {
			let originOrder: readonly string[] = [];
			const drag = bind_drag({
				capture: !live,
				disabled: () => isDisabled(key),
				on_start: (event) => {
					if (
						options.ignore !== undefined &&
						event.target instanceof Element &&
						event.target.closest(options.ignore) !== null
					) {
						return false;
					}
					const el = itemEls.get(key);
					const rect = el?.getBoundingClientRect();
					originOrder = [...options.items()];
					const fallbackBox =
						options.item_boxes?.(originOrder).find((b) => b.key === key);
					const width = rect && rect.width > 0 ? rect.width : (fallbackBox?.width ?? 0);
					const originLeft = rect && rect.width > 0 ? rect.left : (fallbackBox?.left ?? event.clientX);
					const state: ReorderDragState = {
						key,
						pointer_x: event.clientX,
						pointer_y: event.clientY,
						start_x: event.clientX,
						start_y: event.clientY,
						grab_offset_x: rect && rect.width > 0 ? event.clientX - rect.left : Math.max(0, event.clientX - originLeft),
						grab_offset_y: rect && rect.height > 0 ? event.clientY - rect.top : 0,
						origin_left: originLeft,
						origin_top: rect?.top ?? event.clientY,
						width,
						height: rect?.height ?? 0
					};
					mode = live
						? { kind: 'pointer_live', key, state, draftOrder: [...originOrder] }
						: { kind: 'pointer_drop', key, state, over: null };
					if (el !== undefined) options.on_drag_start?.(state, el);
					announce(`Picked up ${labelOf(key)}`);
					return true;
				},
				on_move: (sample) => {
					if (mode.kind === 'pointer_live') {
						const nextState: ReorderDragState = {
							...mode.state,
							pointer_x: sample.x,
							pointer_y: sample.y
						};
						mode = { ...mode, state: nextState };
						if (horizontal) evaluateLiveSwap();
						options.on_drag_move?.(nextState);
					} else if (mode.kind === 'pointer_drop') {
						const nextState: ReorderDragState = {
							...mode.state,
							pointer_x: sample.x,
							pointer_y: sample.y
						};
						mode = { ...mode, state: nextState, over: hitKey(sample.x, sample.y, key) };
						options.on_drag_move?.(nextState);
					}
					scroller.update(sample.x, sample.y);
				},
				on_end: (_event, canceled) => {
					scroller.stop();
					markJustDragged();
					const prev = mode;

					if (prev.kind === 'pointer_live') {
						if (canceled) {
							if (!sameOrder(prev.draftOrder, originOrder)) {
								options.on_before_swap?.(originOrder, key);
								mode = { kind: 'idle' };
								flushSync();
								options.on_after_swap?.(originOrder, key);
							} else {
								mode = { kind: 'idle' };
							}
							options.on_drag_end?.(prev.state, true);
							announce(`Canceled moving ${labelOf(key)}`);
							return;
						}
						const committed = prev.draftOrder;
						const fromIndex = originOrder.indexOf(key);
						const toIndex = committed.indexOf(key);
						mode = { kind: 'idle' };
						if (fromIndex >= 0 && toIndex >= 0 && fromIndex !== toIndex) {
							options.on_reorder(fromIndex, toIndex, committed);
							flushSync();
							announce(
								`Moved ${labelOf(key)} to position ${toIndex + 1} of ${committed.length}`
							);
						}
						options.on_drag_end?.(prev.state, false);
						return;
					}

					mode = { kind: 'idle' };
					if (prev.kind !== 'pointer_drop') return;
					if (canceled) {
						options.on_drag_end?.(prev.state, true);
						announce(`Canceled moving ${labelOf(key)}`);
						return;
					}
					if (prev.over !== null) {
						const list = options.items();
						commit(list.indexOf(key), list.indexOf(prev.over));
					}
					options.on_drag_end?.(prev.state, false);
				}
			});
			return (el) => {
				itemEls.set(key, el);
				const stop = drag(el);
				return () => {
					stop?.();
					if (itemEls.get(key) === el) itemEls.delete(key);
				};
			};
		},
		item_attrs(key: string) {
			const off = isDisabled(key);
			const prevKey = horizontal ? 'ArrowLeft' : 'ArrowUp';
			const nextKey = horizontal ? 'ArrowRight' : 'ArrowDown';
			const edge = live ? null : drop_edge(key);
			const onKeydown = (event: KeyboardEvent) => {
				if (off || !event.altKey) return;
				if (event.key === prevKey || (grid && event.key === 'ArrowLeft')) {
					event.preventDefault();
					move_by(key, -1);
				} else if (event.key === nextKey || (grid && event.key === 'ArrowRight')) {
					event.preventDefault();
					move_by(key, 1);
				}
			};
			if (live) {
				return {
					'data-dragging': dragging === key ? '' : undefined,
					onkeydown: onKeydown
				};
			}
			return {
				draggable: !off,
				'data-dragging': dragging === key ? '' : undefined,
				'data-drop-target': edge !== null ? '' : undefined,
				'data-drop-edge': edge ?? undefined,
				onpointerdown: (event: PointerEvent) => {
					suppressNativeDrag =
						options.ignore !== undefined &&
						event.target instanceof Element &&
						event.target.closest(options.ignore) !== null;
				},
				ondragstart: (event: DragEvent) => {
					if (off || suppressNativeDrag) {
						event.preventDefault();
						return;
					}
					mode = { kind: 'native', key, over: null };
					if (event.dataTransfer) {
						event.dataTransfer.effectAllowed = 'move';
						event.dataTransfer.setData('text/plain', key);
					}
				},
				ondragover: (event: DragEvent) => {
					if (mode.kind !== 'native' || off || !canDrop(mode.key, key)) return;
					event.preventDefault();
					if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
					if (mode.over !== key) mode = { ...mode, over: key };
				},
				ondragleave: (event: DragEvent) => {
					if (
						event.currentTarget instanceof Node &&
						event.relatedTarget instanceof Node &&
						event.currentTarget.contains(event.relatedTarget)
					)
						return;
					if (mode.kind === 'native' && mode.over === key) mode = { ...mode, over: null };
				},
				ondrop: (event: DragEvent) => {
					if (mode.kind !== 'native' || off || !canDrop(mode.key, key)) return;
					event.preventDefault();
					const list = options.items();
					const from = list.indexOf(mode.key);
					const to = list.indexOf(key);
					mode = { kind: 'idle' };
					suppressNativeDrag = false;
					commit(from, to);
				},
				ondragend: () => {
					mode = { kind: 'idle' };
					suppressNativeDrag = false;
				},
				onkeydown: onKeydown
			};
		}
	};
}
