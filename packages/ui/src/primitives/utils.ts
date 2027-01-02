import { UI_TEXT, type UiTextKey } from '../i18n.js';
export { ui_text_for, type UiTextKey } from '../i18n.js';
import { type ClassValue, clsx } from 'clsx';
import { getContext, onDestroy, setContext } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { extendTailwindMerge } from 'tailwind-merge';

const merge = extendTailwindMerge({
	extend: {
		classGroups: {
			'font-size': [
				{
					text: [
						'display',
						'title',
						'section',
						'subhead',
						'lede',
						'heading',
						'micro',
						'tiny',
						'overline',
						'label',
						'meta',
						'eyebrow',
						'body',
						'caption'
					]
				}
			]
		}
	}
});

/** Joins class names and merges conflicting Tailwind classes (the last wins). */
export function cn(...inputs: ClassValue[]) {
	return merge(clsx(inputs));
}

/** Merges attribute/event bags left-to-right: classes concatenate, event handlers chain, other keys overwrite. */
export function merge_props(
	...sources: readonly (Record<string, unknown> | undefined)[]
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const source of sources) {
		if (source === undefined) continue;
		for (const sym of Object.getOwnPropertySymbols(source)) {
			const val = Reflect.get(source, sym);
			if (val !== undefined) Reflect.set(out, sym, val);
		}
		for (const [key, value] of Object.entries(source)) {
			if (value === undefined) continue;
			const prev = out[key];
			if (key === 'class' && typeof prev === 'string' && typeof value === 'string') {
				out[key] = cn(prev, value);
			} else if (
				key.startsWith('on') &&
				typeof prev === 'function' &&
				typeof value === 'function'
			) {
				out[key] = (...args: unknown[]) => {
					prev(...args);
					value(...args);
				};
			} else {
				out[key] = value;
			}
		}
	}
	return out;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const firstOf = (word: string, count: number) =>
	Array.from(graphemes.segment(word), ({ segment }) => segment)
		.slice(0, count)
		.join('');
const NAME_SUFFIXES: ReadonlySet<string> = new Set([
	'jr',
	'jr.',
	'sr',
	'sr.',
	'ii',
	'iii',
	'iv',
	'v'
]);
/**
 * A name's initials, for an avatar without a photo, by grapheme so an accent or an emoji stays whole: the first and the
 * last word's (a suffix such as `Jr.` or `III` skipped), or the first two of a single word (`林小明` gives `林小`). With
 * `count` 1, the first alone. Empty for a blank name.
 */
export function initials(name: string, count: 1 | 2 = 2): string {
	const words = name.trim().split(/\s+/).filter(Boolean);
	const named = words.filter((word) => !NAME_SUFFIXES.has(word.toLowerCase()));
	const [first, ...rest] = named.length > 0 ? named : words;
	if (first === undefined) return '';
	const last = rest.at(-1);
	return (
		count === 2 && last !== undefined ? firstOf(first, 1) + firstOf(last, 1) : firstOf(first, count)
	).toUpperCase();
}

