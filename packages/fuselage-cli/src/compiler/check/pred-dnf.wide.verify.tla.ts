// Direct-import formal verification of production `pred-dnf.kernel.ts` past its branch limit.
// Proves a predicate of more alternatives than the form holds loses none of them: every row it lists is still met, what
// stands beside it is still read, and up to the limit the answer is exact.
// Bounds: an `or` of up to 40 values, flat, nested, or spread over two fields; each against the first value it lists,
// the last, the first past the limit, and one it does not list.
import { MAX_DNF_BRANCHES, predicatesDisjoint, predToDnf } from './pred-dnf.kernel.ts';

/** How many alternatives on `m`, then on `n`. */
type Size = '1x32' | '1x33' | '1x40' | '4x8' | '6x6' | '33x1';
type Form = 'flat' | 'nested';

let size: Size = '1x32';
let form: Form = 'flat';

export function widen(next: Size, as: Form) {
	size = next;
	form = as;
}

/** The widths of each size, and whether what it lists on `m` and on `n` still fits the limit. */
const SIZES: {
	readonly [S in Size]: readonly [m: number, n: number, mFits: boolean, nFits: boolean];
} = {
	'1x32': [1, 32, true, true],
	'1x33': [1, 33, true, false],
	'1x40': [1, 40, true, false],
	'4x8': [4, 8, true, true],
	'6x6': [6, 6, true, false],
	'33x1': [33, 1, false, true]
};
type Where = Readonly<Record<string, unknown>>;
/** `field` is one of `0 … count - 1`, each an alternative of its own. */
const oneOf = (field: 'm' | 'n', count: number): Where => {
	const each: readonly Where[] = Array.from({ length: count }, (_, value) => ({
		[field]: { eq: value }
	}));
	return form === 'flat' ? { or: each } : { or: [{ or: each.slice(0, 20) }, ...each.slice(20)] };
};
const wide = (): Where => {
	const [m, n] = SIZES[size];
	return { and: [oneOf('m', m), oneOf('n', n)] };
};

/** No row the predicate lists is ever called out of its reach. */
export function everyAlternativeIsStillMet() {
	const [m, n] = SIZES[size];
	const where = wide();
	const listed = (count: number): readonly number[] =>
		count === 1 ? [0] : count > 33 ? [0, 32, count - 1] : [0, count - 1];
	return listed(m).every((left) =>
		listed(n).every((right) => !predicatesDisjoint(where, { m: left, n: right }))
	);
}

/** Up to 32 branches the answer is exact; past it, the parts that fit still are. */
export function upToTheLimitTheAnswerIsExact() {
	const [, , mFits, nFits] = SIZES[size];
	const where = wide();
	return (
		predicatesDisjoint(where, { m: -1 }) === mFits && predicatesDisjoint({ n: -1 }, where) === nFits
	);
}

/** A part too wide to read takes nothing from what stands beside it, before it or after it. */
export function whatStandsBesideIsStillRead() {
	const where = wide();
	return (
		predicatesDisjoint({ s: 'a', ...where }, { s: 'b' }) &&
		predicatesDisjoint({ ...where, s: 'a' }, { s: 'b' }) &&
		!predicatesDisjoint({ ...where, s: 'a' }, { s: 'a' })
	);
}

/** The form itself stays within 32 branches. */
export function theFormStaysWithinItsLimit() {
	return MAX_DNF_BRANCHES === 32 && predToDnf(wide()).length <= 32;
}
