// Direct-import formal verification of production `prospective.kernel.ts`.
// Models provisional approval holds, resubmissions preserving first checkpoint `before`, `as_of: 'approved'` vs
// `'write'` visibility isolation, generated-field refusal, and rollback restoration with dangling FK skipping.
import {
	checkProspectiveDependencies,
	classifyRollbackRecord,
	decideRollbackFieldRestoration,
	dedupeCheckpoints,
	isRestorableCheckpointRevision,
	partitionCrossRoots,
	resolveProspectiveOverlayRow,
	selectReadVisibilityMode
} from './prospective.kernel.ts';

let storedRev: 0 | 1 | 2 = 1;
let holdOpen = false;
let checkpointBefore: -1 | 0 | 1 = -1;
let rebased = false;
let fkTargetAlive = true;

let checkpointOverwritten = false;
let prospectiveLeak = false;
let visibilityViolated = false;
let rollbackViolated = false;

export function openProvisionalHold(kind: 'create' | 'update' | 'delete') {
	if (holdOpen) return;
	if (kind === 'create' && storedRev === 0) {
		const deduped = dedupeCheckpoints([{ model: 'order', id: 'o1', before: null }]);
		if (deduped.length !== 1 || deduped[0]?.before !== null) checkpointOverwritten = true;
		storedRev = 1;
		checkpointBefore = 0;
		holdOpen = true;
		rebased = false;
	} else if (kind === 'update' && storedRev === 1) {
		const deduped = dedupeCheckpoints([
			{ model: 'order', id: 'o1', before: 1 },
			{ model: 'order', id: 'o1', before: 2 }
		]);
		if (deduped.length !== 1 || deduped[0]?.before !== 1) checkpointOverwritten = true;
		storedRev = 2;
		checkpointBefore = 1;
		holdOpen = true;
		rebased = false;
	} else if (kind === 'delete' && storedRev === 1) {
		storedRev = 0;
		checkpointBefore = 1;
		holdOpen = true;
		rebased = false;
	}
}

export function resubmitUnderHold() {
	if (!holdOpen || checkpointBefore === -1) return;
	const origBefore = checkpointBefore === 0 ? null : checkpointBefore;
	const deduped = dedupeCheckpoints([
		{ model: 'order', id: 'o1', before: origBefore },
		{ model: 'order', id: 'o1', before: storedRev === 0 ? null : storedRev }
	]);
	if (deduped.length !== 1 || deduped[0]?.before !== origBefore) {
		checkpointOverwritten = true;
	}
}

export function toggleSyncRebaseAndFk(nextRebased: boolean, nextFkAlive: boolean) {
	if (holdOpen && checkpointBefore === 1 && storedRev > 0) rebased = nextRebased;
	fkTargetAlive = nextFkAlive;
}

export function rejectAndRollback() {
	if (!holdOpen || checkpointBefore === -1) return;
	const before = checkpointBefore === 0 ? null : checkpointBefore;
	const live = storedRev === 0 ? null : storedRev;
	const restorable = live !== null && isRestorableCheckpointRevision(before, live);
	const action = classifyRollbackRecord({
		modelExists: true,
		before,
		liveRevision: live,
		rebased,
		isUuidId: true,
		hasHistorySnapshot: rebased || restorable,
		hasProbe: true,
		hasRecreationHistory: before !== null && live === null
	});
	const fieldDecision = decideRollbackFieldRestoration({
		isSystem: false,
		isComputed: false,
		isDerivedNonSeq: false,
		isDotted: false,
		presentInPast: true,
		presentInLive: true,
		keptByProbe: true,
		differsFromLive: true,
		valueValid: true,
		isRelation: true,
		targetExists: fkTargetAlive
	});
	if (fkTargetAlive && fieldDecision !== 'restore') rollbackViolated = true;
	if (!fkTargetAlive && fieldDecision !== 'skip_deleted_target') rollbackViolated = true;

	if (before === null && live !== null) {
		if (action !== 'delete_created') rollbackViolated = true;
		storedRev = 0;
	} else if (before === 1 && live === 2) {
		if (action !== 'restore_updated') rollbackViolated = true;
		storedRev = 1;
	} else if (before === 1 && live === null) {
		if (action !== 'recreate_deleted') rollbackViolated = true;
		storedRev = 1;
	}
	holdOpen = false;
	checkpointBefore = -1;
	rebased = false;
}

export function approveHold() {
	if (!holdOpen) return;
	holdOpen = false;
	checkpointBefore = -1;
	rebased = false;
}

export function checkProspectiveOverlay(
	op: 'create' | 'update' | 'delete' | 'upsert',
	readsGenerated: boolean
) {
	for (const depsComplete of [false, true]) {
		const depCheck = checkProspectiveDependencies({
			dependenciesComplete: depsComplete,
			readFields: readsGenerated ? ['total'] : ['status'],
			generatedFields: new Set(['total'])
		});
		if ((!depsComplete || readsGenerated) && depCheck === 'ok') prospectiveLeak = true;
	}

	const overlay = resolveProspectiveOverlayRow({
		op,
		storedPreImage: storedRev > 0 ? { id: 'o1', status: 'draft' } : undefined,
		patchValues: { status: 'open' }
	});
	if (op === 'delete' && overlay.kind !== 'omit_deleted') prospectiveLeak = true;
	if (op === 'upsert' && overlay.kind !== 'error') prospectiveLeak = true;
	if (op === 'update' && storedRev === 0 && overlay.kind !== 'error') prospectiveLeak = true;

	const part = partitionCrossRoots([{ prospective: true }, { prospective: readsGenerated }]);
	if (part.allProspective !== readsGenerated || part.storedCount + part.prospectiveCount !== 2) {
		prospectiveLeak = true;
	}
}

export function checkVisibility(inCallback: boolean, mode: 'stored' | 'approved' | 'write') {
	const askProspective = mode === 'write';
	const askApproved = mode === 'approved';
	const vis = selectReadVisibilityMode({
		prospective: askProspective,
		approved: askApproved,
		inWriteCallback: inCallback,
		hasHeldModels: holdOpen
	});
	if (askProspective && !inCallback && vis !== 'invalid_prospective_outside_callback') {
		visibilityViolated = true;
	}
	if (!askProspective && askApproved && holdOpen && vis !== 'approved') {
		visibilityViolated = true;
	}
	if (!askProspective && askApproved && !holdOpen && vis !== 'stored') {
		visibilityViolated = true;
	}
}

export function checkpointAndRollbackExact() {
	return (
		!checkpointOverwritten &&
		!rollbackViolated &&
		(holdOpen ? checkpointBefore !== -1 : checkpointBefore === -1)
	);
}

export function prospectiveAndApprovedVisibilitySound() {
	return !prospectiveLeak && !visibilityViolated && storedRev >= 0 && storedRev <= 2;
}
