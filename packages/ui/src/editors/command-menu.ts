import type { ReadError } from '../client/contract.js';
import type { Effect } from 'effect';

// The command menu's text model, pure so the keyboard flow is testable without a DOM: which trigger owns the caret,
// and what the text becomes when an item is picked. The text stays a plain string; nothing is token-aware.

/** An atomic removable inline badge inside `RichComposer` (a `@mention`, `#ticket`, or workspace reference). */
export type ComposerChip = {
	/** Optional machine identifier carried alongside the serialized text (e.g. mentioned user id). */
	readonly id?: string;
	/** Visual style of the inline badge: `'mention'` (`@person`), `'ticket'` (`#12 title`), or `'ref'` (workspace link). */
	readonly kind: 'mention' | 'ticket' | 'ref';
	/** Visible primary label inside the badge (e.g. `@Alice Tan`, `#12`, `@Acme`). */
	readonly label: string;
	/** Optional muted secondary label inside the badge (e.g. ticket title). */
	readonly sublabel?: string;
	/** Exact serialized string emitted into the composer's plain-text `value` (e.g. `@Alice Tan`, `#12`, `[@Acme](customers/c1)`). */
	readonly text: string;
};

/** One row of the menu. Picking it replaces the trigger and its query with `chip` or `insert`, or runs `run`, or both. */
export type CommandItem = {
	id: string;
	label: string;
	description?: string;
	icon?: string;
	group?: string;
	/** A visible scope hint or unavailable capability; cannot be picked. */
	disabled?: boolean;
	/** The text that replaces `<char><query>`; default `<char><label> `. `run` alone removes the trigger text. */
	insert?: string;
	/** When set, `RichComposer` inserts an atomic removable WYSIWYG badge instead of plain text. */
	chip?: ComposerChip;
	/** Keep the menu open after inserting a scope, then search its records. */
	keep?: boolean;
	/** Optional deeper search, selected with Tab, → or the row's explore button. Enter picks the item itself. */
	drill?: { insert: string; label: string };
	/** Return from an explicit search scope; Escape or Backspace in its empty query uses this row. */
	back?: boolean;
	/** Children revealed beneath their expanded manifest entity. */
	depth?: 1;
	run?(): void;
};
/**
 * A character that opens the menu. `start` is where it counts: `text` only as the first character (an agent
 * command), `line` at a line's start, `word` after whitespace or at the start (a mention; never inside an email).
 */
export type CommandTrigger = {
	char: string;
	start: 'text' | 'line' | 'word';
	/** Whether queries may span spaces: `false` (default) dismisses on Space; a function allows spaces only for active scopes. */
	spaces?: boolean | ((query: string) => boolean);
	items(query: string): Effect.Effect<readonly CommandItem[], ReadError | Error>;
};
export type Found = { trigger: CommandTrigger; start: number; query: string };

/** Longest query still read as a search; past it the character is prose. */
const LIMIT = 256;

/** The nearest valid trigger on this line; only search triggers keep a multiword query. */
export function findTrigger(
	text: string,
	caret: number,
	triggers: readonly CommandTrigger[]
): Found | null {
	for (let i = caret - 1; i >= 0 && caret - i <= LIMIT + 1; i -= 1) {
		const c = text[i];
		if (c === undefined) continue;
		if (c === '\n' || c === '\r') return null;
		const trigger = triggers.find((t) => t.char === c);
		if (trigger === undefined) continue;
		const before = text.slice(0, i);
		const ok =
			!/^[\s\u00A0]/.test(text.slice(i + 1, caret)) &&
			(trigger.start === 'text'
				? i === 0
				: trigger.start === 'line'
					? /(^|\n)[ \t\u00A0]*$/.test(before)
					: i === 0 || /[\s\u00A0(]$/.test(before));
		// a trigger character that does not count here is part of the query (`@employees/Ali` under a line-start `/`)
		if (ok) {
			const query = text.slice(i + 1, caret).replaceAll('\u00A0', ' ');
			const allowSpaces =
				typeof trigger.spaces === 'function' ? trigger.spaces(query) : trigger.spaces === true;
			return !allowSpaces && /\s/.test(query) ? null : { trigger, start: i, query };
		}
	}
	return null;
}

/** The text after picking `item` for `found` with the caret at `caret`, and where the caret lands. */
export function applyItem(
	text: string,
	found: Found,
	caret: number,
	item: CommandItem
): { text: string; caret: number } {
	const insert =
		item.insert ?? (item.run === undefined ? `${found.trigger.char}${item.label} ` : '');
	const after = text.slice(caret);
	return { text: text.slice(0, found.start) + insert + after, caret: found.start + insert.length };
}

/** Rows whose label or description contains `query`, case-insensitively. */
export const filterItems = (items: readonly CommandItem[], query: string) => {
	const q = query.toLowerCase();
	return items.filter((i) => `${i.label} ${i.description ?? ''}`.toLowerCase().includes(q));
};

/** The caret's viewport box inside a textarea, measured on a hidden mirror with the same text metrics. */
export function caretRect(ta: HTMLTextAreaElement, position: number): DOMRect {
	const style = getComputedStyle(ta);
	const mirror = document.createElement('div');
	for (const p of [
		'box-sizing',
		'width',
		'border-top-width',
		'border-right-width',
		'border-bottom-width',
		'border-left-width',
		'padding-top',
		'padding-right',
		'padding-bottom',
		'padding-left',
		'font-family',
		'font-size',
		'font-weight',
		'font-style',
		'letter-spacing',
		'line-height',
		'text-transform',
		'word-spacing',
		'tab-size'
	])
		mirror.style.setProperty(p, style.getPropertyValue(p));
	Object.assign(mirror.style, {
		position: 'absolute',
		visibility: 'hidden',
		top: '0',
		left: '-9999px',
		whiteSpace: 'pre-wrap',
		overflowWrap: 'break-word'
	});
	mirror.textContent = ta.value.slice(0, position);
	const mark = document.createElement('span');
	mark.textContent = '​';
	mirror.append(mark);
	document.body.append(mirror);
	const box = ta.getBoundingClientRect();
	const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
	const rect = new DOMRect(
		box.left + mark.offsetLeft - ta.scrollLeft,
		box.top + mark.offsetTop - ta.scrollTop,
		1,
		line
	);
	mirror.remove();
	return rect;
}
