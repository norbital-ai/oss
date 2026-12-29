// Direct-import formal verification of production `bulletin.kernel.ts`.
// Exhaustively model-checks the Bulletin ticket & system-agent (`admin: true`) confirmation/approval pause
// state machine: pending admin-write confirmations strictly block `done`/`dismiss`, `confirm`/`question` ends
// always pause into `'blocked'`, personal callers cannot invoke admin actions or read non-participant tickets,
// self-links are refused, and the confirmation-gated feedback tool stays isolated to internal live members.
import {
	admitFeedbackTool,
	bulletinSubscribers,
	decideBulletinRouteAccess,
	decideBulletinTransition,
	decideDuplicateReopen,
	decideTicketLink,
	isBulletinParticipant,
	projectSentStatus,
	transitionTaskEnded,
	type BulletinParticipant,
	type BulletinStatus
} from './bulletin.kernel.ts';

type AdminAction =
	'assign' | 'pause' | 'steer' | 'done' | 'dismiss' | 'reopen' | 'comment' | 'rename';
type EndKind = 'confirm' | 'question' | 'cancelled' | 'error';

const PARTICIPANTS: Readonly<Record<string, BulletinParticipant>> = {
	owner: { role: 'reporter', subscribed: true },
	peer: { role: 'mentioned', subscribed: true },
	muted: { role: 'commenter', subscribed: false }
};

let status: BulletinStatus = 'open';
let hasConversation = false;
let hasPendingApproval = false;
let agentsAvailable = true;

let closedWhilePendingApproval = false;
let confirmFailedToBlock = false;
let personalBypassedAdmin = false;
let illegalLifecycleMove = false;
let isolationBroken = false;

export function toggleAgents() {
	agentsAvailable = !agentsAvailable;
}

export function attachConversation() {
	if (status === 'working' && !hasConversation) {
		hasConversation = true;
	}
}

export function adminStep(action: AdminAction, hasText: boolean) {
	const route = decideBulletinRouteAccess('improvements', undefined, true);
	if (!route.ok || route.personal) isolationBroken = true;

	const res = decideBulletinTransition({
		personal: false,
		method: action === 'rename' ? 'PATCH' : 'POST',
		action: action === 'rename' ? undefined : action,
		status,
		hasConversation,
		hasPendingApproval,
		agentsAvailable,
		hasText,
		hasTitle: action === 'rename'
	});
	if (!res.ok) {
		if (
			(action === 'done' || action === 'dismiss') &&
			hasConversation &&
			hasPendingApproval &&
			res.reason !== 'pending_approval'
		) {
			closedWhilePendingApproval = true;
		}
		return;
	}
	if ((res.kind === 'done' || res.kind === 'dismiss') && hasConversation && hasPendingApproval) {
		closedWhilePendingApproval = true;
	}
	if (res.kind === 'pause' && (!hasConversation || status !== 'working')) {
		illegalLifecycleMove = true;
	}
	if (res.kind === 'assign' && (!agentsAvailable || status !== 'open')) {
		illegalLifecycleMove = true;
	}
	if (res.kind === 'done' && status === 'working') {
		illegalLifecycleMove = true;
	}
	status = res.nextStatus;
	if (res.resetConversation) {
		hasConversation = false;
		hasPendingApproval = false;
	}
}

export function memberStep(action: AdminAction, hasText: boolean) {
	const forbiddenRoute = decideBulletinRouteAccess('improvements', undefined, false);
	if (forbiddenRoute.ok || forbiddenRoute.reason !== 'forbidden') personalBypassedAdmin = true;

	const res = decideBulletinTransition({
		personal: true,
		method: action === 'rename' ? 'PATCH' : 'POST',
		action: action === 'rename' ? undefined : action,
		status,
		hasConversation,
		hasPendingApproval,
		agentsAvailable,
		hasText,
		hasTitle: action === 'rename'
	});
	if (res.ok && res.kind !== 'comment') {
		personalBypassedAdmin = true;
	}
	if (res.ok && (status === 'done' || status === 'dismissed')) {
		personalBypassedAdmin = true;
	}
}

export function agentTaskEnds(endState: EndKind) {
	const res = transitionTaskEnded({
		run: 'bulletin/r1',
		runPrefix: 'bulletin/',
		currentStatus: status,
		endState
	});
	if (!res.apply) {
		if (status === 'working' || status === 'blocked') confirmFailedToBlock = true;
		return;
	}
	if (
		(endState === 'confirm' || endState === 'question') &&
		(res.nextStatus !== 'blocked' || !res.notifyAdmin)
	) {
		confirmFailedToBlock = true;
	}
	status = res.nextStatus;
	hasConversation = true;
	if (endState === 'confirm') {
		hasPendingApproval = true;
	} else if (endState === 'cancelled') {
		hasPendingApproval = false;
	}
}

export function resolvePendingApproval() {
	if (hasPendingApproval) {
		hasPendingApproval = false;
	}
}

export function duplicateReportArrives() {
	const dup = decideDuplicateReopen(status);
	if ((status === 'done' || status === 'dismissed') && dup.nextStatus !== 'open') {
		illegalLifecycleMove = true;
	}
	status = dup.nextStatus;
}

export function probeLinkAndProjection(
	kind: 'reference' | 'solved_by',
	shouldClose: boolean,
	selfLink: boolean,
	adminReplied: boolean
) {
	const link = decideTicketLink({
		sourceId: 't1',
		sourceStatus: status,
		targetId: selfLink ? 't1' : 't2',
		kind,
		shouldClose
	});
	if (selfLink && link.ok) isolationBroken = true;
	if (!selfLink && !link.ok) isolationBroken = true;

	const projected = projectSentStatus(status, adminReplied ? 'administrator' : 'member');
	if (
		(status === 'done' && projected !== 'done') ||
		(status === 'dismissed' && projected !== 'closed')
	) {
		isolationBroken = true;
	}
	if (status !== 'done' && status !== 'dismissed' && adminReplied && projected !== 'answered') {
		isolationBroken = true;
	}

	if (isBulletinParticipant('owner', PARTICIPANTS, 'stranger')) isolationBroken = true;
	if (!isBulletinParticipant('owner', PARTICIPANTS, 'peer')) isolationBroken = true;
	const subs = bulletinSubscribers('owner', PARTICIPANTS, 'owner');
	if (subs.includes('owner') || subs.includes('muted') || !subs.includes('peer')) {
		isolationBroken = true;
	}
	if (
		admitFeedbackTool({
			actorKind: 'member',
			external: true,
			hasPreview: false,
			isKiosk: false,
			isRender: false,
			alreadyRegistered: false
		}) ||
		!admitFeedbackTool({
			actorKind: 'member',
			external: false,
			hasPreview: false,
			isKiosk: false,
			isRender: false,
			alreadyRegistered: false
		})
	) {
		isolationBroken = true;
	}
}

export function pendingApprovalAlwaysBlocksClosure() {
	return (
		!closedWhilePendingApproval &&
		!(hasPendingApproval && hasConversation && (status === 'done' || status === 'dismissed'))
	);
}

export function confirmationAlwaysPausesAgentAndAlertsAdmin() {
	return !confirmFailedToBlock && status.length > 0;
}

export function personalAndParticipantIsolationPreserved() {
	return (
		!personalBypassedAdmin &&
		!isolationBroken &&
		!illegalLifecycleMove &&
		(agentsAvailable ? !illegalLifecycleMove : !personalBypassedAdmin)
	);
}
