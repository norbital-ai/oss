// Pure zero-dep kernel classifying the rollback impact of rejecting an approval request.
import type { ApprovalView } from '../client/contract.js';

export type RejectionEffect = 'remove_created' | 'revert_updated' | 'cancel_delete' | 'bulk';

export type OpCounts = {
	readonly create: number;
	readonly update: number;
	readonly delete: number;
};

/** Summary of what rejecting an approval request will do to the root record(s) and any child rows. */
export type RejectionImpact = {
	readonly effect: RejectionEffect;
	readonly rootCount: number;
	readonly rootCounts: OpCounts;
	readonly childCounts: OpCounts;
	readonly changedRootFields: readonly string[];
	/** `true` when any held record's baseline moved while the approval was in flight (e.g. inbound sync rebase). */
	readonly hasRebasedBaseline: boolean;
};

type RejectionRequest = Pick<ApprovalView, 'model' | 'record' | 'action' | 'records'>;

const countOps = (
	records: readonly { readonly op: 'create' | 'update' | 'delete' }[]
): OpCounts => {
	let create = 0;
	let update = 0;
	let del = 0;
	for (const rec of records) {
		if (rec.op === 'create') create++;
		else if (rec.op === 'update') update++;
		else del++;
	}
	return { create, update, delete: del };
};

/**
 * Classifies the exact rollback effect of rejecting `request`, including whether any held record
 * had its underlying baseline rebased while in flight.
 */
export function describeRejectionImpact(request: RejectionRequest): RejectionImpact {
	const roots = request.records.filter((r) => r.model === request.model);
	const children = request.records.filter((r) => r.model !== request.model);
	const rootCounts = countOps(roots);
	const childCounts = countOps(children);
	const hasRebasedBaseline = request.records.some((r) => r.rebased === true);

	const primaryRoot =
		roots.find((r) => r.id === request.record) ?? (roots.length === 1 ? roots[0] : undefined);

	const changedRootFields: string[] = [];
	if (primaryRoot?.changes !== undefined) {
		const seen = new Set<string>();
		for (const c of primaryRoot.changes) {
			if (!seen.has(c.field)) {
				seen.add(c.field);
				changedRootFields.push(c.field);
			}
		}
	}

	let effect: RejectionEffect;
	if (roots.length > 1) {
		effect = 'bulk';
	} else {
		const op =
			primaryRoot?.op ??
			(request.action === 'create' ? 'create' : request.action === 'delete' ? 'delete' : 'update');
		effect =
			op === 'create' ? 'remove_created' : op === 'delete' ? 'cancel_delete' : 'revert_updated';
	}

	return {
		effect,
		rootCount: roots.length > 0 ? roots.length : 1,
		rootCounts,
		childCounts,
		changedRootFields,
		hasRebasedBaseline
	};
}

/** Whether the rejection confirmation modal can be submitted given its reason requirement and input. */
export function canSubmitRejection(
	moveReason: 'required' | 'optional',
	reasonText: string
): boolean {
	return moveReason === 'optional' || reasonText.trim().length > 0;
}
