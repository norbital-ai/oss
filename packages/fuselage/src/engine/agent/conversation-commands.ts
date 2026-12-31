// What a person or the host asks of a whole conversation: wake it with a notice, resume it, pick its model, run or drop
// its plan, archive it or delete it.
import { Effect, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { Authority } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { Ai } from '../ports.ts';
import type { AgentsShape } from '../services.ts';
import { servesModel } from './ai.ts';
import type { Commit } from './commit.ts';
import { bound, restOf } from './context.ts';
import {
	archiveSql,
	discardPlanSql,
	familySql,
	modelSql,
	noticeCommit,
	removeChain,
	removeMessagesSql,
	startPlanSql
} from './conversation-commands.sql.ts';
import { j } from './json.ts';
import type { AgentStore } from './messages.ts';
import type { Queue } from './queue.ts';
import type { RunningTurns } from './running-turns.ts';
import { AgentRefusal, type As, type Plan } from './schema.ts';

type ConversationCommandsDeps = {
	readonly db: TenantDbShape;
	readonly commit: Commit;
	readonly ai: Ai['Service'] | undefined;
	readonly store: AgentStore;
	readonly queue: Pick<Queue, 'post'>;
	readonly turns: Pick<RunningTurns, 'drain' | 'interrupt'>;
	/** Runs the conversation's turn and never waits for it. */
	readonly begin: (conversation: string) => Effect.Effect<void>;
};

export const makeConversationCommands = (deps: ConversationCommandsDeps) => {
	const { db, commit, ai, store, queue, turns, begin } = deps;

	const notify = Effect.fn('Agents.notify')(function* (o: Parameters<AgentsShape['notify']>[0]) {
		yield* store.conversation(o.conversation);
		// a host's notice (a finished job's whole result among them) enters the transcript bounded, the whole kept
		const text = bound(o.text, restOf(o.id));
		const { chain, source } = noticeCommit(o, text);
		const [row] = yield* store.messageStatement(chain, source);
		if (row === undefined) return false;
		yield* begin(o.conversation);
		return true;
	});

	/** What the turn that resumes a stopped conversation is told: the request it stopped on, and what it never read. */
	const recall = Effect.fn('Agents.recall')(function* (id: string) {
		const rows = yield* store.transcript(id);
		const as = rows.findLast((row) => row.as !== null)?.as;
		if (as == null) return;
		const reply =
			rows.findLast((row) => row.role === 'assistant' && row.meta?.tag === 'reply')?.seq ?? 0;
		const objective = rows.findLast((row) => row.role === 'user' && row.state === 'consumed')?.text;
		const unread = rows.filter(
			(row) => row.role === 'user' && row.state === 'cancelled' && row.seq > reply
		);
		const lines = [
			'The person resumed this conversation after stopping it; continue the stopped work if it is still wanted.',
			...(objective == null ? [] : [`Stopped request: ${objective}`]),
			...unread.map((row) => `Not yet handled: ${row.text ?? ''}`)
		];
		yield* store.queuedNote(id, as, lines.join('\n'));
	});

	const resume = Effect.fn('Agents.resume')(function* (id: string) {
		yield* store.conversation(id);
		if (yield* store.resume(id)) yield* recall(id);
		return yield* turns.drain(id);
	});

	const set_model = Effect.fn('Agents.set_model')(function* (id: string, model: string) {
		const served =
			ai === undefined ||
			(yield* servesModel(ai, model).pipe(
				Effect.mapError((error) => FuselageError.make(error.kind, 'facility', error.message, error))
			));
		if (!served) return yield* new AgentRefusal({ message: `the host runs no model '${model}'` });
		yield* store.convChanged(modelSql(id, model));
	});

	/** The plan starts at the transcript as it stands: its verifier reads what came after. */
	const execute_plan = Effect.fn('Agents.execute_plan')(function* (id: string, as: As) {
		const { plan } = yield* store.conversation(id);
		if (plan === null) return yield* new AgentRefusal({ message: 'there is no plan to execute' });
		yield* store.convChanged(
			startPlanSql(id, j({ ...plan, status: 'active', verdicts: 0 } satisfies Plan))
		);
		yield* queue.post({ conversation: id, as, text: 'Execute the plan.', mode: 'agent' });
		return yield* turns.drain(id);
	});

	const discard_plan = (id: string) => store.convChanged(discardPlanSql(id)).pipe(Effect.asVoid);

	const owned = Effect.fn('Agents.ownedInApp')(function* (
		id: string,
		by: Authority,
		act: 'archives' | 'deletes'
	) {
		const { integration, owner } = yield* store.conversation(id);
		if (integration !== null || by.actor.kind !== 'member' || owner !== by.actor.id)
			return yield* new AgentRefusal({ message: `Only its owner ${act} an in-app conversation.` });
	});

	const archive = Effect.fn('Agents.archive')(function* (
		id: string,
		archived: boolean,
		by: Authority
	) {
		yield* owned(id, by, 'archives');
		yield* store.convChanged(archiveSql(id, archived));
	});

	/**
	 * Deletes an in-app conversation for good, by its owner: its turn stops, its messages, its sub-agents' and their
	 * queued turns go, and the removal reaches live transcripts and lists. The files it holds stay with their records.
	 */
	const remove = Effect.fn('Agents.remove')(function* (id: string, by: Authority) {
		yield* owned(id, by, 'deletes');
		const family = yield* db.rows(Schema.Struct({ id: Schema.String }), familySql(id));
		for (const member of family) yield* turns.interrupt(member.id);
		yield* store.changed(removeMessagesSql(id));
		yield* commit(removeChain(id));
	});

	return { notify, resume, set_model, execute_plan, discard_plan, archive, remove };
};
