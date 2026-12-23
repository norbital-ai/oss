// What a card's status, kind and outcome are called and how they are coloured, for the administrators and for the
// member who sent it. Every label is a key the shell translates.
import type { BadgeVariant } from '@norbital-ai/ui';
import type { MemberTicketStatus, Outcome, SignalKind, Status } from '../../protocol/bulletin.ts';

export type Mark = { readonly label: string; readonly variant: BadgeVariant };
/** The board's columns. */
export type Lane = 'open' | 'working' | 'yours' | 'closed';

export const STATUS: { readonly [status in Status]: Mark & { readonly lane: Lane } } = {
	open: { label: 'Open', variant: 'outline', lane: 'open' },
	working: { label: 'Agent working', variant: 'info', lane: 'working' },
	blocked: { label: 'Needs you', variant: 'warning', lane: 'yours' },
	merged: { label: 'Merged', variant: 'brand', lane: 'closed' },
	done: { label: 'Done', variant: 'success', lane: 'closed' },
	platform: { label: 'Platform fault', variant: 'outline', lane: 'closed' },
	dismissed: { label: 'Dismissed', variant: 'outline', lane: 'closed' }
};
/** A ticket's status as its sender reads it; `closed`: nothing more can be said on it. */
export const TICKET_STATUS: {
	readonly [status in MemberTicketStatus]: Mark & { readonly closed: boolean };
} = {
	received: { label: 'Received', variant: 'outline', closed: false },
	working: { label: 'In progress', variant: 'info', closed: false },
	answered: { label: 'Answered', variant: 'warning', closed: false },
	done: { label: 'Done', variant: 'success', closed: true },
	closed: { label: 'Closed', variant: 'outline', closed: true },
	platform: { label: 'Passed to the platform', variant: 'outline', closed: true }
};
export const KIND: { readonly [kind in SignalKind]: Mark } = {
	feedback: { label: 'Feedback', variant: 'outline' },
	request: { label: 'Request', variant: 'outline' },
	failure: { label: 'Failure', variant: 'outline' },
	upgrade: { label: 'Fuselage update', variant: 'outline' }
};
export const OUTCOME: { readonly [outcome in Outcome]: Mark } = {
	merge: { label: 'Merge requested', variant: 'success' },
	done: { label: 'Done', variant: 'success' },
	question: { label: 'Question', variant: 'warning' },
	platform: { label: 'Platform fault', variant: 'outline' },
	no_fault: { label: 'No fault found', variant: 'outline' }
};

/** How long ago `since` was (`just now`, `5m`, `3h`, `2d`); an unreadable instant answers `''`. */
export const age = (since: string, t: (key: string) => string): string => {
	const minutes = Math.floor(Math.max(0, Date.now() - Date.parse(since)) / 60_000);
	if (Number.isNaN(minutes)) return '';
	if (minutes < 1) return t('just now');
	if (minutes < 60) return t('{n}m').replace('{n}', String(minutes));
	if (minutes < 1440) return t('{n}h').replace('{n}', String(Math.floor(minutes / 60)));
	return t('{n}d').replace('{n}', String(Math.floor(minutes / 1440)));
};
