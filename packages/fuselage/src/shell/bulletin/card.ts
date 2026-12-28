// What an administrator reads off a card: the Norbius thread (agent work, steers, lifecycle) vs the unified Comments
// discussion (human comments, legacy replies, and bidirectional ticket links).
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
/** An entry of the Norbius conversation: agent reports, administrator steers, and lifecycle moves. */
export type Said = EventOf<'Steer' | 'Report' | 'Lifecycle'>;
/** An entry of the unified Comments discussion: comments, legacy replies, and ticket links. */
export type CommentItem = EventOf<'Comment' | 'Note' | 'MemberReply' | 'Linked'>;

const isSaid = (event: ThreadEvent): event is Said =>
	event.entry._tag === 'Steer' || event.entry._tag === 'Report' || event.entry._tag === 'Lifecycle';
const isComment = (event: ThreadEvent): event is CommentItem =>
	event.entry._tag === 'Comment' ||
	event.entry._tag === 'Note' ||
	event.entry._tag === 'MemberReply' ||
	event.entry._tag === 'Linked';

export const conversationOf = (timeline: readonly ThreadEvent[]): readonly Said[] =>
	timeline.filter(isSaid);
/** Unified human comments and ticket cross-references, oldest first. */
export const commentsOf = (timeline: readonly ThreadEvent[]): readonly CommentItem[] =>
	timeline.filter(isComment).toSorted((a, b) => a.at.localeCompare(b.at));

/** Whether Norbius can currently be steered on this card (only while working or waiting on input/merge). */
export const canSteer = ({ status }: ThreadSummary): boolean =>
	STATUS[status].lane !== 'closed' && status !== 'open';

/** What an administrator has open and half written on a card. */
export type Desk = {
	tab: 'thread' | 'comments';
	steer: string;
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
