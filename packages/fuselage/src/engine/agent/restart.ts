// Restarting a chat from one of its messages: the settled rows before it, copied into a conversation of its own.
import { Effect } from 'effect';
import { uuidv7 } from '@norbital-ai/host-api';
import type { Authority } from '../contracts.ts';
import { type Commit, inserted } from './commit.ts';
import { restartCommit } from './restart.sql.ts';
import { AgentRefusal } from './schema.ts';

/** Snapshot the settled prefix into an independent chat. Nothing in the original is changed or replayed. */
export const restart = Effect.fn('MessageQueue.restart')(function* (
	commit: Commit,
	message_id: string,
	by: Authority
) {
	if (by.actor.kind !== 'member' || by.agent !== undefined)
		return yield* new AgentRefusal({ message: 'Only the owner can restart a workspace chat.' });
	const id = uuidv7();
	const { chain, source } = restartCommit(id, message_id, by.actor.id);
	return { conversation: id, message: yield* inserted(commit, chain, source) };
});
