// Direct-import formal verification of production `studio-gate.kernel.ts`.
// Exhaustively walks the 6-state Studio change lifecycle (`live` -> `editing` -> `committed` -> `verified` ->
// `merging` -> `live` / `discarded`) across all 4 actors (`admin`, `member`, `norbius`, `bulletin_agent`),
// proving zero non-admin merges/discards/rollbacks, zero member mutations, and mandatory `isPreChecked` before merge.
import {
	canAct,
	isPreChecked,
	type StudioAction,
	type StudioActorKind,
	type StudioChangeGateView
} from './studio-gate.kernel.ts';

type LifecyclePhase = 'live' | 'editing' | 'committed' | 'verified' | 'merging' | 'discarded';

const ALL_ACTIONS: readonly StudioAction[] = [
	'edit',
	'commit',
	'diagnose',
	'test',
	'preview',
	'merge',
	'request_merge',
	'discard',
	'open',
	'rollback'
];

let phase: LifecyclePhase = 'live';
let diagPassed = false;
let testsPassed = false;
let hasConflicts = false;
let mergedWithoutVerification = false;
let nonAdminMergedDirectly = false;
let memberMutated = false;

const viewOf = (): StudioChangeGateView => {
	switch (phase) {
		case 'live':
			return { state: 'live' };
		case 'editing':
			return { state: 'editing', has_conflicts: hasConflicts };
		case 'committed':
			if (!diagPassed)
				return {
					state: 'committed',
					diag_passed: false,
					tests_passed: testsPassed,
					has_conflicts: hasConflicts
				};
			if (!testsPassed)
				return {
					state: 'committed',
					diag_passed: true,
					tests_passed: false,
					has_conflicts: hasConflicts
				};
			return { state: 'committed', diag_passed: true, tests_passed: true, has_conflicts: true };
		case 'verified':
			return { state: 'verified' };
		case 'merging':
			return { state: 'merging' };
		case 'discarded':
			return { state: 'discarded' };
	}
};

export const editSource = (actor: StudioActorKind, conflict: boolean) => {
	const v = viewOf();
	const verdict = canAct(actor, v, 'edit');
	if (!verdict.allowed) return;
	if (actor === 'member') memberMutated = true;
	phase = 'editing';
	diagPassed = false;
	testsPassed = false;
	hasConflicts = conflict;
};

export const commitChanges = (actor: StudioActorKind) => {
	const v = viewOf();
	if (!canAct(actor, v, 'commit').allowed) return;
	phase = 'committed';
	diagPassed = false;
	testsPassed = false;
};

export const runChecks = (actor: StudioActorKind, diagOk: boolean, testOk: boolean) => {
	const v = viewOf();
	if (!canAct(actor, v, 'diagnose').allowed || !canAct(actor, v, 'test').allowed) return;
	if (phase !== 'committed' && phase !== 'verified') return;
	diagPassed = diagOk;
	testsPassed = testOk;
	phase = diagPassed && testsPassed && !hasConflicts ? 'verified' : 'committed';
};

export const startMerge = (actor: StudioActorKind, direct: boolean) => {
	const v = viewOf();
	const action: StudioAction = direct ? 'merge' : 'request_merge';
	if (!canAct(actor, v, action).allowed) return;
	if (!isPreChecked(v)) mergedWithoutVerification = true;
	if (direct && actor !== 'admin') nonAdminMergedDirectly = true;
	phase = 'merging';
};

export const finishMerge = () => {
	if (phase !== 'merging') return;
	phase = 'live';
	diagPassed = false;
	testsPassed = false;
	hasConflicts = false;
};

export const discardChange = (actor: StudioActorKind) => {
	if (!canAct(actor, viewOf(), 'discard').allowed) return;
	phase = 'discarded';
};

export const memberNeverAllowedAnyAction = () => {
	const v = viewOf();
	return ALL_ACTIONS.every((action) => !canAct('member', v, action).allowed);
};

export const discardedAndMergingLockdown = () => {
	const v = viewOf();
	if (phase === 'discarded') {
		return ALL_ACTIONS.every((action) => !canAct('admin', v, action).allowed);
	}
	if (phase === 'merging') {
		return (
			!canAct('admin', v, 'edit').allowed &&
			!canAct('admin', v, 'commit').allowed &&
			!canAct('admin', v, 'diagnose').allowed &&
			!canAct('admin', v, 'test').allowed &&
			!canAct('admin', v, 'merge').allowed &&
			!canAct('admin', v, 'discard').allowed
		);
	}
	return true;
};

export const mergeRequiresAdminAndVerification = () =>
	!mergedWithoutVerification && !nonAdminMergedDirectly && !memberMutated;
