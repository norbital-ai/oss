// In-app smart throttle (`agent.triage`): holds visibly partial in-app Norbius chat bursts for at
// most 3 s (once per burst) so multi-line messages arrive together before starting a turn.
// Channel connections (WhatsApp, email, Slack, Discord, Telegram, etc.) use `ChannelTriage`
// (`conversations/triage.ts`) instead.
import { Clock, Context, Effect, FiberSet, Layer, Option, RcMap, Schema, Semaphore } from 'effect';
import { type DecisionRequest, Port, uuidv7 } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { filesOf, msg as messagePiece, post as postMessage, preview } from '../conversations/store.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { ask, decisionEvent, decisionUsage, failed } from '../decision.ts';
import type { EngineError } from '../errors.ts';
import type { EngineManifest } from '../manifest.ts';
import { Ai, Files, Images, Logs } from '../ports.ts';
import { LEASE_MS, leaseUntil } from '../queue.ts';
import { enqueue, next_due } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import { Live, Manifest, RunHandlers, Turns, Wake, type LiveShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { triageAttachments } from './attachments.ts';
import { personMessage } from './queue.ts';
import { FileRef, rowsOf, type As } from './schema.ts';
import { enqueueTurn, TurnHandlers } from './turns.ts';

/** The durable run's name for in-app burst holds. */
const THROTTLE_RUN = 'agent.triage';
/** Engine constants (the agent budget), never authoring options. */
export const HOLD_MAX_MS = 3000;
/** A burst nothing decided by then is taken over by the host's queue: the process died, or the decision failed. */
export const TAKEOVER_MS = 15_000;
const WINDOW_ROWS = 30;
/** Below this the decider is guessing, and a guessed hold is only delay. */
const PARTIAL_MIN_PROBABILITY = 0.7;
const AGENT_NAME = 'Norbius';

const COMPLETENESS = {
	complete: 'it can be acted on as sent: a question, request or statement, however short or casual',
	partial:
		'it is visibly unfinished: it stops mid-sentence, ends on a connective or a colon, or announces a next part that has not arrived'
};

/** The score's levels: one per second of hold, so its continuous `score` is the hold in seconds. */
const HOLD_LEVELS = Array.from({ length: HOLD_MAX_MS / 1000 + 1 }, (_, i) => `${i} s`);

type ThrottleConfig = {
	engine: { manifest: EngineManifest; db: TenantDbShape; live: Pick<LiveShape, 'publish'> };
	ai?: Ai['Service'];
	media: { files: Files['Service']; images: Images['Service'] };
	clock: Effect.Effect<string>;
	announce: (at: string) => Effect.Effect<void>;
	drain: (conversation: string) => Effect.Effect<unknown, EngineError>;
};

type HeldMessage = { readonly chain: Chain; readonly source: string };
const ms = (n: number) => `interval '${n} milliseconds'`;
const queued = (c: string) =>
	`automation = '${THROTTLE_RUN}' AND state = 'queued' AND input->>'conversation' = ${c}::text`;

/** The burst's durable record, unless it has one. */
const backstop = (chain: Chain, conversation: string, at: string) =>
	enqueue(chain, {
		select: `SELECT '${THROTTLE_RUN}'::text AS automation, jsonb_build_object('conversation', ${conversation}::text) AS input,
		${at}::timestamptz + ${ms(TAKEOVER_MS)} AS due_at, 'schedule'::text AS cause, 0 AS depth WHERE NOT EXISTS (SELECT 1 FROM sys_run WHERE ${queued(conversation)})`
	});

/** The hold: the run becomes the burst's one recheck at `at`, its hold spent. Answers `held`. */
const holding = (chain: Chain, conversation: string, from: string, at: string) => {
	runPiece(
		chain,
		'held',
		`UPDATE sys_run SET due_at = ${at}::timestamptz, input = jsonb_build_object('conversation', ${conversation}::text, 'held', true, 'first', to_jsonb(${from}::timestamptz)) WHERE ${queued(conversation)}`,
		{ returning: 'due_at' }
	);
	return enqueue(chain, {
		select: `SELECT '${THROTTLE_RUN}'::text AS automation,
		jsonb_build_object('conversation', ${conversation}::text, 'held', true, 'first', to_jsonb(${from}::timestamptz)) AS input,
		${at}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth WHERE NOT EXISTS (SELECT 1 FROM held)`
	});
};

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

export const smartThrottle = Effect.fn('SmartThrottle.make')(function* (cfg: ThrottleConfig) {
	const decisions = yield* FiberSet.make<void, never>(),
		turns = yield* FiberSet.make<void, never>();
	const { serial } = yield* keyedSerial();
	const logs = yield* Logs;
	const { manifest: m, db } = cfg.engine;
	const announce = cfg.announce;
	const Settled = Schema.Struct({ ...CapturedResult.fields, due: Schema.NullOr(Schema.String) });
	const Held = Schema.Struct({
		...Settled.fields,
		written: Schema.Array(Schema.Record(Schema.String, Schema.Json))
	});

	/** Queues every pending in-app row, attaches the `agent.turn` backstop, and removes the throttle run. */
	const settle = Effect.fn('SmartThrottle.settle')(function* (conversation: string) {
		const now = yield* cfg.clock,
			chain = new Chain();
		chain.params.push(conversation);
		runPiece(chain, 'flush', `DELETE FROM sys_run WHERE ${queued('$1')}`);
		const admitted = messagePiece(
			chain,
			`UPDATE sys_message m SET state = 'queued' WHERE conversation = $1 AND state = 'pending'`
		);
		enqueueTurn(chain, conversation, leaseUntil(now, LEASE_MS.turn), `EXISTS (SELECT 1 FROM ${admitted})`);
		const result = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			chain,
			Settled,
			`${next_due(chain)}::text AS due`
		);
		if (result.due !== null) yield* announce(result.due);
	});

	const release = (conversation: string) => settle(conversation);

	const start = (set: FiberSet.FiberSet<void, never>, work: Effect.Effect<unknown, EngineError>) =>
		FiberSet.run(set, work.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)).pipe(
			Effect.asVoid
		);

	const admit = Effect.fn('SmartThrottle.admit')(function* (conversation: string) {
		yield* settle(conversation);
		yield* start(turns, cfg.drain(conversation));
	});

	const Input = Schema.Struct({
		conversation: Schema.String,
		held: Schema.optionalKey(Schema.Boolean)
	});

	const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
		schema: S,
		rows: readonly unknown[]
	) =>
		Schema.decodeUnknownEffect(Schema.Array(schema))(rows).pipe(
			Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message, error))
		);

	const decide = Effect.fn('SmartThrottle.decide')(function* (conversation: string, ran = false) {
		const [convs, pendingRows, windowRows, later] = yield* db.read([
			{
				text: `SELECT status FROM sys_conversation WHERE id = $1`,
				params: [conversation]
			},
			{
				text: `SELECT id, coalesce(author, sender_name, sender) AS sender, coalesce(text, '') AS text,
				 (extract(epoch FROM coalesce(sent_at, created_at)) * 1000)::float8 AS at,
				 ${filesOf('m')} AS files
				 FROM sys_message m WHERE conversation = $1 AND state = 'pending' ORDER BY seq`,
				params: [conversation]
			},
			{
				text: `SELECT role, coalesce(author, sender_name, sender) AS sender, coalesce(text, '') AS text,
				 (extract(epoch FROM coalesce(sent_at, created_at)) * 1000)::float8 AS at
				 FROM sys_message WHERE conversation = $1 AND coalesce(state, '') NOT IN ('pending', 'scheduled')
				 AND coalesce(role, 'user') IN ('user', 'assistant') AND coalesce(text, '') <> ''
				 ORDER BY seq DESC LIMIT ${WINDOW_ROWS}`,
				params: [conversation]
			},
			{
				text: `SELECT coalesce((input->>'held')::boolean, false) AS held, (extract(epoch FROM due_at) * 1000)::float8 AS due
				 FROM sys_run WHERE ${queued('$1')} ORDER BY due_at LIMIT 1`,
				params: [conversation]
			}
		]);
		const conv = (yield* decode(Schema.Struct({ status: Schema.String }), convs?.rows ?? []))[0];
		const pending = yield* decode(
			Schema.Struct({
				id: Schema.String,
				sender: Schema.NullOr(Schema.String),
				text: Schema.String,
				at: Schema.Number,
				files: Schema.Array(FileRef)
			}),
			pendingRows?.rows ?? []
		);
		const hold = (yield* decode(
			Schema.Struct({ held: Schema.Boolean, due: Schema.Number }),
			later?.rows ?? []
		))[0];
		const now = yield* cfg.clock;
		if (conv === undefined || conv.status === 'stopped' || pending.length === 0) {
			const chain = new Chain();
			chain.params.push(conversation);
			runPiece(
				chain,
				'flush',
				`DELETE FROM sys_run WHERE ${queued('$1')} AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = $1 AND state = 'pending')`
			);
			yield* nativeCommit(db.write, cfg.engine.live.publish, chain, CapturedResult);
			return { pending: 0 };
		}
		if (hold?.held === true && hold.due - Date.parse(now) > 25) return { held: true };
		if (hold === undefined) {
			const chain = new Chain();
			backstop(chain, chain.p(conversation), chain.p(now));
			const wake = yield* nativeCommit(
				db.write,
				cfg.engine.live.publish,
				chain,
				Settled,
				`${next_due(chain)}::text AS due`
			);
			if (wake.due !== null) yield* announce(wake.due);
		}
		const spent = ran || hold?.held === true;
		const throttled = cfg.ai !== undefined && m.workspace.agent?.triage !== false;
		if (!throttled) {
			yield* admit(conversation);
			return { action: 'respond', throttled: false };
		}
		// The panel composer sends files and words in one message: nothing else is left to arrive.
		const holdable =
			!spent && conv.status !== 'running' && pending.every((r) => r.files.length === 0);
		if (!holdable) {
			yield* admit(conversation);
			return { action: 'respond', bound: true };
		}
		const windowed = yield* decode(
			Schema.Struct({
				role: Schema.NullOr(Schema.String),
				sender: Schema.NullOr(Schema.String),
				text: Schema.String,
				at: Schema.Number
			}),
			windowRows?.rows ?? []
		);
		const at = (r: { readonly at: number }) => new Date(r.at).toISOString();
		const prepared = yield* triageAttachments(db, { ...cfg.media, logs }, pending, {
			now,
			conversation
		}).pipe(
			Effect.timeoutOption('4 seconds'),
			Effect.map((result) => (Option.isSome(result) ? result.value : undefined)),
			Effect.tapCause(Effect.logWarning),
			Effect.catch(() => Effect.succeed(undefined))
		);
		const attachmentState = (r: (typeof pending)[number]) =>
			prepared?.get(r.id) ?? {
				attachments: r.files.map((f) => ({
					name: f.name ?? 'file',
					mime: f.mime ?? '',
					unread: true
				})),
				parts: [],
				unread: r.files.length > 0
			};
		const imageParts = pending.flatMap((r) => attachmentState(r).parts);
		const textState: Json = {
			directive: preview(m.agent.internal ?? ''),
			conversation: 'in-app',
			earlier: windowed.toReversed().map((r) => ({
				from: r.role === 'assistant' ? 'assistant' : (r.sender ?? 'someone'),
				text: preview(r.text),
				at: at(r),
				contextOnly: true
			})),
			pending: pending.map((r) => {
				const files = attachmentState(r).attachments;
				return {
					id: r.id,
					from: r.sender ?? 'someone',
					text: preview(r.text),
					at: at(r),
					...(files.length === 0 ? {} : { attachments: files })
				};
			}),
			assistant: AGENT_NAME
		};
		const req: DecisionRequest = {
			state: imageParts.length > 0 ? [JSON.stringify(textState), ...imageParts] : textState,
			questions: {
				text: {
					type: 'choice',
					instructions:
						'Read the pending messages as one text, in order, after the earlier ones: has it ended?',
					criteria: COMPLETENESS
				},
				hold: {
					type: 'score',
					instructions: 'If it is partial, how many seconds until its next part is likely to arrive?',
					criteria: HOLD_LEVELS
				}
			}
		};
		const decisionStarted = yield* Clock.currentTimeMillis;
		const d = yield* (cfg.ai === undefined ? Port.unavailable('ai') : ask(cfg.ai, req)).pipe(
			Effect.catch((error) =>
				Effect.succeed(
					error._tag === 'Unavailable'
						? { kind: 'unavailable' as const, facility: error.facility, reason: error.reason }
						: {
								kind: error.kind,
								message: error.message,
								...(error.status === undefined ? {} : { status: error.status })
							}
				)
			)
		);
		const call = uuidv7(),
			bad = failed(d);
		yield* decisionUsage(logs, 'triage', req, d, {
			invocation: call,
			run: null,
			conversation,
			turn: null,
			duration_ms: (yield* Clock.currentTimeMillis) - decisionStarted
		});
		const text = bad ? undefined : d.answers['text'];
		const partial =
			text?.type === 'choice' &&
			text.choice === 'partial' &&
			(text.probabilities['partial'] ?? 0) >= PARTIAL_MIN_PROBABILITY;
		const action = partial ? 'wait' : 'respond';
		const event = {
			...decisionEvent('triage', { ...req, state: textState }, d),
			action,
			verdicts: pending.map(() => (partial ? 'delay' : 'yes')),
			pending: pending.length,
			waits: spent ? 1 : 0
		};
		yield* logs.write({
			at: now,
			severity: bad ? 'warn' : 'info',
			event: 'decision.made',
			invocation: call,
			run: null,
			conversation,
			turn: null,
			attributes: event
		});
		if (action === 'wait') {
			const score = bad ? undefined : d.answers['hold'];
			const seconds = Math.min(
				HOLD_MAX_MS / 1000,
				Math.max(1, score?.type === 'score' ? score.score : 1)
			);
			const until = new Date(Date.parse(now) + Math.round(seconds * 1000)).toISOString();
			const chain = new Chain();
			chain.params.push(conversation, now, until);
			const recheck = holding(chain, '$1', '$2', '$3');
			const wake = yield* nativeCommit(
				db.write,
				cfg.engine.live.publish,
				chain,
				Settled,
				`least((SELECT min(due_at) FROM held), (SELECT min(due_at) FROM ${recheck}))::text AS due`
			);
			if (wake.due !== null) yield* announce(wake.due);
			return event;
		}
		yield* admit(conversation);
		return event;
	});

	const run = (input: Json) =>
		Effect.gen(function* () {
			const { conversation, held } = yield* Schema.decodeUnknownEffect(Input)(input).pipe(
				Effect.mapError((error) => FuselageError.make('invalid_input', 'decode', error.message, error))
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

	const hold = Effect.fn('SmartThrottle.hold')(function* (conversation: string, row: HeldMessage) {
		const { chain, source } = row;
		chain.cte('m', `SELECT * FROM ${source}`);
		backstop(chain, chain.p(conversation), chain.p(yield* cfg.clock));
		const result = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			chain,
			Held,
			`(SELECT coalesce(jsonb_agg(to_jsonb(m) - '__fuselage_capture'), '[]'::jsonb) FROM m) AS written, ${next_due(chain)}::text AS due`
		);
		if (result.due !== null) yield* announce(result.due);
		yield* start(decisions, serial(conversation)(decide(conversation)));
		return result.written;
	});

	return {
		/** The in-app agent is throttled when the host binds System 1, unless `agent: { triage: false }`. */
		inApp: (): boolean => cfg.ai !== undefined && m.workspace.agent?.triage !== false,
		post: Effect.fn('SmartThrottle.post')(function* (o: {
			conversation: string;
			as: As;
			text: string;
			author: string;
			mode: 'agent' | 'plan';
			files?: readonly Json[];
			tz?: string;
		}) {
			const chain = new Chain();
			capturePiece(
				chain,
				'reopened',
				'sys_conversation',
				`UPDATE sys_conversation SET status = 'idle' WHERE id = ${chain.p(o.conversation)} AND status = 'stopped'`
			);
			const source = postMessage(chain, personMessage(o, 'pending'));
			const written = yield* hold(o.conversation, { chain, source });
			const rows = yield* rowsOf(written);
			const row = rows[0];
			if (row === undefined)
				return yield* FuselageError.make('corrupt', 'commit', 'a held post returned no message');
			return { id: row.id };
		}),
		release,
		decided: FiberSet.awaitEmpty(decisions),
		settled: Effect.andThen(FiberSet.awaitEmpty(decisions), FiberSet.awaitEmpty(turns)),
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
		const manifest = yield* Manifest,
			db = yield* TenantDb,
			live = yield* Live,
			ai = yield* Ai,
			files = yield* Files,
			images = yield* Images,
			turns = yield* Turns,
			wake = yield* Wake,
			handlers = yield* RunHandlers,
			registry = yield* TurnHandlers;
		const api = yield* smartThrottle({
			engine: { manifest, db, live },
			media: { files, images },
			...(Ai.hasSystem1(ai) ? { ai } : {}),
			clock: Clock.currentTimeMillis.pipe(Effect.map((now) => new Date(now).toISOString())),
			announce: wake.at,
			drain: (conversation) => turns.drain(conversation, 'Agent')
		});
		yield* registry.release(api.release);
		yield* handlers.register(api.handlers);
		return api;
	})
);
