// Settling a transcript before a model reads it: a row a dead or stopped step left open, a card nobody answered and a
// call without a result each get the answer the model needs to go on, and no saved call ever runs twice.
import { Deferred, Effect } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { EngineError } from '../errors.ts';
import type { Chain } from '../write/sql.ts';
import { projection } from './context.ts';
import type { InsertMessageRow } from './messages.ts';
import { FIXED } from './replies.ts';
import type { ConversationRow, MessageRow } from './schema.ts';
import { nextPass, unanswered } from './settlement.kernel.ts';
import { declinePendingCommit, unfinishedCommit, unreportedCommit } from './settlement.sql.ts';

type SettlementDeps = {
	readonly messageStatement: (
		chain: Chain,
		source: string
	) => Effect.Effect<readonly MessageRow[], EngineError>;
	readonly transcript: (id: string) => Effect.Effect<readonly MessageRow[], EngineError>;
	readonly insert: (row: InsertMessageRow) => Effect.Effect<MessageRow, EngineError>;
};

export const makeSettlement = ({ messageStatement, transcript, insert }: SettlementDeps) => {
	/** Closes the rows a step left open, of one turn (`of`) or of any. */
	const unfinished = (conversation: string, of?: string) => {
		const { chain, source } = unfinishedCommit(conversation, of);
		return messageStatement(chain, source).pipe(Effect.tapCause(Effect.logWarning));
	};

	/** Approved cards being run here, by conversation: a step waits for their receipts. */
	const confirmations = new Map<string, Set<Deferred.Deferred<void>>>();
	const withConfirmation = <A, E, R>(conversation: string, work: Effect.Effect<A, E, R>) =>
		Effect.acquireUseRelease(
			Effect.sync(() => {
				const done = Deferred.makeUnsafe<void>();
				const active = confirmations.get(conversation) ?? new Set<Deferred.Deferred<void>>();
				confirmations.set(conversation, active.add(done));
				return done;
			}),
			() => work,
			(done) =>
				Effect.sync(() => {
					const active = confirmations.get(conversation);
					active?.delete(done);
					if (active?.size === 0) confirmations.delete(conversation);
					Deferred.doneUnsafe(done, Effect.void);
				})
		);

	const declinePending = (id: string, turn?: string) => {
		const { chain, source } = declinePendingCommit(id, turn);
		return messageStatement(chain, source);
	};

	/** Approved cards end with their receipts, or, once nothing here runs them, with a warning to check. */
	const settleApproved = Effect.fn('Agents.settleApproved')(function* (
		id: string,
		pass: 'wait' | 'warn'
	) {
		if (pass === 'wait')
			return yield* Effect.forEach([...(confirmations.get(id) ?? [])], Deferred.await, {
				concurrency: 'unbounded',
				discard: true
			});
		const { chain, source } = unreportedCommit(id);
		yield* messageStatement(chain, source);
	});

	/** The rows a step's request is built from, each settled first. */
	const modelRows = Effect.fn('Agents.modelRows')(function* (
		id: string,
		conv: Pick<ConversationRow, 'plan'>
	) {
		for (let closed = false; ;) {
			const rows = yield* transcript(id),
				pass = nextPass(rows, { closed, running: confirmations.has(id) });
			switch (pass) {
				case 'close':
					closed = true;
					yield* unfinished(id);
					continue;
				case 'stuck':
					return yield* FuselageError.make(
						'corrupt',
						'admission',
						'The previous step could not be settled.'
					);
				case 'corrupt':
					return yield* FuselageError.make(
						'corrupt',
						'admission',
						'An unsettled confirmation has no saved call.'
					);
				case 'decline':
					yield* declinePending(id);
					continue;
				case 'wait':
				case 'warn':
					yield* settleApproved(id, pass);
					continue;
				case 'answer': {
					const open = unanswered(rows, projection(rows, conv));
					if (open.length === 0) return rows;
					for (const { turn, ...call } of open)
						yield* insert({
							conversation: id,
							role: 'tool',
							content: { ...call, result: { error: FIXED.unreported } },
							turn
						});
				}
			}
		}
	});

	return { unfinished, withConfirmation, declinePending, modelRows };
};
