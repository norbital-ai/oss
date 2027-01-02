// Platform & ergonomics behaviors: visual viewport / virtual keyboard avoidance, pointer & color
// scheme preferences, keyboard vs pointer focus modality, focus-preserving toolbar buttons, custom
// drag previews, transient pointer previews, race-safe draft settling, cookie storage & overlay stack.
import type { Attachment } from 'svelte/attachments';
import { create_dismiss } from './dismiss.svelte.js';

/** Live visual viewport & software keyboard metrics from `bind_viewport`. */
export type ViewportState = {
	readonly width: number;
	readonly height: number;
	readonly offset_top: number;
	readonly offset_left: number;
	readonly scale: number;
	/** Estimated height in px occluded by an on-screen mobile keyboard (`0` on desktop). */
	readonly keyboard_height: number;
};

const activeViewportWatchers = new WeakMap<Document, Set<object>>();
const activeZoomLocks = new WeakMap<Document, () => void>();

function acquireViewportZoomLock(doc: Document): void {
	if (activeZoomLocks.has(doc)) return;
	// Prevent WebKit/Safari browser-level pinch-zoom gestures (`gesturestart`/`gesturechange`) so
	// mobile browser tabs stay locked at 1× like a native app without interfering with single-finger
	// scrolling or in-canvas pointer/touch gestures (maps, croppers, 3D/photo viewports).
	const blockGesture = (event: Event) => {
		event.preventDefault();
	};
	doc.addEventListener('gesturestart', blockGesture, { passive: false });
	doc.addEventListener('gesturechange', blockGesture, { passive: false });
	doc.addEventListener('gestureend', blockGesture, { passive: false });
	activeZoomLocks.set(doc, () => {
		doc.removeEventListener('gesturestart', blockGesture);
		doc.removeEventListener('gesturechange', blockGesture);
		doc.removeEventListener('gestureend', blockGesture);
	});
}

function releaseViewportZoomLock(doc: Document): void {
	const release = activeZoomLocks.get(doc);
	if (release === undefined) return;
	activeZoomLocks.delete(doc);
	release();
}

function readViewport(): ViewportState {
	if (typeof window === 'undefined') {
		return { width: 0, height: 0, offset_top: 0, offset_left: 0, scale: 1, keyboard_height: 0 };
	}
	const vv = window.visualViewport;
	if (vv === null || vv === undefined) {
		return {
			width: window.innerWidth,
			height: window.innerHeight,
			offset_top: 0,
			offset_left: 0,
			scale: 1,
			keyboard_height: 0
		};
	}
	const scale = vv.scale ?? 1;
	const rawKeyboard =
		scale > 1.05 ? 0 : Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
	const keyboardHeight = rawKeyboard > 80 ? rawKeyboard : 0;
	return {
		width: Math.round(vv.width),
		height: Math.round(vv.height),
		offset_top: Math.round(vv.offsetTop),
		offset_left: Math.round(vv.offsetLeft),
		scale,
		keyboard_height: keyboardHeight
	};
}

/**
 * Tracks `window.visualViewport` resize/scroll changes and writes `--viewport-height`,
 * `--keyboard-height` and `--keyboard-inset` CSS custom properties onto the bound element
 * (or `document.documentElement`), while stamping `data-keyboard-open` on the root element
 * and locking Safari browser pinch-zoom gestures like a native app.
 */
