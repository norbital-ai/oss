// Pure zero-dependency Bulletin ticket lifecycle, system-agent admin-write confirmation pause/approval gate,
// participant isolation, and feedback-tool admission kernel (`./bulletin.ts` and `bulletin.verify.tla.ts`).

export type BulletinStatus = 'open' | 'working' | 'blocked' | 'done' | 'dismissed';

export type SentBulletinStatus = 'received' | 'working' | 'answered' | 'done' | 'closed';

export type BulletinParticipant = Readonly<{
	readonly role: 'reporter' | 'mentioned' | 'commenter' | 'admin';
	readonly subscribed: boolean;
}>;

export type BulletinActionKind =
	'rename' | 'comment' | 'done' | 'dismiss' | 'reopen' | 'assign' | 'pause' | 'steer';

export type BulletinTransitionDecision =
	| {
			readonly ok: false;
			readonly reason: 'not_found' | 'pending_approval' | 'unavailable' | 'invalid';
	  }
	| {
			readonly ok: true;
			readonly kind: BulletinActionKind;
			readonly nextStatus: BulletinStatus;
			readonly resetConversation: boolean;
			readonly startAgent: boolean;
			readonly notifyAgent: boolean;
			readonly stopAgent: boolean;
	  };

const SENT_STATUS_MAP: Readonly<Record<BulletinStatus, Exclude<SentBulletinStatus, 'answered'>>> = {
	open: 'received',
	working: 'working',
	blocked: 'working',
	done: 'done',
	dismissed: 'closed'
};

/** Whether `viewerId` is the ticket's creator or an explicit participant (mentioned/commenter/admin). */
export function isBulletinParticipant(
	ownerMember: string,
	participants: Readonly<Record<string, BulletinParticipant>>,
	viewerId: string
): boolean {
	return ownerMember === viewerId || participants[viewerId] !== undefined;
}

/** Collects subscribed participant member ids for a ticket, excluding `exclude` when provided. */
export function bulletinSubscribers(
	ownerMember: string,
	participants: Readonly<Record<string, BulletinParticipant>>,
	exclude?: string
): readonly string[] {
	const out = new Set<string>();
	if (participants[ownerMember]?.subscribed !== false) out.add(ownerMember);
	for (const [id, state] of Object.entries(participants)) {
		if (state.subscribed) out.add(id);
	}
	if (exclude !== undefined && exclude !== '') out.delete(exclude);
	return [...out];
}

/** Projects internal ticket status + last visible message author into the member-facing status badge. */
export function projectSentStatus(
	status: BulletinStatus,
	lastReplyBy: 'member' | 'administrator' | null
): SentBulletinStatus {
	const base = SENT_STATUS_MAP[status];
	return base !== 'done' && base !== 'closed' && lastReplyBy === 'administrator'
		? 'answered'
		: base;
}

/** Enforces route-level admin isolation (`tickets/*` for participants, `improvements/*` for admins only). */
export function decideBulletinRouteAccess(
	group: string | undefined,
	extra: string | undefined,
	admin: boolean
):
	| { readonly ok: true; readonly personal: boolean }
	| { readonly ok: false; readonly reason: 'not_found' | 'forbidden' } {
	const personal = group === 'tickets';
	if ((!personal && group !== 'improvements') || extra !== undefined) {
		return { ok: false, reason: 'not_found' };
	}
	if (!personal && !admin) return { ok: false, reason: 'forbidden' };
	return { ok: true, personal };
}

/**
 * Transitions a bulletin ticket when a system-agent (`admin: true`) run pauses or terminates:
 * - Only applies to `runPrefix` runs while the ticket is `'working'` or `'blocked'`.
 * - `'cancelled'` returns the ticket to `'open'`.
 * - `'confirm'` (admin-write approval required), `'question'`, or any other terminal end pauses the ticket
 *   in `'blocked'` and alerts administrators and subscribers.
 */
export function transitionTaskEnded(input: {
	readonly run: string;
	readonly runPrefix: string;
	readonly currentStatus: BulletinStatus;
	readonly endState: string;
}):
	| { readonly apply: false }
	| {
			readonly apply: true;
			readonly nextStatus: 'open' | 'blocked';
			readonly notifyAdmin: boolean;
			readonly notifySubscribers: boolean;
			readonly entryKind: 'question' | 'confirm' | 'lifecycle';
	  } {
	if (!input.run.startsWith(input.runPrefix)) return { apply: false };
	if (input.currentStatus !== 'working' && input.currentStatus !== 'blocked') {
		return { apply: false };
	}
	const nextStatus = input.endState === 'cancelled' ? 'open' : 'blocked';
	const entryKind =
		input.endState === 'question'
			? 'question'
			: input.endState === 'confirm'
				? 'confirm'
				: 'lifecycle';
	return {
		apply: true,
		nextStatus,
		notifyAdmin: nextStatus === 'blocked',
		notifySubscribers: nextStatus === 'blocked',
		entryKind
	};
}

/**
 * Decides the exact bulletin ticket state transition for an incoming action while enforcing:
 * - Pending admin-write confirmation/approval gates block `done` and `dismiss` until resolved.
 * - Personal (`tickets`) callers may only `comment` on open tickets; admin lifecycle/steer actions are refused.
 * - `assign` requires `'open'` + live agents; `pause` requires `'working'` + active conversation;
 *   `steer` requires `'working' | 'blocked'` + active conversation + non-empty text + live agents.
 */
