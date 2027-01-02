// Direct-import formal verification of production `pred-dnf.kernel.ts` `predicatesDisjoint` against rows.
// Proves the answer exact where the predicates hold literals only: two are disjoint when no row is in both, and only then.
// Those on a text, joined, or that no row meets are in `pred-dnf.joined.verify.tla.ts`, and parts that literals do not
// decide in `pred-dnf.open.verify.tla.ts`.
// Bounds: every row of a number (null, and each side of 0, 1 and 2) and a text (null, a, b); each predicate that
// begins with the number against every one of the table below.
import { predicatesDisjoint } from './pred-dnf.kernel.ts';

type Decided =
	| 'everything'
	| 'n_is_0'
	| 'n_is_1_short'
	| 'n_is_2'
	| 'n_not_1'
	| 'n_negated_1'
	| 'n_negated_1_short'
	| 'n_negated_not_1'
	| 'n_in_0_1'
	| 'n_in_1_2'
	| 'n_in_2'
	| 'n_in_1_2_short'
	| 'n_not_in_1'
	| 'n_negated_in_1_2'
	| 'n_negated_in_1_2_short'
	| 'n_over_1'
	| 'n_over_2'
	| 'n_from_1'
	| 'n_from_2'
	| 'n_under_1'
	| 'n_under_2'
	| 'n_to_1'
	| 'n_to_0'
	| 'n_from_1_under_2'
	| 'n_null'
	| 'n_null_short'
	| 'n_not_null'
	| 'n_negated_null'
	| 'n_negated_null_short'
	| 'n_negated_not_null'
	| 's_is_a'
	| 's_is_b_short'
	| 's_not_a'
	| 's_in_a_b'
	| 'n_is_1_and_s_is_a'
	| 'and_n_is_1_s_not_a'
	| 'or_n_is_0_s_is_a'
	| 'or_in_or'
	| 's_is_a_beside_or'
	| 'or_beside_s_is_b'
	| 'or_with_a_dead_arm'
	| 'or_with_an_empty_or'
	| 'no_row_two_values'
	| 'no_row_outside_its_list'
	| 'no_row_in_an_empty_list'
	| 'no_row_over_under'
	| 'no_row_in_an_empty_or'
	| 'no_row_in_an_empty_or_after_s_is_a'
	| 'no_row_in_an_empty_or_before_s_is_a'
	| 'no_row_in_an_or_of_dead_arms';

let decided: Decided = 'everything';

export function takeDecided(next: Decided) {
	if (next !== 'everything' && !next.startsWith('n_')) return;
	decided = next;
}

type Where = Readonly<Record<string, unknown>>;
type N = number | null;
/** A predicate as a policy writes it, and the rows it holds of, as a set: one bit a row. */
type Case = readonly [where: Where, rows: number];

const TEXTS = [null, 'a', 'b'] as const;
type S = (typeof TEXTS)[number];
const NUMBERS = [null, -1, 0, 0.5, 1, 1.5, 2, 3] as const;
const of = (where: Where, holds: (n: N, s: S) => boolean): Case => {
	let rows = 0;
	NUMBERS.forEach((n, i) => {
		TEXTS.forEach((s, j) => {
			if (holds(n, s)) rows += 2 ** (i * TEXTS.length + j);
		});
	});
	return [where, rows];
};

