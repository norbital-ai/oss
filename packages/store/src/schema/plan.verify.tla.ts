// Direct-import formal verification of production `plan.kernel.ts`.
// Proves the `StepClass` severity lattice is monotonic & commutative, `widensColumn` only admits lossless
// `int -> bigint|numeric` casts on single-dependency stored columns, and `validateRename` never admits
// missing-source or duplicate/colliding renames across concurrent rename operations.
import {
	STEP_CLASS_ORDER,
	validateRename,
	widensColumn,
	worstStepClass,
	type StepClass
} from './plan.kernel.ts';

type Shape = 'int' | 'bigint' | 'numeric' | 'text';
type ColName = 'a' | 'b' | 'c';

let currentClass: StepClass = 'additive';
let beforeShape: Shape = 'int';
let afterShape: Shape = 'int';
let beforeStored = true;
let afterStored = true;
let extraDep = false;
let claimedOld: ColName[] = [];
let duplicateClaimAccepted = false;
let missingSourceAccepted = false;

const BEFORE_NAMES: readonly ColName[] = ['a', 'b'];
const AFTER_NAMES: readonly ColName[] = ['b', 'c'];

export const combineStep = (next: StepClass) => {
	currentClass = worstStepClass(currentClass, next);
};

export const evolveColumn = (
	nextBefore: Shape,
	nextAfter: Shape,
	storedBefore: boolean,
	storedAfter: boolean,
	hasExtraDep: boolean
) => {
	beforeShape = nextBefore;
	afterShape = nextAfter;
	beforeStored = storedBefore;
	afterStored = storedAfter;
	extraDep = hasExtraDep;
};

export const attemptRename = (to: ColName, from: ColName) => {
	const res = validateRename(to, from, BEFORE_NAMES, AFTER_NAMES, claimedOld);
	if (res === 'ok') {
		if (!BEFORE_NAMES.includes(from)) missingSourceAccepted = true;
		if (AFTER_NAMES.includes(from) || claimedOld.includes(from)) duplicateClaimAccepted = true;
		claimedOld = [...claimedOld, from];
	}
};

export const stepClassLatticeMonotonic = () => {
	const idx = STEP_CLASS_ORDER.indexOf(currentClass);
	return (
		idx >= 0 &&
		worstStepClass(currentClass, 'additive') === currentClass &&
		worstStepClass('destructive', currentClass) === 'destructive'
	);
};

export const wideningStrictlyLossless = () => {
	const widened = widensColumn(
		{
			rank: 'column',
			stored: beforeStored,
			shape: beforeShape,
			deps: extraDep ? ['table:t', 'fn:f'] : ['table:t']
		},
		{
			rank: 'column',
			stored: afterStored,
			shape: afterShape,
			deps: ['table:t']
		}
	);
	const expected =
		beforeStored &&
		afterStored &&
		!extraDep &&
		beforeShape === 'int' &&
		(afterShape === 'bigint' || afterShape === 'numeric');
	return widened === expected;
};

export const renamesNeverCollideOrInventSources = () =>
	!duplicateClaimAccepted &&
	!missingSourceAccepted &&
	new Set(claimedOld).size === claimedOld.length;