export function bind_viewport(on_change?: (state: ViewportState) => void): Attachment<HTMLElement> {
	return (el) => {
		const doc = el.ownerDocument;
		const token = {};
		let watchers = activeViewportWatchers.get(doc);
		if (watchers === undefined) {
			watchers = new Set();
			activeViewportWatchers.set(doc, watchers);
		}
		watchers.add(token);
		acquireViewportZoomLock(doc);

		const update = () => {
			const state = readViewport();
			el.style.setProperty('--viewport-height', `${state.height}px`);
			el.style.setProperty('--keyboard-height', `${state.keyboard_height}px`);
			el.style.setProperty('--keyboard-inset', `${state.keyboard_height}px`);
			if (state.keyboard_height > 0) {
				doc.documentElement.setAttribute('data-keyboard-open', '');
			} else {
				doc.documentElement.removeAttribute('data-keyboard-open');
			}
			on_change?.(state);
		};
		update();
		const vv = typeof window !== 'undefined' ? window.visualViewport : null;
		vv?.addEventListener('resize', update);
		vv?.addEventListener('scroll', update);
		window.addEventListener('resize', update);
		return () => {
			vv?.removeEventListener('resize', update);
			vv?.removeEventListener('scroll', update);
			window.removeEventListener('resize', update);
			watchers.delete(token);
			if (watchers.size === 0) {
				doc.documentElement.removeAttribute('data-keyboard-open');
				releaseViewportZoomLock(doc);
			}
		};
	};
}

/**
 * Shifts a fixed bottom bar, composer or sheet above the mobile software keyboard using
 * `visualViewport` keyboard-height measurements (`padding-bottom` or `transform`).
 */
export function bind_avoid_keyboard(
	options: {
		/** CSS strategy used to keep the element clear of the keyboard (`'translate'` default or `'padding'`). */
		readonly mode?: 'padding' | 'translate';
	} = {}
): Attachment<HTMLElement> {
	const mode = options.mode ?? 'translate';
	return (el) => {
		const prevTransform = el.style.transform;
		const prevPadding = el.style.paddingBottom;
		const stop = bind_viewport((state) => {
			const kbOpen = state.keyboard_height > 0;
			if (mode === 'padding') {
				el.style.paddingBottom = kbOpen ? `${state.keyboard_height}px` : prevPadding;
			} else {
				el.style.transform = kbOpen ? `translateY(-${state.keyboard_height}px)` : prevTransform;
				el.style.paddingBottom = kbOpen ? '0px' : prevPadding;
			}
		})(el);
		return () => {
			stop?.();
			el.style.transform = prevTransform;
			el.style.paddingBottom = prevPadding;
		};
	};
}

/** Primary pointer precision (`'coarse'` touch vs `'fine'` mouse/trackpad). */
export type PointerPrecision = 'coarse' | 'fine';

/** Current device pointer capabilities. */
export type PointerKindState = {
	readonly precision: PointerPrecision;
	readonly hover: boolean;
};

/** Reads current device pointer precision and hover support synchronously. */
export function pointer_kind_of(): PointerKindState {
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
		return { precision: 'fine', hover: true };
	}
	const coarse = window.matchMedia('(pointer: coarse)').matches;
	const hover = window.matchMedia('(hover: hover)').matches;
	return { precision: coarse ? 'coarse' : 'fine', hover };
}

/**
 * Whether a keyboard or input event belongs to an active IME composition (including Safari's
 * `keyCode === 229` quirk where `isComposing` turns false on the confirming Enter).
 */
export function is_composing(event: {
	readonly isComposing?: boolean;
	readonly keyCode?: number;
}): boolean {
	return event.isComposing === true || event.keyCode === 229;
}

/** Whether `el` lays out right-to-left according to its computed writing direction. */
export function is_rtl(el: Element | null | undefined): boolean {
	return (
		el !== null &&
		el !== undefined &&
		typeof getComputedStyle === 'function' &&
		getComputedStyle(el).direction === 'rtl'
	);
}

/** Whether the browser supports the native top-layer Popover API (`popover` attribute / `showPopover`). */
export function supports_top_layer(): boolean {
	return (
		typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function'
	);
}

/** Normalizes a BCP 47 or POSIX locale tag (e.g. `en_US.UTF-8@posix`) to an `Intl`-valid tag, or `undefined`. */
export function to_locale(tag: string | null | undefined): string | undefined {
	if (!tag) return undefined;
	try {
		const cleaned = tag.split(/[.@]/)[0]?.replaceAll('_', '-');
		if (!cleaned) return undefined;
		return Intl.getCanonicalLocales(cleaned)[0];
	} catch {
		return undefined;
	}
}

