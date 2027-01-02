// Direct-import formal verification of production `predicate.kernel.ts` on what a predicate and a scope become.
// Proves normalization keeps PostgreSQL's answer on every row (unknown included), leaves no constant, no nested `and` in
// an `and` and no connective of one part; that a scope is refused exactly when its arms hold of no row and unrestricted
// exactly when one holds of every row; and that two scopes together keep the rows both keep.
// Bounds: two conditions over six rows that make them true, false and unknown; every `and`, `or` and `not` of two of the
// trees below.
import {
	intersectScopePredicates,
	isScopeUnrestricted,
	normalizeConjunction,
	normalizeDisjunction,
	normalizePredicate,
	resolveScopeArms,
	type ResolvedScope
} from './predicate.kernel.ts';
import type { Pred } from '../ir.ts';

type Tree =
	| 'true'
	| 'false'
	| 'a'
	| 'b'
	| 'and'
	| 'or'
	| 'and_true'
	| 'and_false'
	| 'or_true'
	| 'or_false'
	| 'and_nothing'
	| 'or_nothing'
	| 'and_in_and'
	| 'or_in_or'
	| 'or_in_and'
	| 'and_in_or'
	| 'and_of_false_or'
	| 'or_of_true_and'
	| 'not_a'
	| 'not_not_a'
	| 'not_true'
	| 'not_false'
	| 'not_and_true'
	| 'not_or_of_false'
	| 'not_or_of_true';
type Outer = 'and' | 'or';

let outer: Outer = 'and';
let first: Tree = 'true';

export function connect(next: Outer, tree: Tree) {
	outer = next;
	first = tree;
}

const condition = (field: 'a' | 'b'): Pred => ({
	t: 'cmp',
	field,
	op: 'eq',
	arg: { _tag: 'Lit', value: 1 }
});
const A = condition('a');
const B = condition('b');
const T: Pred = { t: 'const', value: true };
const F: Pred = { t: 'const', value: false };
const and = (...of: readonly Pred[]): Pred => ({ t: 'and', of });
const or = (...of: readonly Pred[]): Pred => ({ t: 'or', of });
const not = (of: Pred): Pred => ({ t: 'not', of });

const TREES: { readonly [K in Tree]: Pred } = {
	true: T,
	false: F,
	a: A,
	b: B,
	and: and(A, B),
	or: or(A, B),
	and_true: and(T, A),
	and_false: and(A, F),
	or_true: or(A, T),
	or_false: or(F, A),
	and_nothing: and(),
	or_nothing: or(),
	and_in_and: and(A, and(T, B)),
	or_in_or: or(A, or(F, B)),
	or_in_and: and(A, or(A, B)),
	and_in_or: or(B, and(A, B)),
	and_of_false_or: and(or(F, F), A),
	or_of_true_and: or(and(T, T), A),
	not_a: not(A),
	not_not_a: not(not(A)),
	not_true: not(T),
	not_false: not(F),
	not_and_true: not(and(A, T)),
	not_or_of_false: not(or(F, F)),
	not_or_of_true: not(or(A, T))
};
const ALL: readonly Pred[] = Object.values(TREES);

/** SQL's truth value: null is unknown. */
type Sql = boolean | null;
type Row = { readonly a: Sql; readonly b: Sql };
const ROWS: readonly Row[] = [
	{ a: true, b: true },
	{ a: true, b: false },
	{ a: false, b: true },
	{ a: false, b: null },
	{ a: null, b: true },
	{ a: null, b: null }
];
/** What PostgreSQL answers; a negation is `NOT COALESCE(x, false)`. */
const sql = (p: Pred, row: Row): Sql => {
	switch (p.t) {
		case 'const':
			return p.value;
		case 'and': {
			const parts = p.of.map((part) => sql(part, row));
			return parts.includes(false) ? false : parts.includes(null) ? null : true;
		}
		case 'or': {
			const parts = p.of.map((part) => sql(part, row));
			return parts.includes(true) ? true : parts.includes(null) ? null : false;
		}
		case 'not':
			return sql(p.of, row) !== true;
		case 'cmp':
			return p.field === 'a' ? row.a : row.b;
		default:
			return null;
	}
};
/** Nothing left to fold below `p`: no constant, no connective of its own kind, none of fewer than two parts. */
const settled = (p: Pred, above?: Pred['t']): boolean => {
	switch (p.t) {
		case 'const':
			return above === undefined;
		case 'and':
		case 'or':
			return p.t !== above && p.of.length > 1 && p.of.every((part) => settled(part, p.t));
		case 'not':
			return settled(p.of, 'not');
		default:
			return true;
	}
};
const sameOnEveryRow = (one: Pred, other: Pred): boolean =>
	ROWS.every((row) => sql(one, row) === sql(other, row));
