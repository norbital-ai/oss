// Settling a transcript before a model reads it: a row a dead or stopped step left open, a card nobody answered and a
// call without a result each get the answer the model needs to go on, and no saved call ever runs twice.
import { Deferred, Effect } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { decline, move } from '../conversations/store.ts';
import type { EngineError } from '../errors.ts';
import { Chain } from '../write/sql.ts';
import { projection } from './context.ts';
import type { InsertMessageRow } from './messages.ts';
import { FIXED } from './replies.ts';
import type { ConversationRow, MessageRow } from './schema.ts';

type SettlementDeps = {
	readonly messageStatement: (
		chain: Chain,
		source: string
	) => Effect.Effect<readonly MessageRow[], EngineError>;
	readonly transcript: (id: string) => Effect.Effect<readonly MessageRow[], EngineError>;
	readonly insert: (row: InsertMessageRow) => Effect.Effect<MessageRow, EngineError>;
};

/** What still keeps a transcript from a model, the first of them to settle. */
const unsettled = (rows: readonly MessageRow[]) => {
	const cards = rows.filter(
		(row) => row.role === 'tool' && (row.state === 'confirm' || row.state === 'approved')
	);
	if (rows.some((row) => row.state === (row.role === 'tool' ? 'running' : 'streaming')))
		return 'step';
	if (cards.some((row) => row.meta?.tag !== 'confirm')) return 'corrupt';
	if (cards.some((row) => row.state === 'confirm')) return 'unanswered';
	return cards.length > 0 ? 'approved' : 'none';
};

export const makeSettlement = ({ messageStatement, transcript, insert }: SettlementDeps) => {
	/** Closes the rows a step left open, of one turn (`of`) or of any. */
	const unfinished = (conversation: string, of?: string) => {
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
		const chain = new Chain();
		const reason =
			turn === undefined ? 'A new turn started before approval.' : 'Stopped before approval.';
		return messageStatement(chain, decline(chain, id, reason, turn));
	};

	/** Approved cards end with their receipts, or, once nothing here runs them, with a warning to check. */
	const settleApproved = Effect.fn('Agents.settleApproved')(function* (id: string) {
		const active = confirmations.get(id);
		if (active !== undefined)
			return yield* Effect.forEach([...active], Deferred.await, {
				concurrency: 'unbounded',
				discard: true
			});
		const chain = new Chain();
		yield* messageStatement(
			chain,
			move(
				chain,
				'unreported',
				`m.conversation = ${chain.p(id)} AND m.role = 'tool' AND m.meta->>'tag' = 'confirm'`,
				`content = m.content || jsonb_build_object('result', ${chain.p({ error: FIXED.unreported })}::jsonb)`
			)
		);
	});

	/** The rows a step's request is built from, each settled first. */
	const modelRows = Effect.fn('Agents.modelRows')(function* (
		id: string,
		conv: Pick<ConversationRow, 'plan'>
	) {
		for (let closed = false; ;) {
			const rows = yield* transcript(id);
			switch (unsettled(rows)) {
				case 'step':
					if (closed)
						return yield* FuselageError.make(
							'corrupt',
							'admission',
							'The previous step could not be settled.'
						);
					closed = true;
					yield* unfinished(id);
					continue;
				case 'corrupt':
					return yield* FuselageError.make(
						'corrupt',
						'admission',
						'An unsettled confirmation has no saved call.'
					);
				case 'unanswered':
					yield* declinePending(id);
					continue;
				case 'approved':
					yield* settleApproved(id);
					continue;
			}
			const answered = new Set(
				rows.flatMap((row) =>
					row.role === 'tool' ? [`${row.content.assistant}\u0000${row.content.id}`] : []
				)
			);
			let complete = true;
			for (const row of projection(rows, conv)) {
				if (row.role !== 'assistant' || row.content === null || typeof row.content !== 'object')
					continue;
				for (const call of row.content.toolCalls ?? []) {
					if (answered.has(`${row.id}\u0000${call.id}`)) continue;
					complete = false;
					yield* insert({
						conversation: id,
						role: 'tool',
						content: {
							id: call.id,
							name: call.name,
							assistant: row.id,
							result: { error: FIXED.unreported }
						},
						turn: row.turn
					});
				}
			}
			if (complete) return rows;
		}
	});

	return { unfinished, withConfirmation, declinePending, modelRows };
};