/** Returns the browser user's preferred `Intl`-valid locale tag, or `undefined` on the server. */
export function user_locale(): string | undefined {
	if (typeof navigator === 'undefined') return undefined;
	return to_locale(navigator.languages?.[0] ?? navigator.language);
}

/** Returns the nearest `[lang]` ancestor's `Intl`-valid locale (falling back to `user_locale()`). */
export function page_locale(el?: Element | null): string | undefined {
	if (typeof document === 'undefined') return undefined;
	const lang = (el ?? document.documentElement)?.closest('[lang]')?.getAttribute('lang');
	return to_locale(lang) ?? user_locale();
}

/** Reactive primary pointer precision (`coarse`/`fine`) and hover capability store. */
export function create_pointer_kind() {
	let state = $state.raw<PointerKindState>(pointer_kind_of());

	$effect(() => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
		const mCoarse = window.matchMedia('(pointer: coarse)');
		const mHover = window.matchMedia('(hover: hover)');
		const update = () => {
			state = { precision: mCoarse.matches ? 'coarse' : 'fine', hover: mHover.matches };
		};
		update();
		mCoarse.addEventListener('change', update);
		mHover.addEventListener('change', update);
		return () => {
			mCoarse.removeEventListener('change', update);
			mHover.removeEventListener('change', update);
		};
	});

	return {
		get precision() {
			return state.precision;
		},
		get hover() {
			return state.hover;
		},
		get coarse() {
			return state.precision === 'coarse';
		}
	};
}

/** User color-scheme preference. */
export type ColorSchemePreference = 'light' | 'dark' | 'system';

/** Resolved concrete color scheme. */
export type ResolvedColorScheme = 'light' | 'dark';

/** Reads the operating system's current preferred color scheme. */
export function color_scheme_of(): ResolvedColorScheme {
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
	return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

const DEFAULT_THEME_COLOR = { light: '#fdfdfc', dark: '#08090a' } as const;

function syncThemeColor(doc: Document, color: string): void {
	const existing = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
	let target = existing[0] ?? null;
	for (let i = 1; i < existing.length; i++) {
		existing[i]?.remove();
	}
	if (target === null && doc.head !== null) {
		target = doc.createElement('meta');
		target.name = 'theme-color';
		doc.head.appendChild(target);
	}
	if (target !== null) {
		target.removeAttribute('media');
		target.setAttribute('content', color);
	}
}

/** Options for `create_color_scheme`. */
export type ColorSchemeOptions = {
	/** Optional `localStorage` key used to persist user preference. */
	readonly storage_key?: string;
	/** Fallback preference when nothing is stored (default `'system'`). */
	readonly default_value?: ColorSchemePreference;
	/** Toggle `.dark`, `data-color-scheme`, `color-scheme` and `<meta name="theme-color">` on `documentElement` (default `true`). */
	readonly apply_class?: boolean;
	/** Browser chrome / status bar `<meta name="theme-color">` values for light and dark themes. */
	readonly theme_color?: { readonly light: string; readonly dark: string };
};

/** Reactive color-scheme preference (`'light' | 'dark' | 'system'`) synced with OS and optional storage. */
export function create_color_scheme(options: ColorSchemeOptions = {}) {
	const key = options.storage_key;
	const readStored = (): ColorSchemePreference => {
		if (key !== undefined && typeof window !== 'undefined') {
			try {
				const raw = window.localStorage.getItem(key);
				if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
			} catch {
				// fuselage-check:allow empty-catch -- localStorage access throws SecurityError in restricted or private browsing contexts
			}
		}
		return options.default_value ?? 'system';
	};

	let preference = $state<ColorSchemePreference>(readStored());
	let system = $state<ResolvedColorScheme>(color_scheme_of());
	const resolved = $derived<ResolvedColorScheme>(preference === 'system' ? system : preference);

	$effect(() => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
		const mq = window.matchMedia('(prefers-color-scheme: dark)');
		const onChange = () => {
			system = mq.matches ? 'dark' : 'light';
		};
		onChange();
		mq.addEventListener('change', onChange);
		return () => mq.removeEventListener('change', onChange);
	});

	$effect(() => {
		if (options.apply_class === false || typeof document === 'undefined') return;
		const colors = options.theme_color ?? DEFAULT_THEME_COLOR;
		document.documentElement.classList.toggle('dark', resolved === 'dark');
		document.documentElement.dataset['colorScheme'] = resolved;
		document.documentElement.style.colorScheme = resolved;
		syncThemeColor(document, resolved === 'dark' ? colors.dark : colors.light);
	});

	function set(next: ColorSchemePreference): void {
		preference = next;
		if (key !== undefined && typeof window !== 'undefined') {
			try {
				window.localStorage.setItem(key, next);
			} catch {
				// fuselage-check:allow empty-catch -- localStorage.setItem throws QuotaExceededError or SecurityError in restricted browsing
			}
		}
	}

	return {
		get preference() {
			return preference;
		},
		get system() {
			return system;
		},
		get resolved() {
			return resolved;
		},
		set
	};
}

