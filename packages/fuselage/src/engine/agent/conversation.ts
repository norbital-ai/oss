// The `sys_conversation` row: who it belongs to, what it runs, and its status, which is one machine.
//
//   idle     -> running   `claim`: one turn takes it, with the run that goes on from it if this process dies
//   running  -> running   `claim` of a turn that stopped mid-work (a takeover); `release` lets go of it for the next one
//   running  -> idle      `idle`, by the turn that holds it; `runsEnded` (lifecycle.ts) when no run will finish it
//   any      -> stopped   `stop`, which leaves nothing waiting
//   stopped  -> idle      new input (`opened`, a scheduled message's `reopened`) or `resume`
import { Effect, Option, Schema } from 'effect';
import { type Sql, uuidv7 } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { cancel as cancelMessage, decline } from '../conversations/store.ts';
import { capturePiece } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { runPiece } from '../runs/rows.ts';
import type { AgentsShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import type { Commit } from './commit.ts';
import { DEFAULT_MODEL } from './models.ts';
import { AgentRefusal, Conversation } from './schema.ts';
import { enqueueTurn, TURN_RUN } from './turns.ts';

export const CONVERSATION_COLUMNS =
	'id, title, owner, envoy, integration, thread, kind, parent, status, lease_turn, model, plan, run';

/** Whose a claimed conversation is (`originOfConversation`). */
const Claimed = Schema.Struct({
	id: Schema.String,
	owner: Schema.NullOr(Schema.String),
	envoy: Schema.NullOr(Schema.String),
	integration: Schema.NullOr(Schema.String),
	kind: Schema.NullOr(Schema.String)
});

/** The conversation's queued `agent.turn` run (`enqueueTurn`). */
const queuedTurn = (chain: Chain, id: string) =>
	`automation = '${TURN_RUN}' AND state = 'queued' AND input->>'conversation' = ${chain.p(id)}`;

/** A sub-agent as its delegating conversation lists it. */
const ChildRow = Schema.Struct({
	task_id: Schema.String,
	title: Schema.NullOr(Schema.String),
	status: Schema.Union([Conversation.fields.status, Schema.Literal('waits for the person')])
});

/** The input an `agent.turn` run carries. */
export const TurnInput = Schema.Struct({ conversation: Schema.String });

/** Queues the run that answers what `piece` wrote, whatever becomes of the process that takes it (`visitor`: `enqueueTurn`). */
export const answered = (
	chain: Chain,
	conversation: string,
	now: string,
	piece: string,
	visitor?: boolean
): string => enqueueTurn(chain, conversation, now, `EXISTS (SELECT 1 FROM ${piece})`, visitor);

/** Changes the conversation row as one captured piece of `chain`, named for what it does. */
const update = (chain: Chain, name: string, set: string, where: string): string =>
	capturePiece(
		chain,
		name,
		'sys_conversation',
		`UPDATE sys_conversation SET ${set} WHERE ${where}`
	);

/** A stopped conversation runs again once `when` holds. */
export const reopened = (chain: Chain, conversation: string, when: string): string =>
	update(
		chain,
		'reopened',
		`status = 'idle'`,
		`id = ${chain.p(conversation)} AND status = 'stopped' AND ${when}`
	);

/**
 * What a person's message does to its conversation: a stopped one runs again (the stopped turn's cancelled inputs stay
 * cancelled), an archived one is back on the list, and an untitled one is named by it. Its own statement: posting a file
 * writes the same row, and one statement cannot write a row twice.
 */
export const opened = (conversation: string, text: string): Chain => {
	const chain = new Chain();
	update(
		chain,
		'opened',
		`status = CASE WHEN status = 'stopped' THEN 'idle' ELSE status END,
		title = coalesce(title, left(${chain.p(text)}, 80)), archived_at = NULL`,
		`id = ${chain.p(conversation)} AND (status = 'stopped' OR title IS NULL OR archived_at IS NOT NULL)`
	);
	return chain;
};

export type ConversationDeps = {
	readonly db: TenantDbShape;
	readonly commit: Commit;
	readonly announce: (at: string) => Effect.Effect<void>;
	readonly now: Effect.Effect<string>;
};

export const makeConversations = ({ db, commit, announce, now }: ConversationDeps) => {
	const convChanged = Effect.fn('Agents.conversationChanged')(function* (statement: Sql) {
		const chain = new Chain();
		capturePiece(chain, 'conversation', 'sys_conversation', chain.embed(statement));
		return (yield* commit(chain)).captured.flatMap((row) => row.new ?? []);
	});

	const setConv = (id: string, set: string, ...params: Json[]) =>
		convChanged(
			sql(
				`UPDATE sys_conversation AS c SET ${set}, revision = revision + 1, updated_at = now() WHERE id = $1`,
				id,
				...params
			)
		);

	const conversation = Effect.fn('Agents.conversation')(function* (id: string) {
		const row = yield* db.one(
			Conversation,
			sql(`SELECT ${CONVERSATION_COLUMNS} FROM sys_conversation WHERE id = $1`, id)
		);
		if (Option.isNone(row)) return yield* new AgentRefusal({ message: `no conversation '${id}'` });
		return row.value;
	});

	const maybeConversation = (id: string) =>
		conversation(id).pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.catchTag('AgentRefusal', () => Effect.succeed(null))
		);

	const start = Effect.fn('Agents.start')(function* (o: Parameters<AgentsShape['start']>[0]) {
		const id = o.id ?? uuidv7();
		yield* convChanged(
			sql(
				`INSERT INTO sys_conversation (id, title, owner, envoy, integration, thread, parent, model, kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
				id,
				o.title ?? null,
				o.owner ?? null,
				o.envoy ?? null,
				o.integration ?? null,
				o.thread ?? null,
				o.parent ?? null,
				o.model ?? DEFAULT_MODEL,
				o.kind ?? null
			)
		);
		return id;
	});

	/** A conversation's sub-agents, newest first. One with input to take is about to run; one whose card is up waits for its answer. */
	const children = (parent: string) =>
		db.rows(
			ChildRow,
			sql(
				`SELECT c.id AS task_id, c.title, CASE WHEN c.status <> 'idle' THEN c.status
					WHEN EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND m.state = 'queued') THEN 'running'
					WHEN EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND m.state = 'confirm') THEN 'waits for the person'
					ELSE 'idle' END AS status
				FROM sys_conversation c WHERE c.parent = $1 ORDER BY c.created_at DESC`,
				parent
			)
		);
	const runningChildren = (parent: string) =>
		Effect.map(children(parent), (all) => all.filter(({ status }) => status === 'running').length);

	const ownChild = Effect.fn('Agents.ownChild')(function* (parent: string, child: string) {
		return (yield* maybeConversation(child))?.parent === parent;
	});

	const held = (chain: Chain, id: string, turn: string) =>
		`id = ${chain.p(id)} AND lease_turn = ${chain.p(turn)} AND status = 'running'`;

	/**
	 * The conversation a turn claimed, as its claim left it; null when it is stopped. One still `running` is a turn that
	 * stopped with its process or broke before it could settle (`takeover`): this process runs one turn a conversation
	 * (`makeRunningTurns`), and the generation before it has closed.
	 */
	const claim = Effect.fn('Agents.claim')(function* (id: string, turn: string) {
		const at = yield* now,
			chain = new Chain();
		const claimed = update(
			chain,
			'claimed',
			`status = 'running', lease_turn = ${chain.p(turn)}, updated_at = ${chain.p(at)}::timestamptz`,
			`id = ${chain.p(id)} AND status <> 'stopped'`
		);
		answered(chain, id, at, claimed);
		const { captured } = yield* commit(chain);
		const row = captured.find(({ model }) => model === 'sys_conversation');
		if (row?.new == null) return null;
		return {
			takeover: row.old?.['status'] === 'running',
			conversation: yield* Schema.decodeUnknownEffect(Claimed)(row.new).pipe(
				Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message, error))
			)
		};
	});

	const active = (id: string, turn: string) =>
		db.value(
			Schema.Boolean,
			sql(
				`SELECT EXISTS (SELECT 1 FROM sys_conversation WHERE id = $1 AND lease_turn = $2 AND status = 'running')`,
				id,
				turn
			)
		);

	/** An interrupted turn lets go of its conversation, which stays `running` and goes on at once in the next generation. */
	const release = (id: string, turn: string) =>
		Effect.gen(function* () {
			const at = yield* now,
				chain = new Chain();
			const released = update(chain, 'released', 'lease_turn = NULL', held(chain, id, turn));
			runPiece(
				chain,
				'moved',
				`UPDATE sys_run SET due_at = ${chain.p(at)}::timestamptz WHERE ${queuedTurn(chain, id)} AND EXISTS (SELECT 1 FROM ${released})`
			);
			const { captured } = yield* commit(chain);
			if (captured.some(({ model }) => model === 'sys_run')) yield* announce(at);
		}).pipe(Effect.timeout(2000), Effect.ignoreCause({ log: 'Warn' }));

	/** Answers how many conversations it settled: none when another turn holds it, or (`onlyEmpty`) while input waits. */
	const idle = Effect.fn('Agents.idle')(function* (id: string, turn: string, onlyEmpty: boolean) {
		const chain = new Chain();
		const waiting = onlyEmpty
			? `AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = ${chain.p(id)} AND state = 'queued')`
			: '';
		const settled = update(
			chain,
			'settled',
			`status = 'idle', lease_turn = NULL`,
			`${held(chain, id, turn)} ${waiting}`
		);
		runPiece(
			chain,
			'unqueued',
			`DELETE FROM sys_run WHERE ${queuedTurn(chain, id)} AND EXISTS (SELECT 1 FROM ${settled})`
		);
		const { captured } = yield* commit(chain);
		return captured.filter(({ model }) => model === 'sys_conversation').length;
	});

	/**
	 * Answers whether a turn was running. A stop competes with a card's dispatch on the card itself: an action already
	 * claimed still owes its receipt.
	 */
	const stop = Effect.fn('Agents.stopConversation')(function* (id: string) {
		const chain = new Chain();
		update(
			chain,
			'stopped',
			`status = 'stopped', lease_turn = NULL, revision = revision + 1, updated_at = now()`,
			`id = ${chain.p(id)}`
		);
		chain.cte(
			'unsubscribed',
			`DELETE FROM fus_conversation_notify WHERE conversation = ${chain.p(id)}`
		);
		runPiece(chain, 'unqueued', `DELETE FROM sys_run WHERE ${queuedTurn(chain, id)}`);
		cancelMessage(chain, id, null);
		decline(chain, id, 'Stopped before approval.');
		const { captured } = yield* commit(chain);
		return captured.some(
			(row) => row.model === 'sys_conversation' && row.old?.['status'] === 'running'
		);
	});

	/** Whether it was stopped: a follow-up may already have restarted it while the client still showed Resume. */
	const resume = Effect.fn('Agents.resumeConversation')(function* (id: string) {
		const rows = yield* convChanged(
			sql(
				`UPDATE sys_conversation SET status = 'idle', revision = revision + 1, updated_at = now() WHERE id = $1 AND status = 'stopped'`,
				id
			)
		);
		return rows.length > 0;
	});

	return {
		convChanged,
		setConv,
		conversation,
		maybeConversation,
		start,
		runningChildren,
		children,
		ownChild,
		claim,
		active,
		release,
		idle,
		stop,
		resume
	};
};
