// The statement of a turn's step (`turn-step.ts`), built whole from its inputs and described against the schema by
// `turn-step.verify.sql.ts`.
import { claim as claimMessage } from '../conversations/store.ts';
import { Chain } from '../write/sql.ts';
import type { MessageCommit } from './commit.sql.ts';

/**
 * Takes the input that waits for `turn`: `delivered_turn` marks each row new input at most once. One sender's inputs,
 * oldest first; a later sender's steer is claimed at the next step under its own authority.
 */
export const claimCommit = (conversation: string, turn: string): MessageCommit => {
	const chain = new Chain();
	return { chain, source: claimMessage(chain, conversation, turn) };
};