/** Generates a minimal inline script body to apply stored color scheme and `<meta name="theme-color">` before first paint (no FOUC). */
export function color_scheme_script(
	storageKey: string,
	themeColor: { readonly light: string; readonly dark: string } = DEFAULT_THEME_COLOR
): string {
	const safe = JSON.stringify(storageKey);
	const light = JSON.stringify(themeColor.light);
	const dark = JSON.stringify(themeColor.dark);
	return `(function(){try{var p=localStorage.getItem(${safe});var d=p==='dark'||((!p||p==='system')&&matchMedia('(prefers-color-scheme: dark)').matches);var r=document.documentElement;r.classList.toggle('dark',d);r.dataset.colorScheme=d?'dark':'light';r.style.colorScheme=d?'dark':'light';var c=d?${dark}:${light};var ms=document.querySelectorAll('meta[name="theme-color"]');var m=ms[0];for(var i=1;i<ms.length;i++)ms[i].remove();if(!m&&document.head){m=document.createElement('meta');m.name='theme-color';document.head.appendChild(m);}if(m){m.removeAttribute('media');m.setAttribute('content',c);}}catch(e){}})();`;
}

/** Input interaction modality (`'keyboard'` vs `'pointer'`). */
export type InputModality = 'keyboard' | 'pointer';

let modalityInitialized = false;
let lastModality: InputModality = 'pointer';
let lastPointerType = '';

function ensureModalityListeners(): void {
	if (modalityInitialized || typeof window === 'undefined') return;
	modalityInitialized = true;
	const onKey = (event: KeyboardEvent) => {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		lastModality = 'keyboard';
	};
	const onPointer = (event: Event) => {
		lastModality = 'pointer';
		if (typeof PointerEvent !== 'undefined' && event instanceof PointerEvent) {
			lastPointerType = event.pointerType;
		}
	};
	window.addEventListener('keydown', onKey, true);
	window.addEventListener('pointerdown', onPointer, true);
	window.addEventListener('mousedown', onPointer, true);
}

if (typeof window !== 'undefined') {
	ensureModalityListeners();
}

/** Returns whether the most recent user interaction was keyboard-driven (for focus-visible heuristics). */
export function is_focus_from_keyboard(): boolean {
	ensureModalityListeners();
	return lastModality === 'keyboard';
}

/** Returns the current global input modality (`'keyboard'` or `'pointer'`). */
export function current_modality(): InputModality {
	ensureModalityListeners();
	return lastModality;
}