/** A byte count as short text in binary units (`512.0 B`, `12.0 KB`, `3.4 MB`); `0 B` for none. */
export function format_file_size(bytes: number): string {
	if (bytes === 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB'];
	const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
	return `${(bytes / Math.pow(1024, unit)).toFixed(1)} ${units[unit]}`;
}

export type WithoutChild<T> = T extends { child?: unknown } ? Omit<T, 'child'> : T;
export type WithoutChildren<T> = T extends { children?: unknown } ? Omit<T, 'children'> : T;
export type WithoutChildrenOrChild<T> = WithoutChildren<WithoutChild<T>>;
export type WithElementRef<T, U extends HTMLElement = HTMLElement> = T & {
	/** The rendered element; bindable (`bind:ref`). */
	ref?: U | null;
};

/** A tick the finger feels where the platform allows it (Android); a no-op elsewhere, never relied on. */
export type HapticKind = 'tap' | 'success' | 'warning';
const PATTERNS: Readonly<Record<HapticKind, readonly number[]>> = {
	tap: [10],
	success: [10, 40, 10],
	warning: [30]
};
export const haptic = (kind: HapticKind = 'tap'): void => {
	if ('navigator' in globalThis && 'vibrate' in navigator) navigator.vibrate([...PATTERNS[kind]]);
};

/**
 * A media query whose every reader hears of a change. Chromium sends no `change` to a list whose new answer was read
 * before the page was laid out again, so Svelte's `MediaQuery`, one list both read and listened to, leaves every other
 * reader at the old answer after one early read. The list listened to here is never read.
 */
const media = (query: string): { readonly current: boolean } => {
	// rendered on the server: no screen to ask
	if (typeof window === 'undefined') return { current: false };
	const answer = window.matchMedia(query);
	const changes = window.matchMedia(query);
	const subscribe = createSubscriber((update) => {
		changes.addEventListener('change', update);
		return () => changes.removeEventListener('change', update);
	});
	return {
		get current() {
			subscribe();
			return answer.matches;
		}
	};
};
/** The one width question a component may ask; the same 48rem `base.css` restates. */
export const narrowViewport = media('(max-width: 47.999rem)');
/** A finger is the main pointer; the same query `base.css` restates. */
export const coarsePointer = media('(pointer: coarse)');
/** The main input cannot hover; the same query `base.css` restates. */
export const noHover = media('(hover: none)');

const TEXT = Symbol.for('norbital.ui.text');
/** Static or reactive provider of the kit's chrome strings. */
export type UiTextSource =
	Partial<Record<UiTextKey, string>> | (() => Partial<Record<UiTextKey, string>>);
type BrowserTextEntry = { readonly source: UiTextSource };
const browserUiTextStack: BrowserTextEntry[] = [];
/** Sets the kit's chrome strings for everything beneath (the shell passes the workspace locale's text once). */
export const set_ui_text = (text: UiTextSource) => {
	if (typeof document !== 'undefined') {
		const entry: BrowserTextEntry = { source: text };
		browserUiTextStack.push(entry);
		onDestroy(() => {
			const idx = browserUiTextStack.lastIndexOf(entry);
			if (idx !== -1) browserUiTextStack.splice(idx, 1);
		});
	}
	return setContext(TEXT, text);
};
/** Context map carrying the active browser `ui_text` for overlays mounted directly on `document.body`. */
export const ui_text_context = (): Map<symbol, unknown> | undefined => {
	if (typeof document === 'undefined') return undefined;
	const active = browserUiTextStack.at(-1);
	return active === undefined ? undefined : new Map([[TEXT, active.source]]);
};
/** Resolve once per component (it reads context); returns `t(key)`. */
export function ui_text(): (key: UiTextKey) => string {
	const source = getContext<UiTextSource | undefined>(TEXT);
	return (key) => {
		const text = typeof source === 'function' ? source() : source;
		return text?.[key] ?? UI_TEXT[key];
	};
}

const FIELD_CONTROL = Symbol.for('norbital.ui.field.control');
/**
 * A `Field` rendering an `editor` snippet, or a `FieldControl` given no `id`: the id its label points at, taken by the
 * first kit input beneath that has no id of its own, so the label names the control without the page wiring it.
 */
export function provideFieldControl(id: () => string): void {
	let taken = false;
	setContext(FIELD_CONTROL, () => (taken ? undefined : ((taken = true), id())));
}
/** The enclosing `Field`'s or `FieldControl`'s control id, once; `undefined` where none is offered or one took it. */
export const claimFieldControl = (): string | undefined =>
	getContext<(() => string | undefined) | undefined>(FIELD_CONTROL)?.();

/** How the controls beneath render: `readonly` shows each value as copyable text (no field chrome); `disabled` keeps the
 * field, muted and unfocusable. Readonly wins when both hold. */
export type Controls = { readonly readonly: boolean; readonly disabled: boolean };
const CONTROLS = Symbol.for('norbital.ui.controls');
const FREE: Controls = { readonly: false, disabled: false };
/** The enclosing `Form`'s or `Field`'s control mode; editable outside any. */
export const use_controls = (): Controls => getContext<Controls | undefined>(CONTROLS) ?? FREE;
/** Hands a control mode to every control beneath; a member `own` leaves `undefined` inherits the enclosing one. Readonly
 * only adds: a `readonly={false}` beneath a readonly form (a viewed record) stays readonly. Only a form's own boundary
 * (`boundary`: a create sheet opened inside a readonly form) starts afresh. */
export function provideControls(
	own: () => { readonly?: boolean | null | undefined; disabled?: boolean | null | undefined },
	boundary = false
): Controls {
	const parent = use_controls();
	return setContext(CONTROLS, {
		get readonly() {
			const mine = own().readonly;
			return boundary ? (mine ?? parent.readonly) : mine === true || parent.readonly;
		},
		get disabled() {
			return own().disabled ?? parent.disabled;
		}
	});
}
