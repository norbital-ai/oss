// Direct-import formal verification of production `studio-gate.kernel.ts`: the whole action matrix.
// Every actor, every shape a change can have and every action is compared with one table written from the Studio rules:
// what must be allowed stands there beside what must be refused, so a gate that refuses everything fails here too.
import {
	canAct,
	isPreChecked,
	type StudioAction,
	type StudioActorKind,
	type StudioChangeGateView,
	type StudioLifecycleState
} from './studio-gate.kernel.ts';

/** The states an action is allowed in, for an administrator and for an agent (`norbius`, `bulletin_agent`). */
type Rule = Readonly<{
	action: StudioAction;
	admin: readonly StudioLifecycleState[];
	agent: readonly StudioLifecycleState[];
}>;

// A member may do none of these, and nothing may be done to a discarded change.
const RULES: readonly Rule[] = [
	// source may be edited and checked at any time but during a merge
	{
		action: 'edit',
		admin: ['live', 'editing', 'committed', 'verified'],
		agent: ['live', 'editing', 'committed', 'verified']
	},
	{
		action: 'diagnose',
		admin: ['live', 'editing', 'committed', 'verified'],
		agent: ['live', 'editing', 'committed', 'verified']
	},
	{
		action: 'test',
		admin: ['live', 'editing', 'committed', 'verified'],
		agent: ['live', 'editing', 'committed', 'verified']
	},
	// only open edits can be committed
	{ action: 'commit', admin: ['editing'], agent: ['editing'] },
	// an agent previews what is committed; an administrator also previews open edits
	{
		action: 'preview',
		admin: ['editing', 'committed', 'verified'],
		agent: ['committed', 'verified']
	},
	// only a verified change goes live, and only an administrator puts it there; an agent asks
	{ action: 'merge', admin: ['verified'], agent: [] },
	{ action: 'request_merge', admin: ['verified'], agent: ['verified'] },
	// only an administrator opens or discards a change, while it is open and not merging
	{ action: 'discard', admin: ['editing', 'committed', 'verified'], agent: [] },
	{ action: 'open', admin: ['editing', 'committed', 'verified'], agent: [] },
	// only an administrator rolls live back, from live
	{ action: 'rollback', admin: ['live'], agent: [] }
];

/** Every shape of a change that `StudioChangeGateView` admits. */
type Shape =
	| 'live'
	| 'editing'
	| 'editing_conflicted'
	| 'committed_unchecked'
	| 'committed_unchecked_conflicted'
	| 'committed_undiagnosed'
	| 'committed_undiagnosed_conflicted'
	| 'committed_untested'
	| 'committed_untested_conflicted'
	| 'committed_conflicted'
	| 'verified'
	| 'merging'
	| 'discarded';

let actor: StudioActorKind = 'member';
let shape: Shape = 'live';

const viewOf = (): StudioChangeGateView => {
	switch (shape) {
		case 'live':
			return { state: 'live' };
		case 'editing':
			return { state: 'editing', has_conflicts: false };
		case 'editing_conflicted':
			return { state: 'editing', has_conflicts: true };
		case 'committed_unchecked':
			return { state: 'committed', diag_passed: false, tests_passed: false, has_conflicts: false };
		case 'committed_unchecked_conflicted':
			return { state: 'committed', diag_passed: false, tests_passed: false, has_conflicts: true };
		case 'committed_undiagnosed':
			return { state: 'committed', diag_passed: false, tests_passed: true, has_conflicts: false };
		case 'committed_undiagnosed_conflicted':
			return { state: 'committed', diag_passed: false, tests_passed: true, has_conflicts: true };
		case 'committed_untested':
			return { state: 'committed', diag_passed: true, tests_passed: false, has_conflicts: false };
		case 'committed_untested_conflicted':
			return { state: 'committed', diag_passed: true, tests_passed: false, has_conflicts: true };
		case 'committed_conflicted':
			return { state: 'committed', diag_passed: true, tests_passed: true, has_conflicts: true };
		case 'verified':
			return { state: 'verified' };
		case 'merging':
			return { state: 'merging' };
		case 'discarded':
			return { state: 'discarded' };
	}
};

const statesFor = (rule: Rule): readonly StudioLifecycleState[] =>
	actor === 'member' ? [] : actor === 'admin' ? rule.admin : rule.agent;

export const actAs = (next: StudioActorKind) => {
	actor = next;
};

export const lookAt = (next: Shape) => {
	shape = next;
};

/** What the rules allow is allowed: no gate that refuses too much. */
export const everyPermittedActionIsAllowed = () => {
	const view = viewOf();
	return RULES.every(
		(rule) => !statesFor(rule).includes(view.state) || canAct(actor, view, rule.action).allowed
	);
};

/** What the rules do not allow is refused, and the refusal says why. */
export const everyOtherActionIsRefusedWithAReason = () => {
	const view = viewOf();
	return RULES.every((rule) => {
		if (statesFor(rule).includes(view.state)) return true;
		const verdict = canAct(actor, view, rule.action);
		return !verdict.allowed && verdict.reason.length > 0;
	});
};

/** Only a clean committed head that passed both checks without conflicts counts as checked. */
export const onlyAVerifiedChangeIsPreChecked = () =>
	isPreChecked(viewOf()) === (shape === 'verified');
