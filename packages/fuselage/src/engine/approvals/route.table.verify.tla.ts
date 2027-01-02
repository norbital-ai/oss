// Direct-import formal verification of production `route.kernel.ts`, its answers one by one.
// Asks each caller's part in each request, and holds the answer against the tables written here: which gate they sign,
// who may supersede, who is the requester. Both sides count: a kernel that lets nobody approve fails here, as does one
// that lets the wrong person. `route.verify.tla.ts` proves the same kernel over the life of one request.
import {
	canApprove,
	canSupersede,
	firstEligibleGate,
	gateSigners,
	isExactRequester,
	participant,
	rolesOf,
	stepGates,
	stepSatisfied,
	type ApprovalRequestState
} from './route.kernel.ts';
import type { Authority } from '../contracts.ts';
import type { ApprovalGate, ApprovalStep } from '../../protocol/approval-flow.ts';

type Caller =
	| 'asker'
	| 'boss'
	| 'boss as asker'
	| 'boss as seller'
	| 'asker as seller'
	| 'seller'
	| 'colleague'
	| 'named'
	| 'treasurer'
	| 'seller and treasurer'
	| 'chief'
	| 'outsider'
	| 'system';
type Request =
	| 'new'
	| 'one of two sales signatures'
	| 'sales gate met'
	| 'finance gate met'
	| 'signed by who holds both teams'
	| 'last step'
	| 'asked by boss as asker'
	| 'asked by an automation';
/** Written out: the gate's checker lists no values of a type that comes through a package's. */
type Status = 'Pending' | 'ChangesRequested' | 'Approved' | 'Rejected' | 'Superseded' | 'Withdrawn';
type Count = 0 | 1 | 2 | 3;

// who asks is named a decider too, and sits in the team: neither lets them sign their own request
const SALES: ApprovalGate = {
	name: 'Sales',
	teams: ['sales'],
	users: ['asker', 'named'],
	required: 2
};
const FINANCE: ApprovalGate = { name: 'Finance', teams: ['finance'], users: [], required: 1 };
const BOTH_GATES: ApprovalStep = { name: 'Review', all: [SALES, FINANCE] };
const ONE_GATE: ApprovalStep = { name: 'Final', teams: ['sales'], users: ['named'], required: 1 };

const memberAs = (id: string, teams: readonly string[], by?: string, admin = false): Authority => ({
	key: `${id}:${by ?? 'direct'}`,
	actor: {
		kind: 'member',
		id,
		email: null,
		phone: null,
		external: false,
		party: null,
		teams: [...teams],
		// a parent team's place in the graph gives no say of its own
		team_path: ['sales', 'finance', 'exec'],
		admin
	},
	admin,
	policies: [],
	models: {},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: [],
	...(by === undefined ? {} : { preview: { by, team: null } })
});

const authorityOf = (caller: Caller): Authority => {
	switch (caller) {
		case 'asker':
			return memberAs('asker', ['sales', 'exec']);
		case 'boss':
			return memberAs('boss', [], undefined, true);
		case 'boss as asker':
			return memberAs('asker', ['sales', 'exec'], 'boss');
		case 'boss as seller':
			return memberAs('seller', ['sales'], 'boss');
		case 'asker as seller':
			return memberAs('seller', ['sales'], 'asker');
		case 'seller':
			return memberAs('seller', ['sales']);
		case 'colleague':
			return memberAs('colleague', ['support', 'sales']);
		case 'named':
			return memberAs('named', []);
		case 'treasurer':
			return memberAs('treasurer', ['finance']);
		case 'seller and treasurer':
			return memberAs('both', ['sales', 'finance']);
		case 'chief':
			return memberAs('chief', ['exec']);
		case 'outsider':
			return memberAs('outsider', ['support']);
		case 'system':
			return {
				...memberAs('system', [], undefined, true),
				actor: { kind: 'system', run: 'other', by: { automation: 'job' } }
			};
	}
};

/** The gate each caller may sign; a caller not named signs none. */
const SIGNS: Readonly<Record<Request, Partial<Record<Caller, 0 | 1>>>> = {
	new: {
		'boss as seller': 0,
		seller: 0,
		colleague: 0,
		named: 0,
		treasurer: 1,
		'seller and treasurer': 0
	},
	'one of two sales signatures': {
		colleague: 0,
		named: 0,
		treasurer: 1,
		'seller and treasurer': 0
	},
	'sales gate met': { treasurer: 1, 'seller and treasurer': 1 },
	'finance gate met': {
		'boss as seller': 0,
		seller: 0,
		colleague: 0,
		named: 0,
		'seller and treasurer': 0
	},
	'signed by who holds both teams': {
		'boss as seller': 0,
		seller: 0,
		colleague: 0,
		named: 0,
		treasurer: 1,
		'seller and treasurer': 1
	},
	'last step': {
		'boss as seller': 0,
		seller: 0,
		colleague: 0,
		named: 0,
		'seller and treasurer': 0
	},
	'asked by boss as asker': {
		seller: 0,
		colleague: 0,
		named: 0,
		treasurer: 1,
		'seller and treasurer': 0
	},
	'asked by an automation': {
		asker: 0,
		'boss as asker': 0,
		'boss as seller': 0,
		'asker as seller': 0,
		seller: 0,
		colleague: 0,
		named: 0,
		treasurer: 1,
		'seller and treasurer': 0
	}
};
/** Who of them `distinct_approvers` bars, having signed this request before. */
const SIGNED_BEFORE: Partial<Record<Request, readonly Caller[]>> = {
	'signed by who holds both teams': ['seller and treasurer'],
	'last step': ['seller', 'boss as seller', 'named']
};
/** Who decides in any step's place; everywhere else it is the chief and the administrator. */
const SUPERSEDES: Partial<Record<Request, readonly Caller[]>> = {
	'asked by boss as asker': ['chief'],
	'asked by an automation': ['asker', 'boss as asker', 'chief', 'boss']
};
/** The signatures of each gate of the current step. */
const SIGNERS: Readonly<Record<Request, readonly (readonly string[])[]>> = {
	new: [[], []],
	'one of two sales signatures': [['seller'], []],
	'sales gate met': [['seller', 'named'], []],
	'finance gate met': [[], ['treasurer']],
	'signed by who holds both teams': [['both'], []],
	'last step': [[]],
	'asked by boss as asker': [[], []],
	'asked by an automation': [[], []]
};

