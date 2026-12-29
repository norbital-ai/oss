// In-app smart throttle (`agent.triage`): holds visibly partial in-app Norbius chat bursts for at
// most 3 s (once per burst) so multi-line messages arrive together before starting a turn.
// Channel connections (WhatsApp, email, Slack, Discord, Telegram, etc.) use `ChannelTriage`
// (`conversations/triage.ts`) instead.
import { Clock, Context, Effect, FiberSet, Layer, Option, RcMap, Schema, Semaphore } from 'effect';
import { type DecisionRequest, uuidv7 } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { chargedPiece, type Charged } from '../access/rate.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { move, post as postMessage, preview } from '../conversations/store.ts';
import {
	askTriage,
	completenessQuestions,
	holdLevels,
	holdSeconds,
	isPartialDecision,
	WINDOW_ROWS
} from '../conversations/triage-shared.ts';
import { sql } from '../db/sql.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { decisionEvent, decisionUsage, failed } from '../decision.ts';
import type { EngineError } from '../errors.ts';
import { madeBy } from '../log.ts';
import { Ai, Logs } from '../ports.ts';
import { enqueue } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import { Live, Manifest, RunHandlers, Turns, Wake } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { inserted, makeCommit } from './commit.ts';
import { answered, opened } from './conversation.ts';
import { personMessage } from './queue.ts';
import { cachedAgentSettings } from './settings.ts';
import { TurnHandlers } from './turns.ts';

/** The durable run's name for in-app burst holds. */
export const THROTTLE_RUN = 'agent.triage';
/** Engine constants (the agent budget), never authoring options. */
export const HOLD_MAX_MS = 3000;
/** A burst nothing decided by then is taken over by the host's queue: the process died, or the decision failed. */
export const TAKEOVER_MS = 15_000;
const AGENT_NAME = 'Norbius';
const QUESTIONS = completenessQuestions(holdLevels(HOLD_MAX_MS));

const RunInput = Schema.Struct({
	conversation: Schema.String,
	held: Schema.optionalKey(Schema.Boolean)
});

const said = {
	sender: Schema.NullOr(Schema.String),
	text: Schema.String,
	at: Schema.Number
};
const SAID = `'sender', coalesce(m.author, m.sender_name, m.sender), 'text', coalesce(m.text, ''),
	'at', (extract(epoch FROM coalesce(m.sent_at, m.created_at)) * 1000)::float8`;
const BurstRow = Schema.Struct({
	status: Schema.String,
	files: Schema.Boolean,
	pending: Schema.Array(Schema.Struct({ id: Schema.String, ...said })),
	earlier: Schema.Array(Schema.Struct({ role: Schema.NullOr(Schema.String), ...said })),
	run: Schema.NullOr(Schema.Struct({ held: Schema.Boolean, due: Schema.Number }))
});

/** What a conversation's pending messages wait for; `decide` makes the one move each allows. */
type Burst =
	/** Nothing is pending, or the conversation stopped: its run goes. */
	| { readonly _tag: 'Over' }
	/** Its one hold still runs, and that run decides. */
	| { readonly _tag: 'Held' }
	/** Nothing is left to wait for: it is answered. */
	| {
			readonly _tag: 'Complete';
			readonly why: { readonly throttled: false } | { readonly bound: true };
	  }
	/** System 1 says whether its writer has finished: it is held, once, or answered. */
	| { readonly _tag: 'Open'; readonly row: typeof BurstRow.Type };

const queued = (conversation: string) =>
	`automation = '${THROTTLE_RUN}' AND state = 'queued' AND input->>'conversation' = ${conversation}::text`;

/** One holder per key at a time; a key's lock lives only while someone holds or waits for it. */
export const keyedSerial = Effect.fn('SmartThrottle.keyedSerial')(function* () {
	const locks = yield* RcMap.make({ lookup: (_key: string) => Semaphore.make(1) });
	return {
		serial:
			(key: string) =>
			<A, E, R>(work: Effect.Effect<A, E, R>) =>
				Effect.scoped(RcMap.get(locks, key).pipe(Effect.flatMap((lock) => lock.withPermit(work)))),
		keys: RcMap.keys(locks)
	};
});

