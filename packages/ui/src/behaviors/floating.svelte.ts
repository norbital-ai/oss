// Anchor-relative floating positioning with automatic viewport flip, edge shift clamping,
// virtual `{ x, y }` / `DOMRect` anchors, available-space CSS variables, scroll/resize tracking
// and optional LIFO dismissal — powers Popover, Tooltip, Menu and CommandMenu directly.
import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { create_dismiss, type DismissReason } from './dismiss.svelte.js';

/** Preferred side of the anchor where the floating surface opens. */
export type FloatingSide = 'top' | 'bottom' | 'left' | 'right';
/** Cross-axis alignment relative to the anchor edge. */
export type FloatingAlign = 'start' | 'center' | 'end';

/** Rect subset needed to position against a non-element virtual anchor. */
export type VirtualRect = {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
	readonly width: number;
	readonly height: number;
};

/** Virtual anchor: either a `{ x, y }` pointer coordinate or a `getBoundingClientRect()` provider. */
export type VirtualAnchor =
	| { readonly x: number; readonly y: number }
	| { readonly getBoundingClientRect: () => VirtualRect };

/** Either a live DOM element or a virtual point/rectangle anchor. */
export type FloatingAnchor = HTMLElement | VirtualAnchor;

/** Options for `create_floating`. */
export type FloatingOptions = {
	/** Whether the floating surface is open. */
	readonly open: () => boolean;
	/** Called when Escape or an outside pointer press dismisses the surface. */
	readonly on_dismiss?: (reason: DismissReason, event: KeyboardEvent | PointerEvent) => void;
	/** Optional reactive anchor element or virtual anchor getter. */
	readonly anchor?: () => FloatingAnchor | null;
	/** Preferred side relative to the anchor (default `'bottom'`). */
	readonly side?: FloatingSide | (() => FloatingSide);
	/** Cross-axis alignment relative to the anchor (default `'center'`). */
	readonly align?: FloatingAlign | (() => FloatingAlign);
	/** Gap between anchor and floating surface in px (default `4`). */
	readonly side_offset?: number | (() => number);
	/** Shift along the cross axis in px (default `0`). */
	readonly align_offset?: number | (() => number);
	/** Viewport edge padding in px (default `8`). */
	readonly padding?: number | (() => number);
	/** Flip to the opposite side when viewport room is insufficient (default `true`). */
	readonly flip?: boolean | (() => boolean);
	/** Close on Escape key (default `true`). */
	readonly escape?: boolean | (() => boolean);
	/** Close on outside pointer press (default `true`). */
	readonly outside?: boolean | (() => boolean);
};

/** Return value of `create_floating`. */
export type Floating = ReturnType<typeof create_floating>;

function opposite(side: FloatingSide): FloatingSide {
	switch (side) {
		case 'top':
			return 'bottom';
		case 'bottom':
			return 'top';
		case 'left':
			return 'right';
		case 'right':
			return 'left';
	}
}

function isElement(anchor: FloatingAnchor | null): anchor is HTMLElement {
	return typeof HTMLElement !== 'undefined' && anchor instanceof HTMLElement;
}

function measureAnchor(anchor: FloatingAnchor): VirtualRect {
	if (isElement(anchor)) return anchor.getBoundingClientRect();
	if ('getBoundingClientRect' in anchor) return anchor.getBoundingClientRect();
	return {
		left: anchor.x,
		right: anchor.x,
		top: anchor.y,
		bottom: anchor.y,
		width: 0,
		height: 0
	};
}

function computeCoords(
	anchor: VirtualRect,
	content: { width: number; height: number },
	side: FloatingSide,
	align: FloatingAlign,
	sideOffset: number,
	alignOffset: number
): { x: number; y: number } {
	let x = 0;
	let y = 0;
	if (side === 'top' || side === 'bottom') {
		y = side === 'bottom' ? anchor.bottom + sideOffset : anchor.top - content.height - sideOffset;
		if (align === 'start') x = anchor.left + alignOffset;
		else if (align === 'end') x = anchor.right - content.width + alignOffset;
		else x = anchor.left + (anchor.width - content.width) / 2 + alignOffset;
	} else {
		x = side === 'right' ? anchor.right + sideOffset : anchor.left - content.width - sideOffset;
		if (align === 'start') y = anchor.top + alignOffset;
		else if (align === 'end') y = anchor.bottom - content.height + alignOffset;
		else y = anchor.top + (anchor.height - content.height) / 2 + alignOffset;
	}
	return { x, y };
}

/**
 * Headless anchor-relative floating behavior with flip/shift collision avoidance, virtual anchors,
 * `--available-height`/`--available-width` CSS variables and LIFO dismiss.
 */
