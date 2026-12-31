// The statements that settle a transcript (`settlement.ts`), described by `settlement.verify.sql.ts`.
import { decline, move } from '../conversations/store.ts';
import { Chain } from '../write/sql.ts';
import type { MessageCommit } from './commit.sql.ts';
import { FIXED } from './replies.ts';

/** Closes the rows a step left open, of one turn (`of`) or of any. */
export const unfinishedCommit = (conversation: string, of?: string): MessageCommit => {
	const chain = new Chain();
	const source = move(
		chain,
		'cut',
		`m.conversation = ${chain.p(conversation)} ${of === undefined ? '' : `AND m.turn = ${chain.p(of)}`}`,
		`meta = CASE WHEN m.role = 'assistant' THEN coalesce(m.meta, '{"tag":"cut"}'::jsonb) ELSE m.meta END,
			content = CASE WHEN m.role = 'tool' THEN m.content || jsonb_build_object('result', jsonb_strip_nulls(jsonb_build_object(
				'error', 'The turn ended before this call finished.',
				'files', (SELECT jsonb_agg(f - 'message') FROM sys_conversation c, jsonb_array_elements(c.outputs) f
					WHERE c.id = m.conversation AND f->>'message' = m.id)
			))) ELSE m.content END`
	);
	return { chain, source };
};

/** Declines the cards a conversation still holds, or those of one `turn` that stopped. */
export const declinePendingCommit = (id: string, turn?: string): MessageCommit => {
	const chain = new Chain();
	const reason =
		turn === undefined ? 'A new turn started before approval.' : 'Stopped before approval.';
	return { chain, source: decline(chain, id, reason, turn) };
};

/** Approved cards nothing runs any more end with a warning to check. */
export const unreportedCommit = (id: string): MessageCommit => {
	const chain = new Chain();
	const source = move(
		chain,
		'unreported',
		`m.conversation = ${chain.p(id)} AND m.role = 'tool' AND m.meta->>'tag' = 'confirm'`,
		`content = m.content || jsonb_build_object('result', ${chain.p({ error: FIXED.unreported })}::jsonb)`
	);
	return { chain, source };
};