/**
 * Attachment (`{@attach keep_focus()}`) that prevents `pointerdown` / `mousedown` on a button or
 * toolbar control from stealing DOM focus away from an active text editor or input.
 */
export function keep_focus(): Attachment<HTMLElement> {
	return (el) => {
		const prevent = (event: Event) => {
			event.preventDefault();
		};
		el.addEventListener('pointerdown', prevent);
		el.addEventListener('mousedown', prevent);
		return () => {
			el.removeEventListener('pointerdown', prevent);
			el.removeEventListener('mousedown', prevent);
		};
	};
}

/** Options for `bind_drag_preview`. */
export type DragPreviewOptions = {
	/** Reactive active drag coordinates (`null` when not dragging); optional `pointer_type` overrides coarse detection. */
	readonly point: () => {
		readonly x: number;
		readonly y: number;
		readonly pointer_type?: string;
	} | null;
	/** Offset in px relative to fine pointer (default `{ x: 12, y: 12 }`). */
	readonly offset?: { readonly x: number; readonly y: number };
	/** Offset in px relative to coarse/touch pointer so the preview lifts above the finger (default `{ x: 0, y: -48 }`). */
	readonly touch_offset?: { readonly x: number; readonly y: number };
};

/**
 * Positions a custom floating drag-ghost element under the pointer (lifted above the finger on touch)
 * without HTML5 drag ghost clipping.
 */
export function bind_drag_preview(options: DragPreviewOptions): Attachment<HTMLElement> {
	const ox = options.offset?.x ?? 12;
	const oy = options.offset?.y ?? 12;
	const tx = options.touch_offset?.x ?? 0;
	const ty = options.touch_offset?.y ?? -48;
	return (el) => {
		el.style.position = 'fixed';
		el.style.pointerEvents = 'none';
		el.style.left = '0px';
		el.style.top = '0px';
		$effect(() => {
			const pt = options.point();
			if (pt === null) {
				el.hidden = true;
				return;
			}
			const isTouch =
				pt.pointer_type !== undefined
					? pt.pointer_type === 'touch'
					: lastPointerType === 'touch' || pointer_kind_of().precision === 'coarse';
			const dx = isTouch ? tx : ox;
			const dy = isTouch ? ty : oy;
			el.hidden = false;
			el.style.transform = `translate3d(${Math.round(pt.x + dx)}px, ${Math.round(pt.y + dy)}px, 0)`;
		});
	};
}

/** Options for `create_preview`. */
export type PreviewOptions<T> = {
	/** Committed authoritative value. */
	readonly value: () => T;
	/** Called when a preview is explicitly committed. */
	readonly on_commit: (value: T) => void;
};

/** Return value of `create_preview`. */
export type PreviewState<T> = ReturnType<typeof create_preview<T>>;

/**
 * Holds a live transient pointer-drag/scrub preview value over an authoritative value, with
 * clean `commit()` and `cancel()` transitions.
 */
export function create_preview<T>(options: PreviewOptions<T>) {
	let preview = $state.raw<
		{ readonly active: false } | { readonly active: true; readonly draft: T }
	>({
		active: false
	});
	const current = $derived(preview.active ? preview.draft : options.value());

	function update(next: T): void {
		preview = { active: true, draft: next };
	}

	function commit(finalValue?: T): void {
		const target =
			finalValue !== undefined ? finalValue : preview.active ? preview.draft : options.value();
		preview = { active: false };
		options.on_commit(target);
	}

	function cancel(): void {
		preview = { active: false };
	}

	return {
		get current() {
			return current;
		},
		get previewing() {
			return preview.active;
		},
		update,
		commit,
		cancel
	};
}

/**
 * Race-safe optimistic draft settler: removes keys whose current draft value still equals the
 * snapshot that just committed, while preserving newer edits typed while the save was in flight.
 */
