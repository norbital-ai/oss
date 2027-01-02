// Direct-import formal verification of production `bulletin.kernel.ts`: who is let in, and who is told.
// A ticket's owner and one more person are each no participant, subscribed or unsubscribed; every path is asked for by
// a member and by an administrator.
// Proves:
// 1. The owner hears of their ticket until they unsubscribe, another only once subscribed, and each of them once.
// 2. Its owner and its participants may read a ticket, subscribed or not, and nobody else.
// 3. A member reaches tickets, an administrator improvements too, and neither a path that does not exist.
// 4. The feedback tool is offered to a live internal member once, and to nobody else.
import {
	admitFeedbackTool,
	bulletinSubscribers,
	decideBulletinRouteAccess,
	isBulletinParticipant,
	type BulletinParticipant
} from './bulletin.kernel.ts';

type Part = 'none' | 'subscribed' | 'unsubscribed';
type Group = 'tickets' | 'improvements' | 'reports' | 'nothing';

/** Who hears of a ticket, by the owner's part (down) and the peer's. */
const HEARD: Readonly<Record<Part, Readonly<Record<Part, string>>>> = {
	none: { none: 'owner', subscribed: 'owner peer', unsubscribed: 'owner' },
	subscribed: { none: 'owner', subscribed: 'owner peer', unsubscribed: 'owner' },
	unsubscribed: { none: '', subscribed: 'peer', unsubscribed: '' }
};
/** What a path answers a member, and an administrator: `personal` is the caller's own tickets alone. */
const ROUTES: Readonly<Record<Group, readonly [member: string, administrator: string]>> = {
	tickets: ['personal', 'personal'],
	improvements: ['forbidden', 'all'],
	reports: ['not_found', 'not_found'],
	nothing: ['not_found', 'not_found']
};

let owner: Part = 'none';
let peer: Part = 'none';
let group: Group = 'tickets';
let admin = false;

export function takePart(asOwner: Part, asPeer: Part) {
	owner = asOwner;
	peer = asPeer;
}

export function asksFor(path: Group, asAdministrator: boolean) {
	group = path;
	admin = asAdministrator;
}

const participants = (): Readonly<Record<string, BulletinParticipant>> => ({
	...(owner === 'none' ? {} : { owner: { role: 'reporter', subscribed: owner === 'subscribed' } }),
	...(peer === 'none' ? {} : { peer: { role: 'mentioned', subscribed: peer === 'subscribed' } })
});

export function aTicketIsToldToItsSubscribersOnce() {
	const told = (exclude?: string) =>
		bulletinSubscribers('owner', participants(), exclude).toSorted().join(' ');
	const all = HEARD[owner][peer];
	const without = (id: string) =>
		all
			.split(' ')
			.filter((one) => one !== id)
			.join(' ');
	return (
		told() === all &&
		told('') === all &&
		told('stranger') === all &&
		told('owner') === without('owner') &&
		told('peer') === without('peer')
	);
}

export function onlyItsPeopleMayReadATicket() {
	const reads = (viewer: string) => isBulletinParticipant('owner', participants(), viewer);
	return reads('owner') && reads('peer') === (peer !== 'none') && !reads('stranger');
}

export function aPathLetsInWhoItIsFor() {
	const answer = (extra?: string) => {
		const access = decideBulletinRouteAccess(group === 'nothing' ? undefined : group, extra, admin);
		if (!access.ok) return access.reason;
		return access.personal ? 'personal' : 'all';
	};
	return (
		answer() === ROUTES[group][admin ? 1 : 0] &&
		answer('x') === 'not_found' &&
		answer('') === 'not_found'
	);
}

/** Every one of these alone keeps the tool away. */
export function onlyALiveInternalMemberIsOfferedFeedback() {
	const member = {
		actorKind: 'member',
		external: false,
		hasPreview: false,
		isKiosk: false,
		isRender: false,
		alreadyRegistered: false
	};
	return (
		owner.length > 0 &&
		admitFeedbackTool(member) &&
		[
			{ actorKind: 'system' },
			{ actorKind: 'visitor' },
			{ external: true },
			{ hasPreview: true },
			{ isKiosk: true },
			{ isRender: true },
			{ alreadyRegistered: true }
		].every((over) => !admitFeedbackTool({ ...member, ...over }))
	);
}
