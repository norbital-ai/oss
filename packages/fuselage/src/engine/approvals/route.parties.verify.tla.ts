// Direct-import formal verification of production `route.kernel.ts`: whose request can be sent back for changes, and who
// sees all a request holds. Asks each kind of requester, active or not, and each part a viewer took at each status, and
// holds the answers against the lists written here.
import { answerable, seesHeld, tookPart, type ApprovalRequestState } from './route.kernel.ts';
import type { Authority } from '../contracts.ts';

/** Written out: the gate's checker lists no values of a type that comes through a package's. */
type Status = 'Pending' | 'ChangesRequested' | 'Approved' | 'Rejected' | 'Superseded' | 'Withdrawn';
type Requester =
	| 'member:asker'
	| 'envoy:asker'
	| 'api_key:asker'
	| 'visitor:asker'
	| 'system:asker'
	| 'membership:asker';
type Viewer = 'asker' | 'decider' | 'earlier decider' | 'boss' | 'stranger';

/** Who can save a record they asked about again. */
const COMES_BACK: readonly Requester[] = ['member:asker', 'envoy:asker', 'api_key:asker'];

const ID: Readonly<Record<Viewer, string>> = {
	asker: 'asker',
	decider: 'decider',
	'earlier decider': 'earlier',
	boss: 'boss',
	stranger: 'stranger'
};

let requester: Requester = 'member:asker';
let active = true;
let guarded = false;
let status: Status = 'Pending';
let viewer: Viewer = 'asker';

const request = (): ApprovalRequestState & {
	readonly log: readonly { readonly by: string }[];
} => ({
	status,
	step: 0,
	requester,
	user: null,
	requester_active: active,
	route: {
		steps: [{ name: 'Review', teams: [], users: ['decider'], required: 1 }],
		superseded_by: [],
		...(guarded ? { __fuselageReadGuards: {} } : {})
	},
	// the earlier decider signed a step of the flow as it was; the boss never acted on it
	log: [{ by: requester }, { by: 'member:earlier' }, { by: 'member:decider' }]
});
const authority = (): Authority => ({
	key: viewer,
	actor: {
		kind: 'member',
		id: ID[viewer],
		email: null,
		phone: null,
		external: false,
		party: null,
		teams: [],
		team_path: [],
		admin: viewer === 'boss'
	},
	admin: viewer === 'boss',
	policies: [],
	models: {},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: []
});

// whether the requester can answer says nothing of who sees it: each is asked beside the other's first value
export function setRequester(by: Requester, isActive: boolean, hasReadGuards: boolean) {
	if (viewer !== 'asker' || status !== 'Pending') return;
	requester = by;
	active = isActive;
	guarded = hasReadGuards;
}

export function setViewer(by: Viewer, at: Status) {
	if (!active || guarded) return;
	viewer = by;
	status = at;
}

/** A member or a key that is still active, or a person on a channel; never a run, a visitor, or a request an automation's reads hold. */
export function changesAreAskedOnlyOfWhoComesBack() {
	return answerable(request()) === (active && !guarded && COMES_BACK.includes(requester));
}

/** Whoever asked or decided, by the log, whatever became of the request; its requester by their own kind alone. */
export function partIsTakenByWhoAskedOrDecided() {
	return (
		tookPart(request(), authority()) ===
		((viewer === 'asker' && requester === 'member:asker') ||
			viewer === 'decider' ||
			viewer === 'earlier decider')
	);
}

/** While it is open, who may act on it now; once it closed, who took part, and nobody else: not even who might have decided it. */
export function whatARequestHoldsIsSeenByItsParties() {
	const open = status === 'Pending' || status === 'ChangesRequested';
	const asked = viewer === 'asker' && requester === 'member:asker';
	return (
		seesHeld(request(), authority()) ===
		(asked || viewer === 'decider' || (open ? viewer === 'boss' : viewer === 'earlier decider'))
	);
}