let request: Request = 'new';
let caller: Caller = 'seller';
let status: Status = 'Pending';
let distinct = false;
let sales: Count = 0;
let finance: Count = 0;

const requested = (): ApprovalRequestState => {
	const signers = SIGNERS[request];
	return {
		status,
		step: request === 'last step' ? 1 : 0,
		requester: request === 'asked by an automation' ? 'system:run' : 'member:asker',
		user:
			request === 'asked by an automation'
				? null
				: request === 'asked by boss as asker'
					? 'boss'
					: 'asker',
		requester_active: true,
		route: {
			steps: [BOTH_GATES, ONE_GATE],
			superseded_by: ['exec'],
			...(distinct ? { distinct_approvers: true } : {}),
			// a request nobody signed holds no list, and one may hold fewer lists than its step has gates
			...(signers.some((gate) => gate.length > 0)
				? { __fuselageGateSigners: signers.filter((gate, i) => i === 0 || gate.length > 0) }
				: {}),
			...(request === 'last step'
				? { __fuselagePriorSigners: [{ step: 0, signers: ['seller', 'named', 'treasurer'] }] }
				: {})
		}
	};
};

const signs = (): number =>
	distinct && (SIGNED_BEFORE[request] ?? []).includes(caller) ? -1 : (SIGNS[request][caller] ?? -1);
const supersedes = (): boolean => (SUPERSEDES[request] ?? ['chief', 'boss']).includes(caller);
const isRequester = (): boolean => caller === 'asker' && request !== 'asked by an automation';

// one action a part of the question, each after the part before it: every question is reached, and by one way
export function setRequest(of: Request, distinctApprovers: boolean) {
	if (caller !== 'seller' || status !== 'Pending' || sales + finance > 0) return;
	request = of;
	distinct = distinctApprovers;
}

/** A status decides who takes part, whatever the flow's rule on earlier signers. */
export function setStatus(at: Status) {
	if (caller !== 'seller' || distinct || sales + finance > 0) return;
	status = at;
}

export function setCaller(by: Caller) {
	if (caller !== 'seller' || sales + finance > 0) return;
	caller = by;
}

/** Signatures are counted beside one request alone: who asks says nothing about them. */
export function countSignatures(ofSales: Count, ofFinance: Count) {
	if (request !== 'new' || caller !== 'seller' || status !== 'Pending' || distinct) return;
	sales = ofSales;
	finance = ofFinance;
}

export function eachCallerSignsExactlyTheirGate() {
	const asked = requested();
	const auth = authorityOf(caller);
	return firstEligibleGate(asked, auth) === signs() && canApprove(asked, auth) === (signs() !== -1);
}

export function onlySupersedersWhoDidNotAskSupersede() {
	return canSupersede(requested(), authorityOf(caller)) === supersedes();
}

export function onlyWhoAskedInPersonIsTheRequester() {
	return isExactRequester(requested(), authorityOf(caller)) === isRequester();
}

export function aCallerHoldsExactlyTheirRoles() {
	const roles = rolesOf(requested(), authorityOf(caller));
	return (
		roles.has('approver') === (signs() !== -1) &&
		roles.has('requester') === isRequester() &&
		roles.has('superseder') === supersedes()
	);
}

export function whoHoldsARoleTakesPartWhileTheRequestIsOpen() {
	const open = status === 'Pending' || status === 'ChangesRequested';
	return (
		participant(requested(), authorityOf(caller)) ===
		(open && (signs() !== -1 || isRequester() || supersedes()))
	);
}

export function everyGateOfTheStepHasItsSignatures() {
	const signers = gateSigners(requested());
	const expected = SIGNERS[request];
	return (
		signers.length === expected.length &&
		expected.every((gate, i) => gate.join() === signers[i]?.join())
	);
}

export function aStepIsMetByTheSignaturesEachGateRequires() {
	const signed = [['a', 'b', 'c'].slice(0, sales), ['d', 'e', 'f'].slice(0, finance)];
	return (
		stepSatisfied(BOTH_GATES, signed) === (sales >= 2 && finance >= 1) &&
		stepSatisfied(ONE_GATE, signed) === sales >= 1
	);
}

/** The step a request is at is its list of gates, or itself the only one. */
export function aStepIsItsGates() {
	if (request !== 'last step') {
		const both = stepGates(BOTH_GATES);
		return both.length === 2 && both[0] === SALES && both[1] === FINANCE;
	}
	const [only, ...more] = stepGates(ONE_GATE);
	return (
		more.length === 0 &&
		only !== undefined &&
		!('name' in only) &&
		only.teams.join() === 'sales' &&
		only.users.join() === 'named' &&
		only.required === 1
	);
}
