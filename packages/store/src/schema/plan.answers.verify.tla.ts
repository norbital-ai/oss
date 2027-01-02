// Direct-import formal verification of production `plan.kernel.ts` on the answer each question gets.
// Proves the worse of two step classes is the later in the written order; that a name is renamed exactly when the
// database holds the old one and nothing keeps or takes it, with the right refusal otherwise; that a column is widened
// only from `int` to `bigint` or `numeric`, in place; and that the risks shown for it are all three.
// Bounds: every pair of classes; every rename among three names under every set of names held, kept and already taken;
// every pair of fourteen column shapes.
import {
	REWRITE_RISKS,
	STEP_CLASS_ORDER,
	validateRename,
	WIDENING_RISKS,
	widensColumn,
	worstStepClass,
	type ColumnShapeSnapshot,
	type StepClass
} from './plan.kernel.ts';

type Name = 'a' | 'b' | 'c';
type Shape =
	| 'int'
	| 'bigint'
	| 'numeric'
	| 'text'
	| 'no_shape'
	| 'int_of_another_column'
	| 'bigint_of_another_column'
	| 'int_with_dependencies'
	| 'bigint_with_dependencies'
	| 'int_derived'
	| 'bigint_derived'
	| 'int_without_column'
	| 'bigint_without_column'
	| 'int_default';

let step: StepClass = 'additive';
let to: Name = 'a';
let from: Name = 'a';
let held: Shape = 'int';

// (one question at a time: the three share no state worth crossing)
export function classify(next: StepClass) {
	[step, to, from, held] = [next, 'a', 'a', 'int'];
}
export function rename(next: Name, old: Name) {
	[step, to, from, held] = ['additive', next, old, 'int'];
}
export function hold(shape: Shape) {
	[step, to, from, held] = ['additive', 'a', 'a', shape];
}

/** Mildest first: what a plan asks a person to accept is its worst step. */
const MILDEST_FIRST: readonly StepClass[] = [
	'additive',
	'rename',
	'backfill',
	'validating',
	'destructive'
];
const NAMES: readonly Name[] = ['a', 'b', 'c'];
/** Every set of the three names. */
const SETS: readonly (readonly Name[])[] = NAMES.reduce<readonly (readonly Name[])[]>(
	(sets, name) => [...sets, ...sets.map((set) => [...set, name])],
	[[]]
);

const column = (shape: string | undefined, over: Partial<ColumnShapeSnapshot> = {}) => ({
	rank: 'column',
	stored: true,
	shape,
	deps: ['qty'],
	...over
});
const SHAPES: { readonly [S in Shape]: ColumnShapeSnapshot } = {
	int: column('int'),
	bigint: column('bigint'),
	numeric: column('numeric'),
	text: column('text'),
	no_shape: column(undefined),
	int_of_another_column: column('int', { deps: ['price'] }),
	bigint_of_another_column: column('bigint', { deps: ['price'] }),
	int_with_dependencies: column('int', { deps: ['qty', 'price'] }),
	bigint_with_dependencies: column('bigint', { deps: ['qty', 'price'] }),
	int_derived: column('int', { stored: false }),
	bigint_derived: column('bigint', { stored: undefined }),
	int_without_column: column('int', { deps: [] }),
	bigint_without_column: column('bigint', { deps: [] }),
	int_default: column('int', { rank: 'default' })
};
const ALL_SHAPES: readonly Shape[] = [
	'int',
	'bigint',
	'numeric',
	'text',
	'no_shape',
	'int_of_another_column',
	'bigint_of_another_column',
	'int_with_dependencies',
	'bigint_with_dependencies',
	'int_derived',
	'bigint_derived',
	'int_without_column',
	'bigint_without_column',
	'int_default'
];
/** The only changes that keep every value where it is. */
const WIDENINGS: readonly (readonly [Shape, Shape])[] = [
	['int', 'bigint'],
	['int', 'numeric'],
	['int_of_another_column', 'bigint_of_another_column']
];

/** Two steps together are as bad as the worse one, whichever comes first. */
export function theWorseStepDecides() {
	return MILDEST_FIRST.every((other, rank) => {
		const worse = rank > MILDEST_FIRST.indexOf(step) ? other : step;
		return worstStepClass(step, other) === worse && worstStepClass(other, step) === worse;
	});
}

/** The written order, and the risks a widening and a rewrite show, are these. */
export function theOrderAndTheRisksAreAsWritten() {
	return (
		STEP_CLASS_ORDER.indexOf(step) === MILDEST_FIRST.indexOf(step) &&
		STEP_CLASS_ORDER.length === MILDEST_FIRST.length &&
		WIDENING_RISKS.join() === 'access-exclusive-lock,table-rewrite,index-rebuild' &&
		REWRITE_RISKS.join() === 'table-rewrite'
	);
}

/** A rename moves the one holder of a name: the database has it, the next schema no longer does, no other took it. */
export function aRenameIsTakenExactlyWhenItMovesOneHolder() {
	return SETS.every((before) =>
		SETS.every((after) =>
			SETS.every((claimed) => {
				const answer = validateRename(to, from, before, after, claimed);
				if (to === from) return answer === 'unchanged';
				const holders = [before, after, claimed].map((names) => names.includes(from));
				return (
					answer ===
					(holders[0] !== true
						? 'missing_source'
						: holders[1] === true || holders[2] === true
							? 'collision'
							: 'ok')
				);
			})
		)
	);
}

/** Any other change of a column is a replacement: nothing but these widenings keeps the values in place. */
export function onlyAWiderNumberInPlaceIsAWidening() {
	return ALL_SHAPES.every(
		(next) =>
			widensColumn(SHAPES[held], SHAPES[next]) ===
			WIDENINGS.some(([before, after]) => before === held && after === next)
	);
}
