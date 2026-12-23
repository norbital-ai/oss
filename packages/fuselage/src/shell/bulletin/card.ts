// What an administrator reads off a card: what was said on it, and what can be said and settled as it stands.
import type { Effect } from 'effect';
import type {
	Entry,
	ImprovementDetailResponse,
	ThreadEvent,
	ThreadSummary
} from '../../protocol/bulletin.ts';
import type { BulletinApi, PendingConfirm } from './api.ts';
import type { Told } from './cards.svelte.ts';
import { STATUS } from './labels.ts';

/** Does `work` to the open card, whose sheet then shows it as that leaves it; `null`: it shows nothing new. */
export type ActOnCard = (
	work: (id: string) => Effect.Effect<ImprovementDetailResponse | null, Told>
) => void;
/** What every part of the open card's sheet is given. */
export type CardPart = {
	readonly api: BulletinApi;
	readonly thread: ThreadSummary;
	/** Something was asked and is not done yet. */
	readonly busy: boolean;
	readonly act: ActOnCard;
	readonly t: (key: string) => string;
};
/** The writes the open card's agent waits to be allowed. */
export type PendingConfirms =
	| { readonly status: 'idle' }
	| { readonly status: 'ready'; readonly items: readonly PendingConfirm[] }
	| { readonly status: 'error'; readonly message: string };

type EventOf<Tag extends Entry['_tag']> = Omit<ThreadEvent, 'entry'> & {
	readonly entry: Extract<Entry, { readonly _tag: Tag }>;
};
/** An entry of the card's conversation: its agent's work, what administrators and whoever asked said, and its moves. */
export type Said = EventOf<Exclude<Entry['_tag'], 'Signal' | 'Comment'>>;
type Comment = EventOf<'Comment'>;

const isSaid = (event: ThreadEvent): event is Said =>
	event.entry._tag !== 'Signal' && event.entry._tag !== 'Comment';
const isComment = (event: ThreadEvent): event is Comment => event.entry._tag === 'Comment';

export const conversationOf = (timeline: readonly ThreadEvent[]): readonly Said[] =>
	timeline.filter(isSaid);
/** What administrators wrote to each other, the oldest first; never part of the conversation. */
export const commentsOf = (timeline: readonly ThreadEvent[]): readonly Comment[] =>
	timeline.filter(isComment).toSorted((a, b) => a.at.localeCompare(b.at));

/** Whom an administrator's words go to: the card's agent, or whoever asked. */
type Channel = 'steer' | 'reply';
/** The channels open on a card, the usual one first. */
export const channelsOf = ({ status, origin, reporters }: ThreadSummary): readonly Channel[] => {
	if (STATUS[status].lane === 'closed') return [];
	const channels: Channel[] = [];
	if (status !== 'open') channels.push('steer');
	if (origin === 'ticket' && reporters > 0) channels.push('reply');
	return channels;
};

/** What an administrator has open and half written on a card. */
export type Desk = {
	tab: 'thread' | 'comments';
	/** Picked over the usual one. */
	channel: Channel | null;
	steer: string;
	reply: string;
	comment: string;
};

/** The change a card's agent asks to merge, where that is what the card waits for. */
export const mergeIn = (thread: ThreadSummary, said: readonly Said[]): string | null => {
	const last = said.findLast(({ entry }) => entry._tag === 'Report')?.entry;
	return thread.status === 'blocked' && last?._tag === 'Report' && last.outcome === 'merge'
		? thread.change_id
		: null;
};
/** The report whose questions a card waits on; an administrator's word to the agent since then answers them. */
export const questionIn = (thread: ThreadSummary, said: readonly Said[]): string | null => {
	if (thread.status !== 'blocked') return null;
	const last = said.findLast(
		({ entry }) =>
			entry._tag === 'Steer' ||
			(entry._tag === 'Report' && entry.outcome === 'question' && !!entry.questions?.length)
	);
	return last?.entry._tag === 'Report' ? last.id : null;
};
