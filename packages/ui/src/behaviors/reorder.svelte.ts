// Pointer + HTML5 drag + keyboard list reordering over ordered string keys.
// Supports pointer-capture drag (`item(key)` attachment) with live-draft interactive swapping,
// variable-width hysteresis, edge auto-scroll, Escape rollback, HTML5 `draggable` fallback
// (`item_attrs(key)`), `Alt+Arrow` keyboard reordering and screen-reader announcements.
import { flushSync } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { announce } from './announce.svelte.js';
import { bind_drag, create_auto_scroll } from './drag.svelte.js';
import { pointer_kind_of } from './platform.svelte.js';
import {
	clampMoveTarget,
	move_item,
	resolve_horizontal_swap,
	resolveDropEdge,
	sameOrder,
	validateMoveCommit,
	type HorizontalItemBox,
	type ReorderDropEdge
} from './reorder.kernel.js';

export { move_item, resolve_horizontal_swap, type HorizontalItemBox, type ReorderDropEdge };

/** Axis for keyboard and pointer reordering (`'vertical'`, `'horizontal'`, or `'grid'`). */
export type ReorderOrientation = 'vertical' | 'horizontal' | 'grid';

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
	/** Long-press delay in ms before whole-item touch drag starts inside scrollable containers (default `250`). */
	readonly touch_delay?: number;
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
		...(options.scroll_inset_start === undefined
			? {}
			: { inset_start_x: options.scroll_inset_start }),
		...(options.auto_scroll_disabled === undefined
			? {}
			: { disabled: options.auto_scroll_disabled }),
		on_scroll: () => {
			if (live && horizontal) evaluateLiveSwap();
		}
	});

	function commit(fromIndex: number, toIndex: number): void {
		const list = options.items();
		const next = validateMoveCommit(list, fromIndex, toIndex, canDrop);
		if (next === null) return;
		const movedKey = list[fromIndex];
		if (movedKey === undefined) return;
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
		const to = clampMoveTarget(list.length, from, delta);
		if (to < 0) return;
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
		if (over !== key) return null;
		return resolveDropEdge(options.items(), dragging, key, canDrop);
	}

	function createKeyDrag(
		key: string,
		extra: {
			readonly touch_action?: string;
			readonly touch_delay?: number;
			readonly stop_propagation?: boolean;
		}
	): Attachment<HTMLElement> {
		let originOrder: readonly string[] = [];
		return bind_drag({
			capture: !live,
			...extra,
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
				const fallbackBox = options.item_boxes?.(originOrder).find((b) => b.key === key);
				const width = rect && rect.width > 0 ? rect.width : (fallbackBox?.width ?? 0);
				const originLeft =
					rect && rect.width > 0 ? rect.left : (fallbackBox?.left ?? event.clientX);
				const state: ReorderDragState = {
					key,
					pointer_x: event.clientX,
					pointer_y: event.clientY,
					start_x: event.clientX,
					start_y: event.clientY,
					grab_offset_x:
						rect && rect.width > 0
							? event.clientX - rect.left
							: Math.max(0, event.clientX - originLeft),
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
						announce(`Moved ${labelOf(key)} to position ${toIndex + 1} of ${committed.length}`);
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
			const drag = createKeyDrag(key, { touch_delay: options.touch_delay ?? 250 });
			return (el) => {
				itemEls.set(key, el);
				const stop = drag(el);
				return () => {
					stop?.();
					if (itemEls.get(key) === el) itemEls.delete(key);
				};
			};
		},
		/** Dedicated drag-handle attachment (`touch-action: none`, immediate touch drag without long-press delay). */
		handle(key: string): Attachment<HTMLElement> {
			return createKeyDrag(key, {
				touch_action: 'none',
				touch_delay: 0,
				stop_propagation: true
			});
		},
		/** Accessible button attributes moving `key` one step earlier (touch and keyboard fallback). */
		move_prev_attrs(key: string) {
			const list = options.items();
			const idx = list.indexOf(key);
			const prev = idx > 0 ? list[idx - 1] : undefined;
			const off = isDisabled(key) || prev === undefined || !canDrop(key, prev);
			return {
				type: 'button' as const,
				disabled: off || undefined,
				'aria-label': `Move ${labelOf(key)} ${horizontal ? 'left' : 'up'}`,
				onclick: (event?: MouseEvent) => {
					event?.stopPropagation();
					move_by(key, -1);
				}
			};
		},
		/** Accessible button attributes moving `key` one step later (touch and keyboard fallback). */
		move_next_attrs(key: string) {
			const list = options.items();
			const idx = list.indexOf(key);
			const next = idx >= 0 && idx < list.length - 1 ? list[idx + 1] : undefined;
			const off = isDisabled(key) || next === undefined || !canDrop(key, next);
			return {
				type: 'button' as const,
				disabled: off || undefined,
				'aria-label': `Move ${labelOf(key)} ${horizontal ? 'right' : 'down'}`,
				onclick: (event?: MouseEvent) => {
					event?.stopPropagation();
					move_by(key, 1);
				}
			};
		},
		item_attrs(key: string) {
			const off = isDisabled(key);
			const prevKey = horizontal ? 'ArrowLeft' : 'ArrowUp';
			const nextKey = horizontal ? 'ArrowRight' : 'ArrowDown';
			const edge = live ? null : drop_edge(key);
			const coarse = pointer_kind_of().precision === 'coarse';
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
				draggable: coarse ? undefined : !off,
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