export function settle_draft<T>(
	current: Readonly<Record<string, T>>,
	submitted: Readonly<Record<string, T>>,
	equals: (a: T, b: T) => boolean = Object.is
): Record<string, T> {
	const remaining: Record<string, T> = {};
	for (const [key, val] of Object.entries(current)) {
		if (!Object.hasOwn(submitted, key)) {
			remaining[key] = val;
			continue;
		}
		const sent = submitted[key];
		if (sent === undefined || !equals(val, sent)) {
			remaining[key] = val;
		}
	}
	return remaining;
}

/** Options for `create_cookie_storage`. */
export type CookieStorageOptions = {
	readonly path?: string;
	readonly max_age?: number;
	readonly same_site?: 'Lax' | 'Strict' | 'None';
	readonly secure?: boolean;
};

/** Simple browser cookie storage adapter (`get`, `set`, `remove`) for SSR-readable UI preferences. */
export function create_cookie_storage(options: CookieStorageOptions = {}) {
	const path = options.path ?? '/';
	const maxAge = options.max_age ?? 60 * 60 * 24 * 365;
	const sameSite = options.same_site ?? 'Lax';

	function get(name: string): string | null {
		if (typeof document === 'undefined') return null;
		const prefix = `${encodeURIComponent(name)}=`;
		for (const part of document.cookie.split(';')) {
			const trimmed = part.trim();
			if (trimmed.startsWith(prefix)) {
				try {
					return decodeURIComponent(trimmed.slice(prefix.length));
				} catch {
					return trimmed.slice(prefix.length);
				}
			}
		}
		return null;
	}

	function set(name: string, value: string): void {
		if (typeof document === 'undefined') return;
		const attrs = [
			`${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
			`Path=${path}`,
			`Max-Age=${maxAge}`,
			`SameSite=${sameSite}`
		];
		if (options.secure) attrs.push('Secure');
		document.cookie = attrs.join('; ');
	}

	function remove(name: string): void {
		if (typeof document === 'undefined') return;
		document.cookie = `${encodeURIComponent(name)}=; Path=${path}; Max-Age=0; SameSite=${sameSite}`;
	}

	return { get, set, remove };
}

/** One entry in an imperative `create_overlay_stack`. */
export type OverlayEntry<Payload, Result = unknown> = {
	readonly id: string;
	readonly payload: Payload;
	readonly resolve: (result: Result | undefined) => void;
};

/**
 * Imperative LIFO overlay/modal stack manager: `open(payload)` returns a Promise that settles
 * when `close(id, result)` or `Escape` dismisses that overlay layer.
 */
export function create_overlay_stack<Payload, Result = unknown>() {
	let seq = 0;
	let stack = $state.raw<readonly OverlayEntry<Payload, Result>[]>([]);

	function close(id: string, result?: Result): void {
		const entry = stack.find((item) => item.id === id);
		if (entry === undefined) return;
		stack = stack.filter((item) => item.id !== id);
		entry.resolve(result);
	}

	function close_top(result?: Result): void {
		const top = stack.at(-1);
		if (top !== undefined) close(top.id, result);
	}

	function close_all(): void {
		const items = stack;
		stack = [];
		for (let i = items.length - 1; i >= 0; i--) {
			items[i]?.resolve(undefined);
		}
	}

	function open(payload: Payload): {
		readonly id: string;
		readonly promise: Promise<Result | undefined>;
	} {
		const id = `overlay-${++seq}`;
		let resolveEntry: (value: Result | undefined) => void = () => {};
		const promise = new Promise<Result | undefined>((resolve) => {
			resolveEntry = resolve;
		});
		stack = [...stack, { id, payload, resolve: resolveEntry }];
		return { id, promise };
	}

	create_dismiss({
		open: () => stack.length > 0,
		escape: true,
		outside: false,
		on_dismiss: () => close_top(undefined)
	});

	return {
		get stack() {
			return stack;
		},
		get top() {
			return stack.at(-1) ?? null;
		},
		get count() {
			return stack.length;
		},
		open,
		close,
		close_top,
		close_all
	};
}
