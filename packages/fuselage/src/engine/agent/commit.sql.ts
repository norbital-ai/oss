// What every statement of the agent's answers with (`commit.ts`), described over its pieces by `commit.verify.sql.ts`.
import type { Commit } from '../db/captured.ts';
import { next_due } from '../runs/queue.ts';
import type { Chain } from '../write/sql.ts';

/** A statement of the agent's as its builder leaves it: the pieces, and the message piece whose rows it answers. */
export type MessageCommit = { readonly chain: Chain; readonly source: string };

/** The rows of the message piece `source`, and when a run the chain queued is due. */
export const agentCommit = (chain: Chain, source?: string): Commit => {
	const messages =
		source === undefined
			? "'[]'::jsonb"
			: `(SELECT coalesce(jsonb_agg(r), '[]'::jsonb) FROM ${source})`;
	return { chain, select: `${messages} AS messages, ${next_due(chain)}::text AS due` };
};
