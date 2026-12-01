// Unified headless popup composition (`create_popup`) — parity with `@ui-sdk/core`'s `createPopup`.
// Composes disclosure state, anchor-relative floating geometry, LIFO Escape/outside dismissal,
// exit presence animations and optional focus trapping / restoration behind one cohesive API.
import type { Attachment } from 'svelte/attachments';
import { register_control } from './controls.svelte.js';
import { create_disclosure } from './disclosure.svelte.js';
import type { DismissReason } from './dismiss.svelte.js';
import {
	create_floating,
	type FloatingAlign,
	type FloatingAnchor,
	type FloatingSide
} from './floating.svelte.js';
import { create_focus_trap } from './focus-trap.svelte.js';
import { create_presence } from './presence.svelte.js';

/** ARIA role for a popup surface. */
export type PopupRole = 'dialog' | 'menu' | 'listbox' | 'tooltip';

/** Options for `create_popup`. */
export type PopupOptions = {
	/** Controlled open state getter; omit for internal uncontrolled state. */
	readonly open?: () => boolean;
	/** Initial open state when uncontrolled (default `false`). */
	readonly default_open?: boolean;
	/** Called whenever open state changes. */
	readonly on_open_change?: (open: boolean) => void;
	/** Called once enter or exit animation completes. */
	readonly on_open_change_complete?: (open: boolean) => void;
	/** Called before closing on Escape or outside pointer press; call `event.preventDefault()` to cancel. */
	readonly on_dismiss?: (reason: DismissReason, event: KeyboardEvent | PointerEvent) => void;
	/** Optional explicit anchor element or virtual anchor getter. */
	readonly anchor?: () => FloatingAnchor | null;
	/** Preferred side relative to the anchor (default `'bottom'`). */
	readonly side?: FloatingSide | (() => FloatingSide);
	/** Cross-axis alignment relative to the anchor (default `'center'`). */
	readonly align?: FloatingAlign | (() => FloatingAlign);
	/** Gap between anchor and popup surface in px (default `4`). */
	readonly side_offset?: number | (() => number);
	/** Cross-axis offset in px (default `0`). */
	readonly align_offset?: number | (() => number);
	/** Viewport edge padding in px (default `8`). */
	readonly padding?: number | (() => number);
	/** Flip to the opposite side when viewport space is insufficient (default `true`). */
	readonly flip?: boolean | (() => boolean);
	/** Close on Escape key (default `true`). */
	readonly escape?: boolean | (() => boolean);
	/** Close on outside pointer press (default `true`). */
	readonly outside?: boolean | (() => boolean);
	/** Surface ARIA role (default `'dialog'`). */
	readonly role?: PopupRole;
	/** Trap Tab focus and optionally mark background `inert` while open (default `false`). */
	readonly modal?: boolean | (() => boolean);
	/** Automatically move focus into the popup on open (default `false`, `true` when `modal`). */
	readonly auto_focus?: boolean | (() => boolean);
	/** Restore focus to the previously active element on close (default `true` for non-tooltip roles). */
	readonly restore_focus?: boolean | (() => boolean);
	/** Lock background document scroll while open (default `false`). */
	readonly prevent_scroll?: boolean | (() => boolean);
	/** Optional agent-control registration metadata. */
	readonly control?: { readonly id: string; readonly label?: string };
};

/** Return value of `create_popup`. */
export type Popup = ReturnType<typeof create_popup>;

/**
 * Composes disclosure, anchor-relative floating geometry, LIFO dismissal, exit presence and
 * optional focus trapping/restoration into one single-source popup behavior.
 */
export function create_popup(options: PopupOptions = {}) {
	const role: PopupRole = options.role ?? 'dialog';
	const disclosure = create_disclosure({
		open: options.open,
		default_open: options.default_open,
		on_open_change: options.on_open_change
	});

	const modalOf = () => (typeof options.modal === 'function' ? options.modal() : options.modal === true);

	const floating = create_floating({
		open: () => disclosure.open,
		anchor: options.anchor,
		side: options.side,
		align: options.align,
		side_offset: options.side_offset,
		align_offset: options.align_offset,
		padding: options.padding,
		flip: options.flip,
		escape: options.escape,
		outside: options.outside,
		on_dismiss: (reason, event) => {
			options.on_dismiss?.(reason, event);
			if (!event.defaultPrevented) disclosure.hide();
		}
	});

	const presence = create_presence({
		open: () => disclosure.open,
		on_complete: options.on_open_change_complete
	});

	const focusTrap = create_focus_trap({
		active: () => disclosure.open && role !== 'tooltip',
		trap: modalOf,
		modal: modalOf,
		auto_focus: options.auto_focus ?? modalOf,
		restore_focus: options.restore_focus ?? role !== 'tooltip',
		prevent_scroll: options.prevent_scroll ?? false,
		topmost: () => floating.topmost
	});

	if (options.control !== undefined) {
		const meta = options.control;
		$effect(() =>
			register_control({
				id: meta.id,
				kind: 'popup',
				...(meta.label !== undefined ? { label: meta.label } : {}),
				state: () => ({ open: disclosure.open, side: floating.side }),
				actions: {
					open: () => disclosure.show(),
					close: () => disclosure.hide(),
					toggle: () => disclosure.toggle()
				}
			})
		);
	}

	const trigger: Attachment<HTMLElement> = (el) => floating.anchor(el);

	const content: Attachment<HTMLElement> = (el) => {
		const stopFloating = floating.content(el);
		const stopPresence = presence.attach(el);
		const stopTrap = focusTrap.container(el);
		return () => {
			stopTrap?.();
			stopPresence?.();
			stopFloating?.();
		};
	};

	return {
		get open() {
			return disclosure.open;
		},
		get present() {
			return presence.present;
		},
		get state() {
			return presence.state;
		},
		get exiting() {
			return presence.exiting;
		},
		get side() {
			return floating.side;
		},
		get positioned() {
			return floating.positioned;
		},
		get style() {
			return floating.style;
		},
		get topmost() {
			return floating.topmost;
		},
		get depth() {
			return floating.depth;
		},
		show: disclosure.show,
		hide: disclosure.hide,
		close: disclosure.hide,
		toggle: disclosure.toggle,
		set: disclosure.set_open,
		update: floating.update,
		trigger,
		content,
		trigger_attrs() {
			return {
				...disclosure.trigger_attrs(),
				'aria-haspopup': role === 'tooltip' ? undefined : role
			};
		},
		content_attrs() {
			const base = disclosure.content_attrs();
			return {
				id: base.id,
				role,
				'data-state': disclosure.open ? ('open' as const) : ('closed' as const),
				'data-side': floating.side,
				style: floating.style
			};
		},
		close_attrs() {
			return {
				type: 'button' as const,
				onclick: () => disclosure.hide()
			};
		}
	};
}
