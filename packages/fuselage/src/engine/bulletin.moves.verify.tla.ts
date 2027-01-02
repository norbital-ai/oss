// Direct-import formal verification of production `bulletin.kernel.ts`: what each act makes of a ticket.
// Every act on a ticket in every status, with and without an agent's conversation, is held against the answer written
// here: what must happen as well as what must not, and each thing the agent is to be told or stopped for.
// Proves:
// 1. An administrator's act moves a ticket, starts, steers or stops its agent, exactly as the tables say.
// 2. A member only comments, and only on a ticket that is not closed.
// 3. A ticket whose agent waits for an approval is neither done nor dismissed.
// 4. The end of an agent's run touches only a ticket it works on: a cancelled one opens it again in silence, and every
//    other blocks it and alerts the administrators and the subscribers.
// 5. A matching report opens a closed ticket again and leaves any other where it stands; only a link that solves and
//    closes ends a ticket.
import {
	decideBulletinTransition,
	decideDuplicateReopen,
	decideTicketLink,
	projectSentStatus,
	transitionTaskEnded,
	type BulletinStatus,
	type BulletinTransitionDecision
} from './bulletin.kernel.ts';

type Act = 'comment' | 'done' | 'dismiss' | 'reopen' | 'assign' | 'pause' | 'steer' | 'archive';
type Answers = Readonly<Record<BulletinStatus, string>>;

const NEVER: Answers = {
	open: 'invalid',
	working: 'invalid',
	blocked: 'invalid',
	done: 'invalid',
	dismissed: 'invalid'
};
/** The status each act leaves, and what it does to the agent: of a ticket no agent has a conversation about. */
const QUIET: Readonly<Record<Act, Answers>> = {
	comment: {
		open: 'open',
		working: 'working',
		blocked: 'blocked',
		done: 'done',
		dismissed: 'dismissed'
	},
	done: { ...NEVER, open: 'done', blocked: 'done' },
	dismiss: { ...NEVER, open: 'dismissed', blocked: 'dismissed' },
	reopen: { ...NEVER, done: 'open', dismissed: 'open' },
	assign: { ...NEVER, open: 'working, afresh, starts' },
	pause: NEVER,
	steer: NEVER,
	archive: NEVER
};
/** Of a ticket an agent has a conversation about. */
const WITH_AGENT: Readonly<Record<Act, Answers>> = {
	...QUIET,
	dismiss: {
		...NEVER,
		open: 'dismissed, stops',
		working: 'dismissed, stops',
		blocked: 'dismissed, stops'
	},
	pause: { ...NEVER, working: 'open, stops' },
	steer: { ...NEVER, working: 'working, tells', blocked: 'working, tells' }
};
/** What the member who reported a ticket sees: while they wrote last, or nobody did; and once an administrator replied. */
const SENT: Readonly<Record<BulletinStatus, readonly [string, string]>> = {
	open: ['received', 'answered'],
	working: ['working', 'answered'],
	blocked: ['working', 'answered'],
	done: ['done', 'done'],
	dismissed: ['closed', 'closed']
};
/** What the end of a run makes of its ticket: its status, who is alerted, and how the thread tells it. */
const ENDS: Readonly<Record<string, string>> = {
	cancelled: 'open, silent, lifecycle',
	question: 'blocked, alerts, question',
	confirm: 'blocked, alerts, confirm',
	done: 'blocked, alerts, lifecycle',
	failed: 'blocked, alerts, lifecycle'
};
/** After a matching report, and after a link that solves and closes. */
const REPORTED: Answers = {
	open: 'open',
	working: 'working',
	blocked: 'blocked',
	done: 'open',
	dismissed: 'open'
};
const SOLVED: Answers = {
	open: 'done',
	working: 'done',
	blocked: 'done',
	done: 'done',
	dismissed: 'dismissed'
};

let status: BulletinStatus = 'open';
let act: Act = 'comment';
let hasConversation = false;

export function asks(to: Act, on: BulletinStatus, withAgent: boolean) {
	act = to;
	status = on;
	hasConversation = withAgent;
}

type Asked = Parameters<typeof decideBulletinTransition>[0];
const decided = (over: Partial<Asked> = {}) =>
	decideBulletinTransition({
		personal: false,
		method: 'POST',
		action: act,
		status,
		hasConversation,
		hasPendingApproval: false,
		agentsAvailable: true,
		hasText: true,
		hasTitle: false,
		...over
	});
