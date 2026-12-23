// One statement of the agent's: the rows it changed reach live views with its commit, and a run it queued wakes the host.
import { Effect, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { next_due } from '../runs/queue.ts';
import type { LiveShape } from '../services.ts';
import type { Chain } from '../write/sql.ts';
import { Message } from './schema.ts';

export type CommitDeps = {
	readonly db: TenantDbShape;
	readonly publish: LiveShape['publish'];
	/** Wakes the host for a run queued at `at`. */
	readonly announce: (at: string) => Effect.Effect<void>;
};

const Committed = Schema.Struct({
	...CapturedResult.fields,
	messages: Schema.Array(Message),
	due: Schema.NullOr(Schema.String)
}).annotate({ identifier: 'sys_message' });

/** Commits a chain; answers the rows of its message piece `source` and the image of every row it changed. */
export const makeCommit = ({ db, publish, announce }: CommitDeps) =>
	Effect.fn('Agents.commit')(function* (chain: Chain, source?: string) {
		const messages =
			source === undefined
				? "'[]'::jsonb"
				: `(SELECT coalesce(jsonb_agg(r), '[]'::jsonb) FROM ${source})`;
		const result = yield* nativeCommit(
			db.write,
			publish,
			chain,
			Committed,
			`${messages} AS messages, ${next_due(chain)}::text AS due`
		);
		if (result.due !== null) yield* announce(result.due);
		return result;
	});
export type Commit = ReturnType<typeof makeCommit>;

/** Commits a chain whose message piece `source` inserts one message, and answers it. */
export const inserted = Effect.fnUntraced(function* (commit: Commit, chain: Chain, source: string) {
	const [message] = (yield* commit(chain, source)).messages;
	if (message === undefined)
		return yield* FuselageError.make('corrupt', 'commit', 'the message insert returned no row');
	return message;
});
