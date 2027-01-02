// Direct-import formal verification of production `machine.kernel.ts`, its answers one by one.
// Asks every move of every status as every set of roles, with a requester who can answer and one who cannot, and holds each answer against the approval rules written here:
// who may take a move, where it lands, whether it needs a reason and whether it rolls the record back. Both sides count:
// a machine that refuses a move these rules allow fails here, as does one that takes a move they forbid.
import {
	OPEN,
	decisionsFor,
	moveOf,
	transition,
	type ApprovalDecision,
	type ApprovalMove,
	type ApprovalRole
} from './machine.kernel.ts';

/** Written out: the gate's checker lists no values of a type that comes through a package's. */
type Status = 'Pending' | 'ChangesRequested' | 'Approved' | 'Rejected' | 'Superseded' | 'Withdrawn';
type At = 0 | 1;
/** Every set of roles one caller can hold on a request. */
type Caller =
	| 'nobody'
	| 'approver'
	| 'requester'
	| 'superseder'
	| 'approver, requester'
	| 'approver, superseder'
	| 'requester, superseder'
	| 'approver, requester, superseder';
type Rule = {
	readonly by: readonly ApprovalRole[];
	readonly needsReason: boolean;
	readonly rollsBack: boolean;
	/** Where the move lands from the first and from the last of two steps. */
	readonly lands: readonly [string, string];
};

/** An open request by what it waits for; one whose requester cannot answer waits for its deciders, sent back or not. */
type Waits = 'Pending' | 'ChangesRequested' | 'Unanswerable';

const STEPS = 2;

const ROLES: Readonly<Record<Caller, readonly ApprovalRole[]>> = {
	nobody: [],
	approver: ['approver'],
	requester: ['requester'],
	superseder: ['superseder'],
	'approver, requester': ['approver', 'requester'],
	'approver, superseder': ['approver', 'superseder'],
	'requester, superseder': ['requester', 'superseder'],
	'approver, requester, superseder': ['approver', 'requester', 'superseder']
};

/** The moves an open request takes. A move not listed is no move of that status, whoever asks. */
const RULES: Readonly<Record<Waits, Partial<Record<ApprovalMove, Rule>>>> = {
	Pending: {
		approve: {
			by: ['approver'],
			needsReason: false,
			rollsBack: false,
			lands: ['Pending at 1', 'Approved at 1']
		},
		reject: {
			by: ['approver', 'superseder'],
			needsReason: true,
			rollsBack: true,
			lands: ['Rejected at 0', 'Rejected at 1']
		},
		request_changes: {
			by: ['approver', 'superseder'],
			needsReason: true,
			rollsBack: false,
			lands: ['ChangesRequested at 0', 'ChangesRequested at 1']
		},
		supersede: {
			by: ['superseder'],
			needsReason: true,
			rollsBack: false,
			lands: ['Superseded at 0', 'Superseded at 1']
		},
		withdraw: {
			by: ['requester'],
			needsReason: false,
			rollsBack: true,
			lands: ['Withdrawn at 0', 'Withdrawn at 1']
		}
	},
	ChangesRequested: {
		resubmit: {
			by: ['requester'],
			needsReason: false,
			rollsBack: false,
			lands: ['Pending at 0', 'Pending at 0']
		},
		reject: {
			by: ['approver', 'superseder'],
			needsReason: true,
			rollsBack: true,
			lands: ['Rejected at 0', 'Rejected at 1']
		},
		withdraw: {
			by: ['requester'],
			needsReason: false,
			rollsBack: true,
			lands: ['Withdrawn at 0', 'Withdrawn at 1']
		}
	},
	// nothing is sent back to who cannot answer, and nobody is left to resubmit: it is decided as it stands
	Unanswerable: {
		approve: {
			by: ['approver'],
			needsReason: false,
			rollsBack: false,
			lands: ['Pending at 1', 'Approved at 1']
		},
		reject: {
			by: ['approver', 'superseder'],
			needsReason: true,
			rollsBack: true,
			lands: ['Rejected at 0', 'Rejected at 1']
		},
		supersede: {
			by: ['superseder'],
			needsReason: true,
			rollsBack: false,
			lands: ['Superseded at 0', 'Superseded at 1']
		},
		withdraw: {
			by: ['requester'],
			needsReason: false,
			rollsBack: true,
			lands: ['Withdrawn at 0', 'Withdrawn at 1']
		}
	}
};

