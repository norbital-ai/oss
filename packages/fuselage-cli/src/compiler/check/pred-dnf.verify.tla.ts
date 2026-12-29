// Direct-import formal verification of production `pred-dnf.kernel.ts`.
// Exhaustively proves soundness of `predicatesDisjoint` against a concrete finite row universe (no false disjointness),
// symmetry & monotonicity of `mergeConstraint`/`constraintContradicts`/`mergeConj`, and DNF branch bounding.
import {
	constraintContradicts,
	MAX_DNF_BRANCHES,
	mergeConj,
	mergeConstraint,
	predicatesDisjoint,
	predToDnf,
	type FieldConstraint
} from './pred-dnf.kernel.ts';

type PredIdx = 0 | 1 | 2 | 3 | 4 | 5;
type Row = Readonly<{ readonly s: 'a' | 'b' | null; readonly n: 0 | 1 | 2 | null }>;

const PREDICATES: readonly Readonly<Record<string, unknown>>[] = [
	{ s: { eq: 'a' } },
	{ s: { in: ['a', 'b'] }, n: { gt: 0 } },
	{ s: { not_in: ['a'] }, n: { lte: 1 } },
	{ s: { is_null: true } },
	{
		or: [
			{ not: { s: { is_null: true } }, n: { gte: 1, lt: 2 } },
			{ s: 'b', n: { eq: 0 } }
		]
	},
	{ and: [{ s: { eq: { var: 'actor.id' } } }, { n: { neq: 2 } }] }
];

const CONSTRAINTS: readonly FieldConstraint[] = [
	{ eq: ['"a"'] },
	{ neq: ['"a"'] },
	{ inSet: ['"a"', '"b"'] },
	{ isNull: true },
	{ isNull: false },
	{ gt: [1], lte: [1] }
];

const NEXT_IDX: readonly PredIdx[] = [1, 2, 3, 4, 5, 0];

const matchAtom = (idx: PredIdx, row: Row, actor: 'a' | 'b'): boolean => {
	switch (idx) {
		case 0:
			return row.s === 'a';
		case 1:
			return (row.s === 'a' || row.s === 'b') && row.n !== null && row.n > 0;
		case 2:
			return row.s !== null && row.s !== 'a' && row.n !== null && row.n <= 1;
		case 3:
			return row.s === null;
		case 4:
			return (
				(row.s !== null && row.n !== null && row.n >= 1 && row.n < 2) ||
				(row.s === 'b' && row.n === 0)
			);
		case 5:
			return row.s === actor && row.n !== null && row.n !== 2;
	}
};

const ROWS: readonly Row[] = [
	{ s: 'a', n: 0 },
	{ s: 'a', n: 1 },
	{ s: 'a', n: 2 },
	{ s: 'a', n: null },
	{ s: 'b', n: 0 },
	{ s: 'b', n: 1 },
	{ s: 'b', n: 2 },
	{ s: 'b', n: null },
	{ s: null, n: 0 },
	{ s: null, n: 1 },
	{ s: null, n: 2 },
	{ s: null, n: null }
];

let leftIdx: PredIdx = 0;
let rightIdx: PredIdx = 0;
let soundViolation = false;
let symmetryViolation = false;
let dnfOverflow = false;
let algebraViolation = false;

const verifyCurrentPair = (l: PredIdx, r: PredIdx) => {
	const a = PREDICATES[l];
	const b = PREDICATES[r];
	const leftDnf = predToDnf(a);
	const rightDnf = predToDnf(b);
	if (leftDnf.length > MAX_DNF_BRANCHES || rightDnf.length > MAX_DNF_BRANCHES) dnfOverflow = true;
	const fwdDisjoint = predicatesDisjoint(a, b);
	const revDisjoint = predicatesDisjoint(b, a);
	if (fwdDisjoint !== revDisjoint) symmetryViolation = true;
	if (l === 5 && r === 0 && fwdDisjoint) soundViolation = true;
	if (fwdDisjoint) {
		for (const row of ROWS) {
			if (
				(matchAtom(l, row, 'a') && matchAtom(r, row, 'a')) ||
				(matchAtom(l, row, 'b') && matchAtom(r, row, 'b'))
			) {
				soundViolation = true;
			}
		}
	}
	const c1 = CONSTRAINTS[l];
	const c2 = CONSTRAINTS[r];
	if (c1 === undefined || c2 === undefined) {
		algebraViolation = true;
		return;
	}
	const fwd = mergeConstraint(c1, c2);
	const rev = mergeConstraint(c2, c1);
	const fwdBad = constraintContradicts(fwd);
	const revBad = constraintContradicts(rev);
	if (fwdBad !== revBad) algebraViolation = true;
	if ((constraintContradicts(c1) || constraintContradicts(c2)) && !fwdBad) algebraViolation = true;
	const conjFwd = mergeConj(new Map([['f', c1]]), new Map([['f', c2]]));
	const conjRev = mergeConj(new Map([['f', c2]]), new Map([['f', c1]]));
	if ((conjFwd === null) !== fwdBad || (conjRev === null) !== revBad) algebraViolation = true;
};

export const advanceAxis = (axis: 'left' | 'right') => {
	if (axis === 'left') leftIdx = NEXT_IDX[leftIdx] ?? 0;
	else rightIdx = NEXT_IDX[rightIdx] ?? 0;
	verifyCurrentPair(leftIdx, rightIdx);
};

/** If `predicatesDisjoint(a, b)` returns true, no concrete row under any actor binding satisfies both `a` and `b`. */
export const disjointnessSoundAgainstConcreteUniverse = () =>
	!soundViolation && leftIdx >= 0 && rightIdx >= 0;

/** `predicatesDisjoint` is symmetric, DNF branch count stays bounded, and `{ var }` stays conservative. */
export const dnfBoundedAndSymmetric = () =>
	!symmetryViolation && !dnfOverflow && leftIdx <= 5 && rightIdx <= 5;

/** `mergeConstraint`, `constraintContradicts`, and `mergeConj` are symmetric, monotonic, and mutually consistent. */
export const constraintAlgebraSound = () => !algebraViolation && leftIdx + rightIdx <= 10;
