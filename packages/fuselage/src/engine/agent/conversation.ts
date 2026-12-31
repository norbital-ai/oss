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
import { capturePiece } from '../db/captured.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { AgentsShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import type { Commit } from './commit.ts';
import {
	activeSql,
	childrenSql,
	claimChain,
	conversationChange,
	conversationSql,
	idleChain,
	releaseChain,
	resumeSql,
	setConversationSql,
	startSql,
	stopChain
} from './conversation.sql.ts';
import { AgentRefusal, Conversation } from './schema.ts';
import { enqueueTurn } from './turns.ts';

/** Whose a claimed conversation is (`originOfConversation`). */
const Claimed = Schema.Struct({
	id: Schema.String,
	owner: Schema.NullOr(Schema.String),
	envoy: Schema.NullOr(Schema.String),
	integration: Schema.NullOr(Schema.String),
	kind: Schema.NullOr(Schema.String)
});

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

/** A stopped conversation runs again once `when` holds. */
export const reopened = (chain: Chain, conversation: string, when: string): string =>
	capturePiece(
		chain,
		'reopened',
		'sys_conversation',
		`UPDATE sys_conversation SET status = 'idle' WHERE id = ${chain.p(conversation)} AND status = 'stopped' AND ${when}`
	);

export type ConversationDeps = {
	readonly db: TenantDbShape;
	readonly commit: Commit;
	readonly announce: (at: string) => Effect.Effect<void>;
	readonly now: Effect.Effect<string>;
};

export const makeConversations = ({ db, commit, announce, now }: ConversationDeps) => {
	const convChanged = Effect.fn('Agents.conversationChanged')(function* (statement: Sql) {
		return (yield* commit(conversationChange(statement))).captured.flatMap((row) => row.new ?? []);
	});

	const setConv = (id: string, set: string, ...params: Json[]) =>
		convChanged(setConversationSql(id, set, ...params));

	const conversation = Effect.fn('Agents.conversation')(function* (id: string) {
		const row = yield* db.one(Conversation, conversationSql(id));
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
		yield* convChanged(startSql(id, o));
		return id;
	});

	/** A conversation's sub-agents, newest first. One with input to take is about to run; one whose card is up waits for its answer. */
	const children = (parent: string) => db.rows(ChildRow, childrenSql(parent));
	const runningChildren = (parent: string) =>
		Effect.map(children(parent), (all) => all.filter(({ status }) => status === 'running').length);

	const ownChild = Effect.fn('Agents.ownChild')(function* (parent: string, child: string) {
		return (yield* maybeConversation(child))?.parent === parent;
	});

	/**
	 * The conversation a turn claimed, as its claim left it; null when it is stopped. One still `running` is a turn that
	 * stopped with its process or broke before it could settle (`takeover`): this process runs one turn a conversation
	 * (`makeRunningTurns`), and the generation before it has closed.
	 */
	const claim = Effect.fn('Agents.claim')(function* (id: string, turn: string) {
		const { captured } = yield* commit(claimChain(id, turn, yield* now));
		const row = captured.find(({ model }) => model === 'sys_conversation');
		if (row?.new == null) return null;
		return {
			takeover: row.old?.['status'] === 'running',
			conversation: yield* Schema.decodeUnknownEffect(Claimed)(row.new).pipe(
				Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message, error))
			)
		};
	});

	const active = (id: string, turn: string) => db.value(Schema.Boolean, activeSql(id, turn));

	/** An interrupted turn lets go of its conversation, which stays `running` and goes on at once in the next generation. */
	const release = (id: string, turn: string) =>
		Effect.gen(function* () {
			const at = yield* now;
			const { captured } = yield* commit(releaseChain(id, turn, at));
			if (captured.some(({ model }) => model === 'sys_run')) yield* announce(at);
		}).pipe(Effect.timeout(2000), Effect.ignoreCause({ log: 'Warn' }));

	/** Answers how many conversations it settled: none when another turn holds it, or (`onlyEmpty`) while input waits. */
	const idle = Effect.fn('Agents.idle')(function* (id: string, turn: string, onlyEmpty: boolean) {
		const { captured } = yield* commit(idleChain(id, turn, onlyEmpty));
		return captured.filter(({ model }) => model === 'sys_conversation').length;
	});

	/**
	 * Answers whether a turn was running. A stop competes with a card's dispatch on the card itself: an action already
	 * claimed still owes its receipt.
	 */
	const stop = Effect.fn('Agents.stopConversation')(function* (id: string) {
		const { captured } = yield* commit(stopChain(id));
		return captured.some(
			(row) => row.model === 'sys_conversation' && row.old?.['status'] === 'running'
		);
	});

	/** Whether it was stopped: a follow-up may already have restarted it while the client still showed Resume. */
	const resume = Effect.fn('Agents.resumeConversation')(function* (id: string) {
		const rows = yield* convChanged(resumeSql(id));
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