export const smartThrottle = Effect.fn('SmartThrottle.make')(function* () {
	const manifest = yield* Manifest,
		db = yield* TenantDb,
		live = yield* Live,
		ai = yield* Ai,
		logs = yield* Logs,
		turns = yield* Turns,
		wake = yield* Wake;
	const commit = makeCommit({ db, publish: live.publish, announce: wake.at });
	const clock = Clock.currentTimeMillis.pipe(Effect.map((now) => new Date(now).toISOString()));
	/** The in-app agent is throttled when the host binds System 1 and live `AgentSettings.triage` (defaulting to `manifest.workspace.agent?.triage !== false`) is enabled. */
	const hasSystem1 = Ai.hasSystem1(ai);
	const defaultTriage = manifest.workspace.agent?.triage !== false;
	const inApp = (): Effect.Effect<boolean, EngineError> =>
		!hasSystem1
			? Effect.succeed(false)
			: cachedAgentSettings(db).pipe(Effect.map((s) => s.triage ?? defaultTriage));
	const decisions = yield* FiberSet.make<void, never>(),
		started = yield* FiberSet.make<void, never>();
	const { serial } = yield* keyedSerial();
	const start = (set: FiberSet.FiberSet<void, never>, work: Effect.Effect<unknown, EngineError>) =>
		FiberSet.run(set, work.pipe(Effect.ignoreCause({ log: 'Warn' }))).pipe(Effect.asVoid);

	/** The burst's durable record, unless it has one. */
	const backstop = (chain: Chain, conversation: string, now: string) => {
		const id = chain.p(conversation),
			due = chain.p(new Date(Date.parse(now) + TAKEOVER_MS).toISOString());
		enqueue(chain, {
			select: `SELECT '${THROTTLE_RUN}'::text AS automation, jsonb_build_object('conversation', ${id}::text) AS input,
			${due}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth WHERE NOT EXISTS (SELECT 1 FROM sys_run WHERE ${queued(id)})`
		});
	};

	/** The burst's run becomes its one recheck at `until`, its hold spent. */
	const hold = Effect.fn('SmartThrottle.hold')(function* (conversation: string, until: string) {
		const chain = new Chain(),
			id = chain.p(conversation);
		runPiece(chain, 'flush', `DELETE FROM sys_run WHERE ${queued(id)}`);
		enqueue(chain, {
			select: `SELECT '${THROTTLE_RUN}'::text AS automation, jsonb_build_object('conversation', ${id}::text, 'held', true) AS input,
			${chain.p(until)}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth`
		});
		yield* commit(chain);
	});

	/** Queues every pending in-app row with the `agent.turn` run behind it, and removes the throttle run. */
	const release = Effect.fn('SmartThrottle.release')(function* (conversation: string) {
		const chain = new Chain(),
			id = chain.p(conversation);
		runPiece(chain, 'flush', `DELETE FROM sys_run WHERE ${queued(id)}`);
		const admitted = move(chain, 'admit', `m.conversation = ${id}`);
		answered(chain, conversation, yield* clock, admitted);
		yield* commit(chain);
	});
	const admit = (conversation: string) =>
		release(conversation).pipe(Effect.andThen(start(started, turns.drain(conversation, 'Agent'))));

	/** `ran`: its hold's run is the one asking, so the hold is spent. */
	const burst = Effect.fn('SmartThrottle.burst')(function* (
		conversation: string,
		now: string,
		ran: boolean
	) {
		const found = yield* db.one(
			BurstRow,
			sql(
				`SELECT c.status,
				EXISTS (SELECT 1 FROM sys_message m, jsonb_array_elements(c.inputs) f
					WHERE m.conversation = c.id AND m.state = 'pending' AND f->>'message' = m.id) AS files,
				(SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, ${SAID}) ORDER BY m.seq), '[]'::jsonb)
					FROM sys_message m WHERE m.conversation = c.id AND m.state = 'pending') AS pending,
				(SELECT coalesce(jsonb_agg(jsonb_build_object('role', m.role, ${SAID}) ORDER BY m.seq), '[]'::jsonb)
					FROM (SELECT * FROM sys_message WHERE conversation = c.id AND coalesce(state, '') NOT IN ('pending', 'scheduled')
						AND coalesce(role, 'user') IN ('user', 'assistant') AND coalesce(text, '') <> ''
						ORDER BY seq DESC LIMIT ${WINDOW_ROWS}) m) AS earlier,
				(SELECT jsonb_build_object('held', coalesce((input->>'held')::boolean, false), 'due', (extract(epoch FROM due_at) * 1000)::float8)
					FROM sys_run WHERE ${queued('c.id')} ORDER BY due_at LIMIT 1) AS run
				FROM sys_conversation c WHERE c.id = $1`,
				conversation
			)
		);
		const row = Option.getOrUndefined(found);
		if (row === undefined || row.status === 'stopped' || row.pending.length === 0)
			return { _tag: 'Over' } satisfies Burst;
		const { run } = row;
		if (run !== null && run.held && run.due - Date.parse(now) > 25)
			return { _tag: 'Held' } satisfies Burst;
		if (!(yield* inApp())) return { _tag: 'Complete', why: { throttled: false } } satisfies Burst;
		// a running turn hears it at its next step; the panel's composer sends files and words in one message
		if (ran || run?.held === true || row.status === 'running' || row.files)
			return { _tag: 'Complete', why: { bound: true } } satisfies Burst;
		return { _tag: 'Open', row } satisfies Burst;
	});

	/** Asks System 1 whether the burst's writer has finished; answers the decision's event, and until when to hold. */
	const ask = Effect.fn('SmartThrottle.ask')(function* (
		conversation: string,
		row: typeof BurstRow.Type,
		now: string
	) {
		const heard = (m: { readonly text: string; readonly at: number }) => ({
			text: preview(m.text),
			at: new Date(m.at).toISOString()
		});
		const request: DecisionRequest = {
			state: {
				directive: preview(manifest.agent.internal ?? ''),
				conversation: 'in-app',
				earlier: row.earlier.map((m) => ({
					from: m.role === 'assistant' ? 'assistant' : (m.sender ?? 'someone'),
					...heard(m),
					contextOnly: true
				})),
				pending: row.pending.map((m) => ({ id: m.id, from: m.sender ?? 'someone', ...heard(m) })),
				assistant: AGENT_NAME
			},
			questions: QUESTIONS
		};
		const asked = yield* Clock.currentTimeMillis;
		const decision = yield* askTriage(ai, request);
		const took = (yield* Clock.currentTimeMillis) - asked,
			bad = failed(decision),
			partial = isPartialDecision(decision, bad);
		const event = {
			...decisionEvent('triage', request, decision),
			action: partial ? 'wait' : 'respond',
			verdicts: row.pending.map(() => (partial ? 'delay' : 'yes')),
			pending: row.pending.length,
			waits: 0
		};
		yield* Effect.andThen(
			decisionUsage(logs, 'triage', request, decision, took),
			logs.write({ severity: bad ? 'warn' : 'info', event: 'decision.made', attributes: event })
		).pipe(madeBy({ by: 'assistant', conversation, invocation: uuidv7() }));
		const wait = Math.round(holdSeconds(decision, bad, HOLD_MAX_MS) * 1000);
		return { event, until: partial ? new Date(Date.parse(now) + wait).toISOString() : null };
	});

	const decide = Effect.fn('SmartThrottle.decide')(function* (conversation: string, ran: boolean) {
		const now = yield* clock;
		const state: Burst = yield* burst(conversation, now, ran);
		const chain = new Chain();
		switch (state._tag) {
			case 'Over': {
				const id = chain.p(conversation);
				runPiece(
					chain,
					'flush',
					`DELETE FROM sys_run WHERE ${queued(id)} AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = ${id} AND state = 'pending')`
				);
				yield* commit(chain);
				return { pending: 0 };
			}
			case 'Held':
				return { held: true };
			case 'Complete':
				yield* admit(conversation);
				return { action: 'respond', ...state.why };
			case 'Open': {
				if (state.row.run === null) {
					backstop(chain, conversation, now);
					yield* commit(chain);
				}
				const { event, until } = yield* ask(conversation, state.row, now);
				yield* until === null ? admit(conversation) : hold(conversation, until);
				return event;
			}
		}
	});

	const run = Effect.fn('SmartThrottle.run')(function* (input: Json) {
		const { conversation, held } = yield* Schema.decodeUnknownEffect(RunInput)(input).pipe(
			Effect.mapError((error) =>
				FuselageError.make('invalid_input', 'decode', error.message, error)
			)
		);
		return yield* serial(conversation)(
			decide(conversation, held === true).pipe(
				Effect.catch((error) =>
					Effect.logWarning(error).pipe(
						Effect.andThen(release(conversation)),
						Effect.as({ action: 'respond', failed: true })
					)
				)
			)
		);
	});

	/** Posts a message that may be part of a burst: it waits as `pending` for the decision this starts. */
	const post = Effect.fn('SmartThrottle.post')(function* (
		o: Parameters<typeof personMessage>[0] & { readonly charged?: Charged | undefined }
	) {
		yield* commit(opened(o.conversation, o.text));
		const chain = new Chain();
		if (o.charged !== undefined) chargedPiece(chain, o.charged);
		const source = postMessage(chain, personMessage(o, 'pending'));
		backstop(chain, o.conversation, yield* clock);
		const { id } = yield* inserted(commit, chain, source);
		yield* start(decisions, serial(o.conversation)(decide(o.conversation, false)));
		return { id };
	});

	return {
		inApp,
		post,
		release,
		decided: FiberSet.awaitEmpty(decisions),
		settled: Effect.andThen(FiberSet.awaitEmpty(decisions), FiberSet.awaitEmpty(started)),
		handlers: { [THROTTLE_RUN]: run }
	};
});

export type Throttle = Effect.Success<ReturnType<typeof smartThrottle>>;
export class SmartThrottle extends Context.Service<SmartThrottle, Throttle>()(
	'fuselage/SmartThrottle'
) {}

export const SmartThrottleLive = Layer.effect(
	SmartThrottle,
	Effect.gen(function* () {
		const api = yield* smartThrottle();
		yield* (yield* TurnHandlers).release(api.release);
		yield* (yield* RunHandlers).register(api.handlers);
		return api;
	})
);
