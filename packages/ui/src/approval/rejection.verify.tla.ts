// Direct-import formal verification of `rejection.kernel.ts`.
// Proves:
// 1. Single-root create/update/delete requests classify into remove_created / revert_updated / cancel_delete.
// 2. Multi-root requests classify into bulk with exact per-op counts, and child ops never corrupt root effect.
// 3. Rebased baselines on either root or child records always surface `hasRebasedBaseline === true`.
// 4. Required rejection reasons block blank/whitespace submissions while optional reasons allow them.
import {
	canSubmitRejection,
	describeRejectionImpact,
	type RejectionEffect
} from './rejection.kernel.ts';

type RootMode = 'create' | 'update' | 'delete' | 'bulk_cu' | 'bulk_ud';
type ChildMode = 'none' | 'create' | 'ud';
type ReasonMode = 'required' | 'optional';
type ReasonInput = '' | '   ' | 'Below floor';

let rootMode: RootMode = 'update';
let childMode: ChildMode = 'none';
let rebasedRoot = false;
let rebasedChild = false;
let withFields = false;
let reasonViolation = false;

export function configureCase(
	nextRoot: RootMode,
	nextChild: ChildMode,
	nextRebasedRoot: boolean,
	nextRebasedChild: boolean,
	nextWithFields: boolean
) {
	rootMode = nextRoot;
	childMode = nextChild;
	rebasedRoot = nextRebasedRoot;
	rebasedChild = nextRebasedChild;
	withFields = nextWithFields;
}

export function checkReason(mode: ReasonMode, input: ReasonInput) {
	const allowed = canSubmitRejection(mode, input);
	const expected = mode === 'optional' || input.trim().length > 0;
	if (allowed !== expected) reasonViolation = true;
}

export function rejectionImpactInvariants() {
	if (reasonViolation) return false;
	const rootOps: readonly ('create' | 'update' | 'delete')[] =
		rootMode === 'create'
			? ['create']
			: rootMode === 'update'
				? ['update']
				: rootMode === 'delete'
					? ['delete']
					: rootMode === 'bulk_cu'
						? ['create', 'update']
						: ['update', 'delete'];
	const childOps: readonly ('create' | 'update' | 'delete')[] =
		childMode === 'none' ? [] : childMode === 'create' ? ['create'] : ['update', 'delete'];
	const fields: readonly string[] = withFields ? ['party', 'memo'] : [];

	const records = [
		...rootOps.map((op, idx) => ({
			model: 'orders',
			id: `o${idx}`,
			op,
			...(rebasedRoot && idx === 0 ? { rebased: true as const } : {}),
			...(op === 'update' && idx === 0
				? {
						changes: fields.map((field) => ({
							field,
							before: 'old',
							after: 'new'
						}))
					}
				: {})
		})),
		...childOps.map((op, idx) => ({
			model: 'order_lines',
			id: `l${idx}`,
			op,
			...(rebasedChild && idx === 0 ? { rebased: true as const } : {})
		}))
	];

	const impact = describeRejectionImpact({
		model: 'orders',
		record: 'o0',
		action: rootOps.length > 1 ? 'import' : (rootOps[0] ?? 'update'),
		records
	});

	const expectedEffect: RejectionEffect =
		rootOps.length > 1
			? 'bulk'
			: rootOps[0] === 'create'
				? 'remove_created'
				: rootOps[0] === 'delete'
					? 'cancel_delete'
					: 'revert_updated';

	if (impact.effect !== expectedEffect) return false;
	if (impact.rootCount !== rootOps.length) return false;
	if (
		impact.rootCounts.create + impact.rootCounts.update + impact.rootCounts.delete !==
		rootOps.length
	) {
		return false;
	}
	if (
		impact.childCounts.create + impact.childCounts.update + impact.childCounts.delete !==
		childOps.length
	) {
		return false;
	}
	const anyRebased = rebasedRoot || (rebasedChild && childOps.length > 0);
	if (impact.hasRebasedBaseline !== anyRebased) return false;
	const expectedFields = rootOps[0] === 'update' ? fields : [];
	if (impact.changedRootFields.length !== expectedFields.length) return false;
	return true;
}
