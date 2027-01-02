// Direct-import formal verification of production `commit-plan.kernel.ts`.
// Proves parent-before-child write ordering, child-before-parent delete ordering, cycle & cross-conflict
// split refusal, bounded chunk conservation, cascade cycle rejection, affected-table closure completeness,
// revision count guard enforcement, restore trigger context safety, and post-commit hook isolation.
import {
	chunkItemsByBounds,
	computeAffectedTables,
	needsRestoreTriggerContext,
	orderDeleteTables,
	orderRollupTables,
	planCascadeStages,
	planPostCommitHooks,
	planSplitWriteOrder,
	requiresRevisionCountGuard,
	type CascadeEdge,
	type CommitModeKind,
	type TableDependencyEdge,
	type WriteOpKind
} from './commit-plan.kernel.ts';

type GraphShape = 'chain' | 'self_loop' | 'cycle';

let modeKind: CommitModeKind = 'ordinary';
let graphShape: GraphShape = 'chain';

let splitOrderingBroken = false;
let cascadeCycleAdmitted = false;
let closureIncomplete = false;
let hookSafetyViolated = false;
let chunkConservationBroken = false;
let guardBroken = false;

const edgesFor = (shape: GraphShape): readonly TableDependencyEdge[] => {
	switch (shape) {
		case 'chain':
			return [
				{ from: 'child', to: 'parent' },
				{ from: 'grand', to: 'child' }
			];
		case 'self_loop':
			return [{ from: 'parent', to: 'parent' }];
		case 'cycle':
			return [
				{ from: 'child', to: 'parent' },
				{ from: 'parent', to: 'child' }
			];
	}
};

export function selectModeAndGraph(nextMode: CommitModeKind, shape: GraphShape) {
	modeKind = nextMode;
	graphShape = shape;
}

export function verifySplitAndCascades(deleteCrossConflict: boolean, hasNotices: boolean) {
	const writes: readonly {
		readonly model: string;
		readonly op: WriteOpKind;
		readonly id: string;
	}[] = [
		{ model: 'grand', op: 'create', id: 'g1' },
		{ model: 'parent', op: 'delete', id: 'p2' },
		{ model: 'child', op: 'update', id: 'c1' },
		{ model: 'parent', op: 'create', id: 'p1' },
		{ model: 'child', op: 'delete', id: 'c2' }
	];
	const edges = edgesFor(graphShape);
	const ordered = planSplitWriteOrder({
		writes,
		modeKind,
		hasNotices,
		totalBytes: 100,
		maxRows: 2,
		maxBytes: 200,
		edges,
		deleteCrossConflict
	});

	const canSplit =
		(modeKind === 'ordinary' || modeKind === 'sync') &&
		!hasNotices &&
		!deleteCrossConflict &&
		graphShape === 'chain';
	if (canSplit) {
		if (ordered === undefined || ordered.length !== writes.length) {
			splitOrderingBroken = true;
		} else {
			const idx = (id: string) => ordered.findIndex((w) => w.id === id);
			if (!(
				idx('p1') < idx('c1') &&
				idx('c1') < idx('g1') &&
				idx('g1') < idx('c2') &&
				idx('c2') < idx('p2')
			)) {
				splitOrderingBroken = true;
			}
			const chunks = chunkItemsByBounds(ordered, () => 40, 2, 70);
			const flattened = chunks.flat();
			if (flattened.length !== ordered.length) chunkConservationBroken = true;
			for (const chunk of chunks) {
				if (chunk.length > 2) chunkConservationBroken = true;
			}
		}
	} else if (ordered !== undefined) {
		splitOrderingBroken = true;
	}

	if (graphShape === 'chain') {
		const delOrder = orderDeleteTables(new Set(['parent', 'child', 'grand']), edges);
		if (!(
			delOrder.indexOf('grand') < delOrder.indexOf('child') &&
			delOrder.indexOf('child') < delOrder.indexOf('parent')
		)) {
			splitOrderingBroken = true;
		}
	}

	const rollupOrder = orderRollupTables(['parent', 'child'], (t) =>
		t === 'parent' ? ['child'] : []
	);
	if (rollupOrder.indexOf('child') >= rollupOrder.indexOf('parent')) {
		splitOrderingBroken = true;
	}

	const cascadeEdges: readonly CascadeEdge[] =
		graphShape === 'cycle'
			? [
					{ child: 'child', parent: 'parent', action: 'cascade' },
					{ child: 'parent', parent: 'child', action: 'cascade' }
				]
			: [
					{ child: 'child', parent: 'parent', action: 'cascade' },
					{ child: 'note', parent: 'child', action: 'set_null' }
				];
	const plan = planCascadeStages(new Set(['parent']), cascadeEdges);
	if (graphShape === 'cycle') {
		if (plan.ok) cascadeCycleAdmitted = true;
	} else if (!plan.ok) {
		cascadeCycleAdmitted = true;
	} else if (
		plan.deleteOrder.indexOf('parent') >= plan.deleteOrder.indexOf('child') ||
		!plan.setNullTables.includes('note')
	) {
		cascadeCycleAdmitted = true;
	}

	if (graphShape !== 'cycle') {
		const affected = computeAffectedTables(
			[{ model: 'parent', op: 'delete' }],
			['parent', 'child', 'note', 'summary'],
			cascadeEdges,
			(m) => (m === 'summary' ? ['note'] : [])
		);
		for (const required of ['child', 'note', 'parent', 'summary']) {
			if (!affected.includes(required)) closureIncomplete = true;
		}
	}
}