export function decideBulletinTransition(input: {
	readonly personal: boolean;
	readonly method: string;
	readonly action: string | undefined;
	readonly status: BulletinStatus;
	readonly hasConversation: boolean;
	readonly hasPendingApproval: boolean;
	readonly agentsAvailable: boolean;
	readonly hasText: boolean;
	readonly hasTitle: boolean;
}): BulletinTransitionDecision {
	const closed = input.status === 'done' || input.status === 'dismissed';
	if (
		(input.action === 'dismiss' || input.action === 'done') &&
		input.hasConversation &&
		input.hasPendingApproval
	) {
		return { ok: false, reason: 'pending_approval' };
	}
	if (input.method === 'PATCH' && !input.personal && input.action === undefined && input.hasTitle) {
		return {
			ok: true,
			kind: 'rename',
			nextStatus: input.status,
			resetConversation: false,
			startAgent: false,
			notifyAgent: false,
			stopAgent: false
		};
	}
	if (input.method !== 'POST' || (input.personal && input.action !== 'comment')) {
		return { ok: false, reason: 'not_found' };
	}
	if (input.action === 'comment' && input.hasText && (!input.personal || !closed)) {
		return {
			ok: true,
			kind: 'comment',
			nextStatus: input.status,
			resetConversation: false,
			startAgent: false,
			notifyAgent: false,
			stopAgent: false
		};
	}
	if (input.action === 'done' && !closed && input.status !== 'working') {
		return {
			ok: true,
			kind: 'done',
			nextStatus: 'done',
			resetConversation: false,
			startAgent: false,
			notifyAgent: false,
			stopAgent: false
		};
	}
	if (
		input.action === 'dismiss' &&
		!closed &&
		(input.status !== 'working' || input.hasConversation)
	) {
		return {
			ok: true,
			kind: 'dismiss',
			nextStatus: 'dismissed',
			resetConversation: false,
			startAgent: false,
			notifyAgent: false,
			stopAgent: input.hasConversation
		};
	}
	if (input.action === 'reopen' && closed) {
		return {
			ok: true,
			kind: 'reopen',
			nextStatus: 'open',
			resetConversation: false,
			startAgent: false,
			notifyAgent: false,
			stopAgent: false
		};
	}
	if (input.action === 'assign' && input.status === 'open') {
		if (!input.agentsAvailable) return { ok: false, reason: 'unavailable' };
		return {
			ok: true,
			kind: 'assign',
			nextStatus: 'working',
			resetConversation: true,
			startAgent: true,
			notifyAgent: false,
			stopAgent: false
		};
	}
	if (input.action === 'pause' && input.status === 'working' && input.hasConversation) {
		return {
			ok: true,
			kind: 'pause',
			nextStatus: 'open',
			resetConversation: false,
			startAgent: false,
			notifyAgent: false,
			stopAgent: true
		};
	}
	if (
		input.action === 'steer' &&
		input.hasText &&
		input.hasConversation &&
		(input.status === 'working' || input.status === 'blocked')
	) {
		if (!input.agentsAvailable) return { ok: false, reason: 'unavailable' };
		return {
			ok: true,
			kind: 'steer',
			nextStatus: 'working',
			resetConversation: false,
			startAgent: false,
			notifyAgent: true,
			stopAgent: false
		};
	}
	return { ok: false, reason: 'invalid' };
}

/** Reopens a closed duplicate ticket on a matching new report while keeping open/working/blocked status intact. */
export function decideDuplicateReopen(status: BulletinStatus): {
	readonly wasClosed: boolean;
	readonly nextStatus: BulletinStatus;
} {
	const wasClosed = status === 'done' || status === 'dismissed';
	return { wasClosed, nextStatus: wasClosed ? 'open' : status };
}

/** Validates a ticket link request, rejecting self-links and computing closure + subscriber transfer for `solved_by`. */
export function decideTicketLink(input: {
	readonly sourceId: string;
	readonly sourceStatus: BulletinStatus;
	readonly targetId: string;
	readonly kind: 'reference' | 'solved_by';
	readonly shouldClose: boolean;
}):
	| { readonly ok: false; readonly reason: 'self_link' }
	| {
			readonly ok: true;
			readonly nextStatus: BulletinStatus;
			readonly transferSubscribers: boolean;
	  } {
	if (input.sourceId === input.targetId || input.targetId === '') {
		return { ok: false, reason: 'self_link' };
	}
	const closed = input.sourceStatus === 'done' || input.sourceStatus === 'dismissed';
	const nextStatus =
		input.kind === 'solved_by' && input.shouldClose && !closed ? 'done' : input.sourceStatus;
	return {
		ok: true,
		nextStatus,
		transferSubscribers: input.kind === 'solved_by'
	};
}

/** Admits the interactive confirmation-gated `feedback` host tool only for live internal members without preview/kiosk/render. */
export function admitFeedbackTool(input: {
	readonly actorKind: string;
	readonly external: boolean;
	readonly hasPreview: boolean;
	readonly isKiosk: boolean;
	readonly isRender: boolean;
	readonly alreadyRegistered: boolean;
}): boolean {
	return (
		input.actorKind === 'member' &&
		!input.external &&
		!input.hasPreview &&
		!input.isKiosk &&
		!input.isRender &&
		!input.alreadyRegistered
	);
}
