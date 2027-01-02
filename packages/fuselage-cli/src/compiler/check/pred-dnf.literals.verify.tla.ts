// Direct-import formal verification of production `pred-dnf.kernel.ts` on how a literal is spelled.
// The kernel does not know a field's kind, so what it says of two literals must hold whatever the kind is: '9' is before
// '10' as a decimal and after it as text; '10', '10.00' and 10 are one decimal, 'A@x.sg' and 'a@x.sg' one address, and
// an instant or a time has many spellings. Proves a pair is called disjoint only where every kind agrees, and that it
// is called so where they do.
// Bounds: sixteen literals, each beside those of its own kind and one of another, under every pair of operators.
import { predicatesDisjoint } from './pred-dnf.kernel.ts';

type Literal =
	| 'number 10'
	| '9'
	| '10'
	| '10.00'
	| '-10'
	| '500'
	| '2026-01-01'
	| '2026-01-02'
	| '2026-01-01T09:00:00+08:00'
	| '2026-01-01T01:00:00Z'
	| '2026-01-01T01:00:00.500Z'
	| '10:00'
	| '10:00:00'
	| 'A@x.sg'
	| 'a@x.sg'
	| 'draft';
type Kind = 'decimal' | 'day' | 'instant' | 'time' | 'word';

let literal: Literal = '9';

export function write(next: Literal) {
	literal = next;
}

/**
 * Each literal's kind and where it stands in it, a smaller place being an earlier value: its amount, its day, its
 * milliseconds, its letters without their case; then where it stands as text, by code points (a number is no text).
 */
const PLACES: { readonly [L in Literal]: readonly [Kind, place: number, text: number | null] } = {
	'number 10': ['decimal', 10, null],
	'-10': ['decimal', -10, 0],
	'10': ['decimal', 10, 1],
	'10.00': ['decimal', 10, 2],
	'10:00': ['time', 36_000_000, 3],
	'10:00:00': ['time', 36_000_000, 4],
	'2026-01-01': ['day', 1, 5],
	'2026-01-01T01:00:00.500Z': ['instant', 3_600_500, 6],
	'2026-01-01T01:00:00Z': ['instant', 3_600_000, 7],
	'2026-01-01T09:00:00+08:00': ['instant', 3_600_000, 8],
	'2026-01-02': ['day', 2, 9],
	'500': ['decimal', 500, 10],
	'9': ['decimal', 9, 11],
	'A@x.sg': ['word', 0, 12],
	'a@x.sg': ['word', 0, 13],
	draft: ['word', 1, 14]
};
const LITERALS: readonly Literal[] = [
	'number 10',
	'-10',
	'10',
	'10.00',
	'10:00',
	'10:00:00',
	'2026-01-01',
	'2026-01-01T01:00:00.500Z',
	'2026-01-01T01:00:00Z',
	'2026-01-01T09:00:00+08:00',
	'2026-01-02',
	'500',
	'9',
	'A@x.sg',
	'a@x.sg',
	'draft'
];
/** How one place stands to the other: before it, at it, or after it. */
type Stand = -1 | 0 | 1;
const stand = (one: number, other: number): Stand => (one < other ? -1 : one > other ? 1 : 0);
/** How the two stand in each kind that takes both: as what they are, and as text. */
const stands = (one: Literal, other: Literal): readonly Stand[] => {
	const [kind, place, text] = PLACES[one];
	const [otherKind, otherPlace, otherText] = PLACES[other];
	return [
		...(kind === otherKind ? [stand(place, otherPlace)] : []),
		...(text !== null && otherText !== null ? [stand(text, otherText)] : [])
	];
};
/**
 * The pairs of operators some value meets, `x <op> one` and `x <op> other`, by how `one` stands to `other`. Two that
 * look the same way are always met, far enough along.
 */
const MET: { readonly [S in Stand]: readonly string[] } = {
	[-1]: ['eq lt', 'eq lte', 'gt eq', 'gte eq', 'gt lt', 'gt lte', 'gte lt', 'gte lte'],
	0: ['eq eq', 'eq gte', 'eq lte', 'gte eq', 'lte eq', 'gte lte', 'lte gte'],
	1: ['eq gt', 'eq gte', 'lt eq', 'lte eq', 'lt gt', 'lt gte', 'lte gt', 'lte gte']
};
const OPS = ['eq', 'gt', 'gte', 'lt', 'lte'] as const;
type Op = (typeof OPS)[number];
const met = (a: Op, b: Op, how: readonly Stand[]): boolean =>
	(a.startsWith('g') && b.startsWith('g')) ||
	(a.startsWith('l') && b.startsWith('l')) ||
	how.some((each) => MET[each].includes(`${a} ${b}`));
const value = (of: Literal): string | number => (of === 'number 10' ? 10 : of);
const disjoint = (a: Op, one: Literal, b: Op, other: Literal): boolean =>
	predicatesDisjoint({ x: { [a]: value(one) } }, { x: { [b]: value(other) } });
/** The literals worth setting beside this one: the others of its kind, and a word. (Beside itself a range is exact.) */
const beside = (): readonly Literal[] =>
	LITERALS.filter(
		(other) => other !== literal && (other === 'draft' || PLACES[other][0] === PLACES[literal][0])
	);

/** Two conditions that a value of some kind meets are never called disjoint. */
export function aValueOfSomeKindThatMeetsBothIsNeverLost() {
	return beside().every((other) => {
		const how = stands(literal, other);
		return OPS.every((a) => OPS.every((b) => !met(a, b, how) || !disjoint(a, literal, b, other)));
	});
}

const clock = (one: Literal): boolean => PLACES[one][0] === 'instant' || PLACES[one][0] === 'time';
/** A list and an equality tell any two literals apart that no kind reads as one value; readings of a clock stay open. */
export function equalityTellsOtherValuesApart() {
	return LITERALS.every((other) => {
		if (literal !== other && clock(literal) && clock(other)) return true;
		const apart = !stands(literal, other).includes(0);
		const [one, two] = [value(literal), value(other)];
		return (
			disjoint('eq', literal, 'eq', other) === apart &&
			predicatesDisjoint({ x: { in: [one] } }, { x: two }) === apart &&
			predicatesDisjoint({ x: { in: [one] } }, { x: { in: [two] } }) === apart
		);
	});
}

/** Pairs that every kind orders alike, the earlier first. */
const ORDERED_ALIKE: readonly (readonly [Literal, Literal])[] = [
	['2026-01-01', '2026-01-02'],
	['10', '500'],
	['-10', '9'],
	['-10', '10.00']
];
/** A range is decided at the literal itself, and between two literals that every kind orders alike. */
export function aRangeIsDecidedWhereEveryKindAgrees() {
	const decided = (one: Literal, other: Literal): boolean => {
		const how = stands(one, other);
		return OPS.every((a) => OPS.every((b) => disjoint(a, one, b, other) === !met(a, b, how)));
	};
	return (
		decided(literal, literal) &&
		ORDERED_ALIKE.every(
			([one, other]) => one !== literal || (decided(one, other) && decided(other, one))
		)
	);
}