export function create_floating(options: FloatingOptions) {
	type FloatingLayout = {
		readonly x: number;
		readonly y: number;
		readonly bottom: number;
		readonly side: FloatingSide;
		readonly anchorWidth: number;
		readonly availableWidth: number;
		readonly availableHeight: number;
		readonly originX: string;
		readonly originY: string;
	};

	let anchorRef = $state.raw<FloatingAnchor | null>(null);
	let contentEl = $state.raw<HTMLElement | null>(null);
	let layout = $state.raw<FloatingLayout | null>(null);

	const resolvedAnchor = () => options.anchor?.() ?? anchorRef;
	const preferredSide = () =>
		typeof options.side === 'function' ? options.side() : (options.side ?? 'bottom');
	const preferredAlign = () =>
		typeof options.align === 'function' ? options.align() : (options.align ?? 'center');
	const sideOffsetOf = () =>
		typeof options.side_offset === 'function' ? options.side_offset() : (options.side_offset ?? 4);
	const alignOffsetOf = () =>
		typeof options.align_offset === 'function'
			? options.align_offset()
			: (options.align_offset ?? 0);
	const padOf = () =>
		typeof options.padding === 'function' ? options.padding() : (options.padding ?? 8);
	const flipOf = () =>
		typeof options.flip === 'function' ? options.flip() : options.flip !== false;

	const dismiss = create_dismiss({
		open: options.open,
		on_dismiss: (reason, event) => options.on_dismiss?.(reason, event),
		escape: options.escape ?? true,
		outside: options.outside ?? true,
		ignore: () => {
			const a = resolvedAnchor();
			return isElement(a) ? [a] : [];
		}
	});

	function update(): void {
		const anchorNode = resolvedAnchor();
		if (anchorNode === null || contentEl === null || typeof window === 'undefined') return;
		const aRect = measureAnchor(anchorNode);
		// a surface sized by its anchor is measured at that size
		contentEl.style.setProperty('--anchor-width', `${aRect.width}px`);
		const layoutW = document.documentElement.clientWidth || window.innerWidth || 1024;
		const layoutH = document.documentElement.clientHeight || window.innerHeight || 768;
		const vv = window.visualViewport;
		const vLeft = vv?.offsetLeft ?? 0;
		const vTop = vv?.offsetTop ?? 0;
		const vWidth = vv !== null && vv !== undefined && vv.width > 0 ? vv.width : layoutW;
		const vHeight = vv !== null && vv !== undefined && vv.height > 0 ? vv.height : layoutH;
		const vRight = vLeft + vWidth;
		const vBottom = vTop + vHeight;

		// Measure untransformed layout dimensions first (`offsetWidth`/`offsetHeight`) so CSS
		// scale/translate enter animations never shrink the box and trigger mid-flight jumps.
		let width = contentEl.offsetWidth;
		let height = contentEl.offsetHeight;
		if (width === 0 || height === 0) {
			const cRect = contentEl.getBoundingClientRect();
			const childRect =
				cRect.width === 0 || cRect.height === 0
					? contentEl.firstElementChild?.getBoundingClientRect()
					: undefined;
			if (width === 0) width = cRect.width || childRect?.width || contentEl.scrollWidth || 0;
			if (height === 0) height = cRect.height || childRect?.height || contentEl.scrollHeight || 0;
		}

		const anchorWidth = aRect.width;
		let side = preferredSide();
		const align = preferredAlign();
		const sOff = sideOffsetOf();
		const aOff = alignOffsetOf();
		const pad = padOf();
		const rootStyle =
			typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
		const safeInset = (name: string) => {
			const raw = rootStyle?.getPropertyValue(name);
			const parsed = raw ? Number.parseFloat(raw) : 0;
			return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
		};
		const keyboardOpen = (vv?.scale ?? 1) <= 1.05 && layoutH - vBottom > 80;
		const padLeft = Math.max(pad, safeInset('--safe-area-inset-left'));
		const padRight = Math.max(pad, safeInset('--safe-area-inset-right'));
		const padTop = Math.max(pad, safeInset('--safe-area-inset-top'));
		const padBottom = keyboardOpen ? pad : Math.max(pad, safeInset('--safe-area-inset-bottom'));

		let pos = computeCoords(aRect, { width, height }, side, align, sOff, aOff);
		if (flipOf()) {
			const overflows =
				(side === 'bottom' &&
					pos.y + height > vBottom - padBottom &&
					(aRect.top - height - sOff >= vTop + padTop ||
						aRect.top - vTop > vBottom - aRect.bottom)) ||
				(side === 'top' &&
					pos.y < vTop + padTop &&
					(aRect.bottom + height + sOff <= vBottom - padBottom ||
						vBottom - aRect.bottom > aRect.top - vTop)) ||
				(side === 'right' &&
					pos.x + width > vRight - padRight &&
					(aRect.left - width - sOff >= vLeft + padLeft ||
						aRect.left - vLeft > vRight - aRect.right)) ||
				(side === 'left' &&
					pos.x < vLeft + padLeft &&
					(aRect.right + width + sOff <= vRight - padRight ||
						vRight - aRect.right > aRect.left - vLeft));
			if (overflows) {
				side = opposite(side);
				pos = computeCoords(aRect, { width, height }, side, align, sOff, aOff);
			}
		}

		const minX = vLeft + padLeft;
		const maxX = Math.max(minX, vRight - width - padRight);
		const minY = vTop + padTop;
		const maxY = Math.max(minY, vBottom - height - padBottom);
		const nextX = Math.round(Math.max(minX, Math.min(pos.x, maxX)));
		const nextY = Math.round(Math.max(minY, Math.min(pos.y, maxY)));
		const anchorCenterX = aRect.left + aRect.width / 2;
		const anchorCenterY = aRect.top + aRect.height / 2;
		const horizontal = side === 'top' || side === 'bottom';
		const originX = horizontal
			? width > 0
				? `${Math.round(Math.max(0, Math.min(width, anchorCenterX - nextX)))}px`
				: '50%'
			: side === 'left'
				? '100%'
				: '0%';
		const originY = horizontal
			? side === 'top'
				? '100%'
				: '0%'
			: height > 0
				? `${Math.round(Math.max(0, Math.min(height, anchorCenterY - nextY)))}px`
				: '50%';
		const availableWidth = horizontal
			? Math.max(0, Math.round(vWidth - padLeft - padRight))
			: Math.max(
					0,
					Math.round(
						side === 'right'
							? vRight - aRect.right - sOff - padRight
							: aRect.left - vLeft - sOff - padLeft
					)
				);
		const availableHeight = horizontal
			? Math.max(
					0,
					Math.round(
						side === 'bottom'
							? vBottom - aRect.bottom - sOff - padBottom
							: aRect.top - vTop - sOff - padTop
					)
				)
			: Math.max(0, Math.round(vHeight - padTop - padBottom));

		layout = {
			x: nextX,
			y: nextY,
			bottom: layoutH - nextY - height,
			side,
			anchorWidth,
			availableWidth,
			availableHeight,
			originX,
			originY
		};
	}

	// Listener lifecycle: tracks only open state and attached DOM nodes so option changes never churn observers.
	$effect(() => {
		const anchorNode = resolvedAnchor();
		const contentNode = contentEl;
		if (anchorNode === null || contentNode === null) {
			layout = null;
			return;
		}
		// a surface on its way out leaves from where it stands
		if (!options.open()) return;
		let raf = 0;
		const schedule = () => {
			if (raf === 0 && typeof requestAnimationFrame === 'function') {
				raf = requestAnimationFrame(() => {
					raf = 0;
					update();
				});
			}
		};
		const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
		if (isElement(anchorNode)) ro?.observe(anchorNode);
		ro?.observe(contentNode);
		const vv = window.visualViewport;
		window.addEventListener('resize', schedule, { passive: true });
		vv?.addEventListener('resize', schedule, { passive: true });
		vv?.addEventListener('scroll', schedule, { passive: true });
		document.addEventListener('scroll', schedule, { capture: true, passive: true });
		return () => {
			if (raf !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
			ro?.disconnect();
			window.removeEventListener('resize', schedule);
			vv?.removeEventListener('resize', schedule);
			vv?.removeEventListener('scroll', schedule);
			document.removeEventListener('scroll', schedule, { capture: true });
		};
	});

	// Geometry updates: reacts cleanly to placement props and open/node availability without tearing down observers.
	$effect(() => {
		if (!options.open() || resolvedAnchor() === null || contentEl === null) return;
		preferredSide();
		preferredAlign();
		sideOffsetOf();
		alignOffsetOf();
		padOf();
		flipOf();
		untrack(update);
	});

	const anchor: Attachment<HTMLElement> = (el) => {
		anchorRef = el;
		return () => {
			if (anchorRef === el) anchorRef = null;
		};
	};

	const content: Attachment<HTMLElement> = (el) => {
		contentEl = el;
		const stopDismiss = dismiss.surface(el);
		return () => {
			stopDismiss?.();
			if (contentEl === el) contentEl = null;
		};
	};

	return {
		get x() {
			return layout?.x ?? 0;
		},
		get y() {
			return layout?.y ?? 0;
		},
		get side() {
			return layout?.side ?? preferredSide();
		},
		get anchor_width() {
			return layout?.anchorWidth ?? 0;
		},
		get available_width() {
			return layout?.availableWidth ?? 0;
		},
		get available_height() {
			return layout?.availableHeight ?? 0;
		},
		get positioned() {
			return layout !== null;
		},
		get topmost() {
			return dismiss.topmost;
		},
		get depth() {
			return dismiss.depth;
		},
		get style() {
			if (layout === null) {
				return 'position:fixed;left:0px;top:0px;z-index:50;--anchor-width:0px;opacity:0;pointer-events:none;';
			}
			const avail =
				layout.availableHeight > 0
					? `--available-width:${layout.availableWidth}px;--available-height:${layout.availableHeight}px;`
					: '';
			// Above an anchor, let CSS hold the adjacent edge throughout a disclosure animation.
			const vertical = layout.side === 'top' ? `bottom:${layout.bottom}px` : `top:${layout.y}px`;
			return `position:fixed;left:${layout.x}px;${vertical};z-index:50;--anchor-width:${layout.anchorWidth}px;${avail}--floating-origin-x:${layout.originX};--floating-origin-y:${layout.originY};`;
		},
		/** Sets a programmatic element or virtual `{ x, y }` / `DOMRect` anchor. */
		set_anchor(next: FloatingAnchor | null) {
			anchorRef = next;
		},
		update,
		anchor,
		content
	};
}
