// Direct-import formal verification of production `semantics.kernel.ts` `matchLike`.
// Proves the linear matcher answers as SQL's ILIKE is defined: `%` any run, `_` any one character, `\` the next
// character itself, letters without case. Bounds: every pattern of up to three of a, B, %, _ and \, against every text
// of up to three of A, b, % and _.
import { matchLike } from './semantics.kernel.ts';

type Glyph = 'none' | 'a' | 'B' | 'percent' | 'underscore' | 'backslash';

let first: Glyph = 'none';
let second: Glyph = 'none';
let third: Glyph = 'none';

/** (a pattern of fewer is told once, its characters first; and from the empty one alone) */
export function pattern(a: Glyph, b: Glyph, c: Glyph) {
	if (first !== 'none' || (a === 'none' && b !== 'none') || (b === 'none' && c !== 'none')) return;
	first = a;
	second = b;
	third = c;
}

const text = (glyph: Glyph): string =>
	glyph === 'none'
		? ''
		: glyph === 'percent'
			? '%'
			: glyph === 'underscore'
				? '_'
				: glyph === 'backslash'
					? '\\'
					: glyph;
const LETTERS = ['A', 'b', '%', '_'];
const longer = (texts: readonly string[]): readonly string[] =>
	texts.flatMap((start) => LETTERS.map((letter) => start + letter));
const ONE = longer(['']),
	TWO = longer(ONE);
const TEXTS: readonly string[] = ['', ...ONE, ...TWO, ...longer(TWO)];

/** LIKE as it is defined, one pattern character at a time; a `\` that ends the pattern is itself. */
const like = (p: string, s: string): boolean => {
	if (p === '') return s === '';
	const head = p.slice(0, 1),
		rest = p.slice(1);
	if (head === '%') return like(rest, s) || (s !== '' && like(p, s.slice(1)));
	if (s === '') return false;
	if (head === '_') return like(rest, s.slice(1));
	if (head === '\\' && rest !== '')
		return s.slice(0, 1) === rest.slice(0, 1) && like(rest.slice(1), s.slice(1));
	return s.slice(0, 1) === head && like(rest, s.slice(1));
};

export function theLinearMatcherIsIlike() {
	const p = text(first) + text(second) + text(third);
	return TEXTS.every((s) => matchLike(p, s) === like(p.toLowerCase(), s.toLowerCase()));
}