/** The tree of this state before each other one, so that all states together have every pair both ways round. */
const pairs = (): readonly (readonly Pred[])[] => ALL.map((other) => [TREES[first], other]);
const joined = (parts: readonly Pred[]): Pred => (outer === 'and' ? and(...parts) : or(...parts));

/** Whatever is folded away, each row is answered as it was, and nothing foldable is left. */
export function normalizationKeepsEveryAnswerAndLeavesNothingToFold() {
	return pairs().every((parts) => {
		const p = joined(parts);
		const normal = normalizePredicate(p);
		const negated = normalizePredicate(not(p));
		return (
			sameOnEveryRow(normal, p) &&
			settled(normal) &&
			settled(negated) &&
			(negated.t === 'not' || negated.t === 'const') &&
			sameOnEveryRow(negated, not(normal))
		);
	});
}

/** A conjunction and a disjunction of settled parts are settled: their own constants and nesting go, in order. */
export function aListOfPartsIsFoldedOneLevelDown() {
	const one = TREES[first];
	const fold = outer === 'and' ? normalizeConjunction : normalizeDisjunction;
	const nested = fold([one, joined([A, T, F, B])]);
	const kept = fold([joined([A, B]), not(A)]);
	return (
		sameOnEveryRow(fold([one, A]), joined([one, A])) &&
		nested.t === 'const' &&
		nested.value === (outer === 'or') &&
		kept.t === outer &&
		kept.of.length === 3 &&
		kept.of[0] === A &&
		kept.of[1] === B &&
		fold([]).t === 'const' &&
		sameOnEveryRow(fold([]), outer === 'and' ? T : F) &&
		fold([B]) === B
	);
}

const keeps = (scope: ResolvedScope, row: Row): boolean =>
	scope.kind === 'unscoped' || (scope.kind === 'predicate' && sql(scope.pred, row) === true);
const never = (p: Pred): boolean => ROWS.every((row) => sql(p, row) !== true);
const always = (p: Pred): boolean => ROWS.every((row) => sql(p, row) === true);

/** A reader's arms keep the rows any of them holds of; no arm at all keeps none. */
export function aScopeKeepsTheRowsAnArmHoldsOf() {
	if (outer !== 'or') return true;
	const lists = [[], [TREES[first]], ...pairs()];
	return (
		lists.every((arms) => {
			const scope = resolveScopeArms('scoped', arms);
			return (
				scope.kind === (arms.every(never) ? 'deny' : 'predicate') &&
				(scope.kind !== 'predicate' || settled(scope.pred)) &&
				isScopeUnrestricted(scope) === arms.some(always) &&
				ROWS.every((row) => keeps(scope, row) === arms.some((arm) => sql(arm, row) === true)) &&
				resolveScopeArms('raw', arms).kind === 'unscoped'
			);
		}) && isScopeUnrestricted(resolveScopeArms('scoped', undefined))
	);
}

/** Two levels together keep the rows both keep, whichever is the outer one. */
export function twoScopesKeepTheRowsBothKeep() {
	if (outer !== 'and') return true;
	const one = resolveScopeArms('scoped', [TREES[first]]);
	const others: readonly ResolvedScope[] = [
		{ kind: 'unscoped' },
		{ kind: 'deny' },
		...ALL.map((arm) => resolveScopeArms('scoped', [arm]))
	];
	return others.every((other) =>
		[intersectScopePredicates(one, other), intersectScopePredicates(other, one)].every(
			(both) =>
				(both.kind === 'deny') === (one.kind === 'deny' || other.kind === 'deny') &&
				(both.kind !== 'predicate' || settled(both.pred)) &&
				isScopeUnrestricted(both) === (isScopeUnrestricted(one) && isScopeUnrestricted(other)) &&
				ROWS.every((row) => keeps(both, row) === (keeps(one, row) && keeps(other, row)))
		)
	);
}
