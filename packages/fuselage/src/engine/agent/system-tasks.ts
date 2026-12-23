// Starting a system agent's task: a conversation no person attends. A run starts one at most, and tasks that share a key
// and policies share one worker, which a later task steers while it still works.
import { sha256_hex } from '@norbital-ai/store';
import { Effect, Option, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { stableId } from '../conversations/store.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { SystemTask } from '../services.ts';
import type { AgentStore } from './messages.ts';
import type { Queue } from './queue.ts';
import { TASK, type As } from './schema.ts';
import { agentSettings, overTaskLimit } from './settings.ts';
import { keyedSerial } from './throttle.ts';

const IdRow = Schema.Struct({ id: Schema.String });

type SystemTasksDeps = {
	readonly db: TenantDbShape;
	readonly store: Pick<AgentStore, 'start'>;
	readonly queue: Pick<Queue, 'post'>;
	/** Runs the conversation's turn and never waits for it. */
	readonly begin: (conversation: string) => Effect.Effect<void>;
};

export const makeSystemTasks = Effect.fn('Agents.systemTasks')(function* (deps: SystemTasksDeps) {
	const { db, store, queue, begin } = deps;
	const { serial } = yield* keyedSerial();

	/** The conversation this run started or steered already: a retried call site posts nothing again. */
	const startedBy = (run: string, id: string, thread: string | null) =>
		db.one(
			IdRow,
			thread === null
				? sql('SELECT id FROM sys_conversation WHERE id = $1', id)
				: sql(
						`SELECT m.conversation AS id FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation
						WHERE c.kind = $1 AND m."as"->>'run' = $2 LIMIT 1`,
						TASK,
						run
					)
		);

	const worker = (thread: string) =>
		db.one(
			IdRow,
			sql(
				`SELECT c.id FROM sys_conversation c WHERE c.kind = $1 AND c.integration IS NULL AND c.thread = $2
				AND (c.status = 'running' OR EXISTS (SELECT 1 FROM sys_message m
					WHERE m.conversation = c.id AND m.state IN ('queued', 'pending', 'streaming', 'running')))
				ORDER BY c.updated_at DESC LIMIT 1`,
				TASK,
				thread
			)
		);

	const execute = Effect.fn('Agents.startTask')(function* (
		o: SystemTask,
		as: As,
		thread: string | null
	) {
		const id = stableId(TASK, o.run);
		const started = yield* startedBy(o.run, id, thread);
		if (Option.isSome(started)) return started.value.id;
		const settings = yield* agentSettings(db);
		// a task an automation starts obeys the workspace's switch; the host gates its own
		if (o.host !== true && !settings.system.automations)
			return yield* FuselageError.make(
				'forbidden',
				'admission',
				'An administrator has turned off agents that automations start.'
			);
		if ((yield* overTaskLimit(db, settings, null, 0, o.limits)) !== null)
			return yield* FuselageError.make(
				'forbidden',
				'admission',
				"The workspace's monthly spending limit for system agents is reached."
			);
		const active = thread === null ? Option.none() : yield* worker(thread);
		const conversation = Option.isSome(active)
			? active.value.id
			: yield* store.start({ id, kind: TASK, thread, title: o.description.slice(0, 80) });
		yield* queue.post({ conversation, as, text: o.prompt, author: 'system', files: o.files });
		yield* begin(conversation);
		return conversation;
	});

	return Effect.fn('Agents.task')(function* (o: SystemTask) {
		const policies = [...(o.policies ?? [])];
		const as: As = {
			policies,
			run: o.run,
			...(o.host === true && o.admin === true ? { admin: true } : {}),
			...(o.visitor === true ? { visitor: true } : {})
		};
		if (o.key === undefined) return yield* execute(o, as, null);
		const shared = sha256_hex(JSON.stringify(policies.toSorted())).slice(0, 12);
		const thread = `task:${o.key}:${shared}`;
		return yield* serial(thread)(execute(o, as, thread));
	});
});