export function verifyHooksAndGuards(
	decisionStands: boolean,
	hasHit: boolean,
	hasCreate: boolean,
	hasLockedRestored: boolean
) {
	const hooks = planPostCommitHooks({ kind: modeKind, stands: decisionStands }, hasHit);
	if (
		modeKind === 'rollback' &&
		(hooks.runApprovalLock || hooks.queueEffects || hooks.queueSyncOutbox)
	) {
		hookSafetyViolated = true;
	}
	if (
		modeKind === 'approvalDecision' &&
		!decisionStands &&
		(hooks.queueEffects || hooks.queueSyncOutbox)
	) {
		hookSafetyViolated = true;
	}
	if (modeKind === 'approval' && !hasHit && hooks.queueSyncOutbox) {
		hookSafetyViolated = true;
	}
	if (
		requiresRevisionCountGuard('create') ||
		!requiresRevisionCountGuard('update') ||
		!requiresRevisionCountGuard('delete')
	) {
		guardBroken = true;
	}
	const needsRestore = needsRestoreTriggerContext({
		hasRestored: true,
		hasCreateWrite: hasCreate,
		restoredModels: ['orders'],
		isModelLockedOrStateful: () => hasLockedRestored
	});
	if (needsRestore !== (hasCreate || hasLockedRestored)) {
		guardBroken = true;
	}
	// one locked model among those restored is enough; an act that restores nothing needs no allowance
	const restoring = (hasRestored: boolean) =>
		needsRestoreTriggerContext({
			hasRestored,
			hasCreateWrite: hasCreate,
			restoredModels: ['orders', 'lines'],
			isModelLockedOrStateful: (model) => hasLockedRestored && model === 'lines'
		});
	if (restoring(true) !== (hasCreate || hasLockedRestored) || restoring(false)) {
		guardBroken = true;
	}
}

/** What follows a commit of each mode; `hit`: only where the act met an approval; `stands`: only a decision that stands. */
const FOLLOWS: {
	readonly [M in CommitModeKind]: {
		readonly lock: boolean;
		readonly effects: boolean | 'stands';
		readonly outbox: boolean | 'hit';
	};
} = {
	ordinary: { lock: true, effects: true, outbox: true },
	sync: { lock: false, effects: true, outbox: true },
	approval: { lock: true, effects: true, outbox: 'hit' },
	resubmit: { lock: true, effects: true, outbox: true },
	approvalDecision: { lock: true, effects: 'stands', outbox: false },
	rollback: { lock: false, effects: false, outbox: false }
};

export function splitAndCascadeOrderingSound() {
	return (
		!splitOrderingBroken &&
		!cascadeCycleAdmitted &&
		!chunkConservationBroken &&
		graphShape.length > 0
	);
}

export function affectedClosureAndGuardsSound() {
	return !closureIncomplete && !guardBroken && graphShape.length > 0;
}

export function postCommitHooksIsolatedByMode() {
	return !hookSafetyViolated && modeKind.length > 0;
}

/** Each mode is followed by exactly its own hooks: an ordinary write meets the approval lock and reaches the outbox. */
export function eachModeIsFollowedByItsOwnHooks() {
	const { lock, effects, outbox } = FOLLOWS[modeKind];
	return ([true, false, undefined] as const).every((stands) =>
		[true, false].every((hit) => {
			const hooks = planPostCommitHooks({ kind: modeKind, stands }, hit);
			return (
				hooks.runApprovalLock === lock &&
				hooks.queueEffects === (effects === 'stands' ? stands === true : effects) &&
				hooks.queueSyncOutbox === (outbox === 'hit' ? hit : outbox)
			);
		})
	);
}
