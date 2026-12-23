// A reply being written, at a steady pace. Its text arrives in lumps, one a save (`streamFlushMs`); shown as they
// land, the page stands still and then jumps. Each lump is revealed over about the time the next one takes to come.
import { watch } from '@norbital-ai/ui/behaviors';
import { MediaQuery } from 'svelte/reactivity';

/** A lump is revealed over the gap before it, within these bounds. */
const GAP_MS = { least: 400, most: 1_500 } as const;

/** `text` without a table at its end that is still a header, and without that table's unfinished row. */
function wholeTable(text: string): string {
	const last = text.lastIndexOf('\n') + 1,
		row = (from: number, to: number) => /^[ \t]*\|/.test(text.slice(from, to));
	const open = row(last, text.length);
	if (last === 0 || (!open && last < text.length)) return open ? '' : text;
	const above = text.lastIndexOf('\n', last - 2) + 1;
	if (!row(above, last)) return open ? text.slice(0, last) : text;
	const header = above === 0 || !row(text.lastIndexOf('\n', above - 2) + 1, above);
	return text.slice(0, header ? above : last);
}

/**
 * The first `length` characters of `text` as they can be read: whole words, a table once its header row is complete, no
 * link cut in half or marker without its line, and an open emphasis or code span closed.
 */
export function readable(text: string, length: number): string {
	const words = text
		.slice(0, length)
		.replace(length < text.length ? /[\w'*_`~|]+$/ : /[*_`~]+$/, '');
	// inside a fence everything is literal
	if ((words.match(/^\s*```/gm)?.length ?? 0) % 2 === 1) return words;
	const shown = wholeTable(words)
		.replace(/!?\[[^\]\n]{0,200}(?:\](?:\([^)\n]*)?)?$/, '')
		.replace(/(^|\n)[ \t]*(?:[-+*#=>]+|\d+[.)]?)[ \t]*$/, '$1')
		.trimEnd();
	const prose = shown.slice(shown.lastIndexOf('\n') + 1).replaceAll(/`[^`]*`/g, '');
	if (prose.includes('`')) return `${shown}\``;
	return (prose.split('**').length - 1) % 2 === 1 ? `${shown}**` : shown;
}

/** The part of a reply to show now. One already here when the row mounts is shown whole. */
export function paced(source: () => { readonly text: string; readonly writing: boolean }): {
	readonly text: string;
} {
	const still = new MediaQuery('prefers-reduced-motion: reduce');
	let length = $state(source().text.length),
		landed = performance.now();
	watch(
		() => source().text,
		(text) => {
			const from = length,
				now = performance.now(),
				over = Math.min(GAP_MS.most, Math.max(GAP_MS.least, now - landed));
			landed = now;
			if (still.current || text.length <= from) {
				length = text.length;
				return;
			}
			let frame = requestAnimationFrame(function reveal(at) {
				length = Math.min(
					text.length,
					from + Math.ceil(((text.length - from) * Math.max(0, at - now)) / over)
				);
				if (length < text.length) frame = requestAnimationFrame(reveal);
			});
			return () => cancelAnimationFrame(frame);
		},
		{ lazy: true }
	);
	return {
		get text() {
			const { text, writing } = source();
			return writing || length < text.length ? readable(text, length) : text;
		}
	};
}