const said = (answer: BulletinTransitionDecision) =>
	answer.ok
		? [
				answer.nextStatus,
				...(answer.resetConversation ? ['afresh'] : []),
				...(answer.startAgent ? ['starts'] : []),
				...(answer.notifyAgent ? ['tells'] : []),
				...(answer.stopAgent ? ['stops'] : [])
			].join(', ')
		: answer.reason;
const expected = () => (hasConversation ? WITH_AGENT : QUIET)[act][status];

export function anAdministratorsActDoesWhatTheTableSays() {
	const answer = decided();
	return said(answer) === expected() && (!answer.ok || answer.kind === act);
}

/** A comment and a steer are their words; only what puts an agent to work needs one. */
export function anActWithoutWhatItNeedsIsRefused() {
	const usual = expected(),
		possible = usual !== 'invalid';
	const wordless = act === 'comment' || act === 'steer' ? 'invalid' : usual;
	const agentless = possible && (act === 'assign' || act === 'steer') ? 'unavailable' : usual;
	return (
		said(decided({ hasText: false })) === wordless &&
		said(decided({ agentsAvailable: false })) === agentless
	);
}

/** Without a conversation there is no agent whose approval could be pending. */
export function aPendingApprovalHoldsTheTicketOpen() {
	const held = hasConversation && (act === 'done' || act === 'dismiss');
	return said(decided({ hasPendingApproval: true })) === (held ? 'pending_approval' : expected());
}

export function aMemberOnlyCommentsOnATicketThatIsNotClosed() {
	const closed = status === 'done' || status === 'dismissed';
	return (
		said(decided({ personal: true })) ===
			(act !== 'comment' ? 'not_found' : closed ? 'invalid' : status) &&
		said(decided({ personal: true, hasText: false })) ===
			(act === 'comment' ? 'invalid' : 'not_found')
	);
}

/** A rename is an administrator's PATCH with a title and no act; every other act is a POST. */
export function onlyAnAdministratorRenames() {
	const renames = { method: 'PATCH', action: undefined, hasTitle: true };
	const renamed = decided(renames);
	return (
		said(renamed) === status &&
		renamed.ok &&
		renamed.kind === 'rename' &&
		said(decided({ ...renames, hasTitle: false })) === 'not_found' &&
		said(decided({ ...renames, personal: true })) === 'not_found' &&
		said(decided({ ...renames, method: 'POST' })) === 'invalid' &&
		said(decided({ ...renames, action: act })) === 'not_found' &&
		said(decided({ method: 'GET' })) === 'not_found'
	);
}

export function theEndOfARunTouchesOnlyTheTicketItWorksOn() {
	const works = status === 'working' || status === 'blocked';
	return Object.entries(ENDS).every(([endState, answer]) => {
		const ended = (run: string) =>
			transitionTaskEnded({ run, runPrefix: 'bulletin/', currentStatus: status, endState });
		const end = ended('bulletin/r1');
		if (ended('r1').apply || ended('host/bulletin/r1').apply) return false;
		if (!end.apply) return !works;
		const alerts = end.notifyAdmin ? 'alerts' : 'silent';
		return (
			works &&
			end.notifySubscribers === end.notifyAdmin &&
			`${end.nextStatus}, ${alerts}, ${end.entryKind}` === answer
		);
	});
}

export function aMatchingReportOpensOnlyAClosedTicket() {
	const { wasClosed, nextStatus } = decideDuplicateReopen(status);
	return (
		nextStatus === REPORTED[status] && wasClosed === (status === 'done' || status === 'dismissed')
	);
}

export function onlyALinkThatSolvesAndClosesEndsATicket() {
	const linked = (kind: 'reference' | 'solved_by', shouldClose: boolean, targetId = 't2') => {
		const link = decideTicketLink({
			sourceId: 't1',
			sourceStatus: status,
			targetId,
			kind,
			shouldClose
		});
		return link.ok
			? `${link.nextStatus}${link.transferSubscribers ? ', takes subscribers' : ''}`
			: link.reason;
	};
	return (
		linked('solved_by', true) === `${SOLVED[status]}, takes subscribers` &&
		linked('solved_by', false) === `${status}, takes subscribers` &&
		linked('reference', true) === status &&
		linked('reference', false) === status &&
		linked('solved_by', true, 't1') === 'self_link' &&
		linked('reference', false, '') === 'self_link'
	);
}

export function aMemberSeesWhereTheirTicketStands() {
	const [waiting, answered] = SENT[status];
	return (
		projectSentStatus(status, null) === waiting &&
		projectSentStatus(status, 'member') === waiting &&
		projectSentStatus(status, 'administrator') === answered
	);
}