/** The buttons each caller is shown; `!` marks one that asks for a reason. */
const BUTTONS: Readonly<Record<Waits, Readonly<Record<Caller, string>>>> = {
	Pending: {
		nobody: '',
		approver: 'approve reject! request_changes!',
		requester: 'withdraw',
		superseder: 'approve! reject! request_changes!',
		'approver, requester': 'approve reject! request_changes! withdraw',
		'approver, superseder': 'approve reject! request_changes!',
		'requester, superseder': 'approve! reject! request_changes! withdraw',
		'approver, requester, superseder': 'approve reject! request_changes! withdraw'
	},
	ChangesRequested: {
		nobody: '',
		approver: 'reject!',
		requester: 'withdraw',
		superseder: 'reject!',
		'approver, requester': 'reject! withdraw',
		'approver, superseder': 'reject!',
		'requester, superseder': 'reject! withdraw',
		'approver, requester, superseder': 'reject! withdraw'
	},
	Unanswerable: {
		nobody: '',
		approver: 'approve reject!',
		requester: 'withdraw',
		superseder: 'approve! reject!',
		'approver, requester': 'approve reject! withdraw',
		'approver, superseder': 'approve reject!',
		'requester, superseder': 'approve! reject! withdraw',
		'approver, requester, superseder': 'approve reject! withdraw'
	}
};

let status: Status = 'Pending';
let step: At = 0;
/** Whether the requester can answer a request for changes. */
let answerable = true;
let asked: ApprovalMove = 'approve';
let caller: Caller = 'nobody';
let withReason = false;

const isOpen = () => status === 'Pending' || status === 'ChangesRequested';
const waits = (): Waits | undefined =>
	status !== 'Pending' && status !== 'ChangesRequested'
		? undefined
		: answerable
			? status
			: 'Unanswerable';
const ruleOf = (): Rule | undefined => {
	const at = waits();
	return at === undefined ? undefined : RULES[at][asked];
};
const mayTake = (rule: Rule): boolean => rule.by.some((role) => ROLES[caller].includes(role));
const answer = () =>
	transition(
		{ status, step },
		STEPS,
		asked,
		new Set(ROLES[caller]),
		withReason ? 'because' : '',
		answerable
	);

// one action a part of the question: every question is reached, and each state leads to a few others, not to all
export function setRequest(at: Status, from: At, canAnswer: boolean) {
	status = at;
	step = from;
	answerable = canAnswer;
}

export function setMove(move: ApprovalMove, reason: boolean) {
	asked = move;
	withReason = reason;
}

export function setCaller(by: Caller) {
	caller = by;
}

/** Pending and ChangesRequested hold the record's lock, nothing else does. */
export function onlyPendingAndChangesRequestedAreOpen() {
	return OPEN.includes(status) === isOpen();
}

export function aMoveIsTakenExactlyWhenItsRuleAllowsIt() {
	const rule = ruleOf();
	const taken = !('refused' in answer());
	return taken === (rule !== undefined && mayTake(rule) && (withReason || !rule.needsReason));
}

export function aTakenMoveLandsWhereItsRuleSays() {
	const result = answer();
	if ('refused' in result) return true;
	const rule = ruleOf();
	return (
		rule !== undefined &&
		`${result.next.status} at ${result.next.step}` === rule.lands[step] &&
		(result.edge.rollback === true) === rule.rollsBack
	);
}

/** No such move first, then not yours, then no reason given: each refusal names the first thing that is wrong. */
export function aRefusalSaysWhatIsWrong() {
	const result = answer();
	if (!('refused' in result)) return true;
	const rule = ruleOf();
	if (rule === undefined) {
		const unanswered = asked === 'request_changes' && waits() === 'Unanswerable';
		return (
			result.refused === 'invalidMove' &&
			result.message.includes('Approve or reject it') === unanswered &&
			result.message.includes(status) === !unanswered &&
			result.message.includes('no longer changes') === !isOpen()
		);
	}
	if (!mayTake(rule))
		return result.refused === 'forbidden' && rule.by.every((role) => result.message.includes(role));
	return result.refused === 'reason';
}

/** A superseder's approve is a supersede, unless they are the step's approver; every other decision is its own move. */
export function onlyASupersedersApproveBecomesASupersede() {
	const supersedes = caller === 'superseder' || caller === 'requester, superseder';
	const moves: Readonly<Record<ApprovalDecision, ApprovalMove>> = {
		approve: supersedes ? 'supersede' : 'approve',
		reject: 'reject',
		request_changes: 'request_changes',
		withdraw: 'withdraw'
	};
	const roles = new Set(ROLES[caller]);
	return (
		moveOf('approve', roles) === moves.approve &&
		moveOf('reject', roles) === moves.reject &&
		moveOf('request_changes', roles) === moves.request_changes &&
		moveOf('withdraw', roles) === moves.withdraw
	);
}

export function theButtonsAreTheDecisionsTheCallerMayTake() {
	const shown = decisionsFor(status, new Set(ROLES[caller]), answerable)
		.map(({ decision, reason }) => (reason === 'required' ? `${decision}!` : decision))
		.join(' ');
	const at = waits();
	return shown === (at === undefined ? '' : BUTTONS[at][caller]);
}
