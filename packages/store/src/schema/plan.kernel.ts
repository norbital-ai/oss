// Pure zero-dependency schema evolution classification, widening, and rename validation kernel
// (`plan.ts` and `plan.verify.tla.ts`).

export type StepClass = 'additive' | 'rename' | 'backfill' | 'validating' | 'destructive';

/** Operational costs to review even when a step preserves every stored value. */
export type StepRisk =
	'access-exclusive-lock' | 'writes-blocked' | 'table-scan' | 'table-rewrite' | 'index-rebuild';

export const STEP_CLASS_ORDER: readonly StepClass[] = [
	'additive',
	'rename',
	'backfill',
	'validating',
	'destructive'
];

export const WIDENING_RISKS: readonly StepRisk[] = [
	'access-exclusive-lock',
	'table-rewrite',
	'index-rebuild'
];

export const REWRITE_RISKS: readonly StepRisk[] = ['table-rewrite'];

/** Monotonic lattice join on `StepClass`: `additive < rename < backfill < validating < destructive`. */
export const worstStepClass = (a: StepClass, b: StepClass): StepClass =>
	STEP_CLASS_ORDER.indexOf(a) > STEP_CLASS_ORDER.indexOf(b) ? a : b;

export type ColumnShapeSnapshot = Readonly<{
	readonly rank: string;
	readonly stored?: boolean | undefined;
	readonly shape?: string | undefined;
	readonly deps: readonly string[];
}>;

/**
 * Only unconstrained physical casts proven to retain all int32 values; new semantic constraints validate separately.
 */
export const widensColumn = (before: ColumnShapeSnapshot, after: ColumnShapeSnapshot): boolean =>
	before.rank === 'column' &&
	before.stored === true &&
	after.stored === true &&
	before.shape === 'int' &&
	(after.shape === 'bigint' || after.shape === 'numeric') &&
	before.deps.length === 1 &&
	after.deps.length === 1 &&
	before.deps[0] === after.deps[0];

/** Validates whether a rename (`old -> next`) is safe against existing `before` names and claimed `after`/`used` names. */
export const validateRename = (
	nextName: string,
	oldName: string,
	beforeNames: readonly string[],
	afterNames: readonly string[],
	claimedOldNames: readonly string[]
): 'unchanged' | 'ok' | 'missing_source' | 'collision' => {
	if (oldName === nextName) return 'unchanged';
	if (!beforeNames.includes(oldName)) return 'missing_source';
	if (afterNames.includes(oldName) || claimedOldNames.includes(oldName)) return 'collision';
	return 'ok';
};
