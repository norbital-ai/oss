// LIFO dismissible layer stack for popovers, menus, dialogs, drawers and sheets.
// Handles Escape (topmost layer only, outside IME composition) and optional outside pointer dismissal.
import type { Attachment } from 'svelte/attachments';
import { SvelteSet } from 'svelte/reactivity';
import { is_composing } from './platform.svelte.js';

/** Why a dismissible layer was closed (`'escape'` or `'outside'`). */
export type DismissReason = 'escape' | 'outside';

/** Options for `create_dismiss`. */
export type DismissOptions = {
	/** Whether this layer is currently active/open. */
	open: () => boolean;
	/** Called when the topmost layer should close. */
	on_dismiss: (reason: DismissReason, event: KeyboardEvent | PointerEvent) => void;
	/** Close on Escape key (default `true`). */
	escape?: boolean | (() => boolean);
	/** Close on pointerdown outside the attached surface (default `true`). */
	outside?: boolean | (() => boolean);
	/** Extra elements treated as inside (e.g. an anchor trigger button). */
	ignore?: () => readonly (Element | null | undefined)[];
	/** A sheet or dialog: what was open before it gives way (default `false`). */
	modal?: boolean;
};

/** Return value of `create_dismiss`. */
export type DismissLayer = ReturnType<typeof create_dismiss>;

type LayerEntry = { readonly modal: boolean };

// The open layers, lowest first. A set changed in place: one layer closing as another opens reads, in its teardown, the
// state from before the flush, and writing a new array from that would lose the layer just opened.
const stack = new SvelteSet<LayerEntry>();
const top = (): LayerEntry | undefined => [...stack].at(-1);

/** Whether a sheet or dialog is open. */
export const modal_open = (): boolean => [...stack].some((item) => item.modal);

/**
 * Headless LIFO overlay dismissal behavior. Attach `surface` to the floating/dialog element so
 * nested overlays dismiss one layer at a time on Escape or outside click.
 */
export function create_dismiss(options: DismissOptions) {
	const entry: LayerEntry = { modal: options.modal === true };
	let surfaceEl: HTMLElement | null = null;

	const depth = $derived([...stack].indexOf(entry));
	const topmost = $derived(top() === entry);

	const escapeEnabled = () =>
		typeof options.escape === 'function' ? options.escape() : options.escape !== false;
	const outsideEnabled = () =>
		typeof options.outside === 'function' ? options.outside() : options.outside !== false;
	const active = $derived(options.open() && (escapeEnabled() || outsideEnabled()));

	$effect(() => {
		if (!active) return;
		stack.add(entry);

		const onKeydown = (event: KeyboardEvent) => {
			if (!escapeEnabled()) return;
			if (event.key !== 'Escape' || event.defaultPrevented || is_composing(event)) return;
			if (top() !== entry) return;
			options.on_dismiss('escape', event);
			if (!event.defaultPrevented) event.preventDefault();
		};

		const activePointers = new Set<number>();
		const onPointerUp = (event: PointerEvent) => {
			activePointers.delete(event.pointerId);
		};

		const onPointerdown = (event: PointerEvent) => {
			const secondaryMultiTouch =
				event.isPrimary === false &&
				event.pointerType === 'touch' &&
				activePointers.size > 0 &&
				!activePointers.has(event.pointerId);
			if (event.pointerType === 'touch') activePointers.add(event.pointerId);
			if (!outsideEnabled() || secondaryMultiTouch) return;
			if (top() !== entry) return;
			const target = event.target;
			if (!(target instanceof Node)) return;
			if (surfaceEl !== null && surfaceEl.contains(target)) return;
			const ignored = options.ignore?.() ?? [];
			if (ignored.some((el) => el !== null && el !== undefined && el.contains(target))) return;
			options.on_dismiss('outside', event);
		};

		const hasWindow = typeof window !== 'undefined';
		if (hasWindow) window.addEventListener('keydown', onKeydown);
		else document.addEventListener('keydown', onKeydown);
		document.addEventListener('pointerdown', onPointerdown, true);
		document.addEventListener('pointerup', onPointerUp, true);
		document.addEventListener('pointercancel', onPointerUp, true);
		return () => {
			if (hasWindow) window.removeEventListener('keydown', onKeydown);
			else document.removeEventListener('keydown', onKeydown);
			document.removeEventListener('pointerdown', onPointerdown, true);
			document.removeEventListener('pointerup', onPointerUp, true);
			document.removeEventListener('pointercancel', onPointerUp, true);
			activePointers.clear();
			stack.delete(entry);
		};
	});

	const surface: Attachment<HTMLElement> = (el) => {
		surfaceEl = el;
		return () => {
			if (surfaceEl === el) surfaceEl = null;
		};
	};

	return {
		get depth() {
			return depth < 0 ? 0 : depth;
		},
		get topmost() {
			return topmost;
		},
		surface
	};
}