/** Predicates of literals only. `ne`, a negated literal and a negated list hold of a null, as `IS DISTINCT FROM` does. */
const DECIDED: { readonly [D in Decided]: Case } = {
	everything: of({}, () => true),
	n_is_0: of({ n: { eq: 0 } }, (n) => n === 0),
	n_is_1_short: of({ n: 1 }, (n) => n === 1),
	n_is_2: of({ n: { eq: 2 } }, (n) => n === 2),
	n_not_1: of({ n: { ne: 1 } }, (n) => n !== 1),
	n_negated_1: of({ not: { n: { eq: 1 } } }, (n) => n !== 1),
	n_negated_1_short: of({ not: { n: 1 } }, (n) => n !== 1),
	n_negated_not_1: of({ not: { n: { ne: 1 } } }, (n) => n === 1),
	n_in_0_1: of({ n: { in: [0, 1] } }, (n) => n === 0 || n === 1),
	n_in_1_2: of({ n: { in: [1, 2] } }, (n) => n === 1 || n === 2),
	n_in_2: of({ n: { in: [2] } }, (n) => n === 2),
	n_in_1_2_short: of({ n: [1, 2] }, (n) => n === 1 || n === 2),
	n_not_in_1: of({ not: { n: { in: [1] } } }, (n) => n !== 1),
	n_negated_in_1_2: of({ not: { n: { in: [1, 2] } } }, (n) => n !== 1 && n !== 2),
	n_negated_in_1_2_short: of({ not: { n: [1, 2] } }, (n) => n !== 1 && n !== 2),
	n_over_1: of({ n: { gt: 1 } }, (n) => n !== null && n > 1),
	n_over_2: of({ n: { gt: 2 } }, (n) => n !== null && n > 2),
	n_from_1: of({ n: { gte: 1 } }, (n) => n !== null && n >= 1),
	n_from_2: of({ n: { gte: 2 } }, (n) => n !== null && n >= 2),
	n_under_1: of({ n: { lt: 1 } }, (n) => n !== null && n < 1),
	n_under_2: of({ n: { lt: 2 } }, (n) => n !== null && n < 2),
	n_to_1: of({ n: { lte: 1 } }, (n) => n !== null && n <= 1),
	n_to_0: of({ n: { lte: 0 } }, (n) => n !== null && n <= 0),
	n_from_1_under_2: of({ n: { gte: 1, lt: 2 } }, (n) => n !== null && n >= 1 && n < 2),
	n_null: of({ n: { is_null: true } }, (n) => n === null),
	n_null_short: of({ n: null }, (n) => n === null),
	n_not_null: of({ n: { is_null: false } }, (n) => n !== null),
	n_negated_null: of({ not: { n: { is_null: true } } }, (n) => n !== null),
	n_negated_null_short: of({ not: { n: null } }, (n) => n !== null),
	n_negated_not_null: of({ not: { n: { is_null: false } } }, (n) => n === null),
	s_is_a: of({ s: { eq: 'a' } }, (_, s) => s === 'a'),
	s_is_b_short: of({ s: 'b' }, (_, s) => s === 'b'),
	s_not_a: of({ s: { ne: 'a' } }, (_, s) => s !== 'a'),
	s_in_a_b: of({ s: { in: ['a', 'b'] } }, (_, s) => s !== null),
	n_is_1_and_s_is_a: of({ n: 1, s: 'a' }, (n, s) => n === 1 && s === 'a'),
	and_n_is_1_s_not_a: of(
		{ and: [{ n: { eq: 1 } }, { s: { ne: 'a' } }] },
		(n, s) => n === 1 && s !== 'a'
	),
	or_n_is_0_s_is_a: of({ or: [{ n: 0 }, { s: 'a' }] }, (n, s) => n === 0 || s === 'a'),
	or_in_or: of(
		{ or: [{ or: [{ n: 0 }, { n: 1 }] }, { n: { gt: 2 } }] },
		(n) => n === 0 || n === 1 || n === 3
	),
	s_is_a_beside_or: of(
		{ s: 'a', or: [{ n: 0 }, { n: 1 }] },
		(n, s) => s === 'a' && (n === 0 || n === 1)
	),
	or_beside_s_is_b: of(
		{ or: [{ n: 1 }, { n: 2 }], s: 'b' },
		(n, s) => s === 'b' && (n === 1 || n === 2)
	),
	or_with_a_dead_arm: of({ or: [{ n: { gt: 2, lt: 1 } }, { n: 2 }] }, (n) => n === 2),
	or_with_an_empty_or: of({ or: [{ or: [] }, { n: 2 }] }, (n) => n === 2),
	no_row_two_values: of({ and: [{ n: 0 }, { n: 1 }] }, () => false),
	no_row_outside_its_list: of({ n: { eq: 0, in: [1, 2] } }, () => false),
	no_row_in_an_empty_list: of({ n: { in: [] } }, () => false),
	no_row_over_under: of({ n: { gt: 2, lt: 1 } }, () => false),
	no_row_in_an_empty_or: of({ or: [] }, () => false),
	no_row_in_an_empty_or_after_s_is_a: of({ s: 'a', or: [] }, () => false),
	no_row_in_an_empty_or_before_s_is_a: of({ or: [], s: 'a' }, () => false),
	no_row_in_an_or_of_dead_arms: of({ s: 'a', or: [{ n: { gt: 2, lt: 1 } }] }, () => false)
};
/** (a function: as a constant worked out from another it makes the checker take a third longer) */
const allDecided = (): readonly Case[] => Object.values(DECIDED);
const meet = (a: Case, b: Case): boolean => (a[1] & b[1]) !== 0;

/** Between two predicates of literals, disjoint is exactly "no row is in both". */
export function disjointIsExactlyNoRowInBoth() {
	const one = DECIDED[decided];
	return allDecided().every((other) => predicatesDisjoint(one[0], other[0]) === !meet(one, other));
}
