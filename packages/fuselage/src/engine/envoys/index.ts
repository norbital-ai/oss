// Envoys: runtime `sys_envoy` admission, turn execution, and live reply shipping.
// Channel buffering, Envoy binding resolution, and System 1 filtering belong to `ChannelTriage`
// (`conversations/triage.ts`), which calls `admitMessages` with settled live inbound rows.
// Admission enforces audience (`private` vs `public` via registered handles in `senders.ts`; an unknown
// sender is refused silently), the fixed rate-limited notice, rate limits (`envoys.receive`
// per sender/subject and `agent` desk-wide), and promotes admitted rows into the agent transcript.
import { sql } from '../db/sql.ts';
import { Clock, Context, Effect, FiberSet, Layer, Schema } from 'effect';
import { RateLimits } from '../access/limits.ts';
import { chargedPiece, charges_for, type Charge } from '../access/rate.ts';
import { AgentDrains, type As } from '../agent/index.ts';
import { visitorAs } from '../agent/schema.ts';
import { enqueueTurn } from '../agent/turns.ts';
import {
	Conversations as ConversationsTag,
	Envoys as EnvoysTag,
	Live,
	Manifest,
	Outbound,
	Wake,
	type ConversationsShape,
	type EnvoyBatch,
	type EnvoyBatchRow,
	type EnvoyOutcome
} from '../services.ts';
import { msg as messagePiece } from '../conversations/store.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { AgentEngine } from '../agent/index.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import type { EngineError } from '../errors.ts';
import { TurnHandlers } from '../agent/turns.ts';
import { Authorities } from '../identity/actor.ts';
import { conversationOf, definitionOf } from '../integrations/instances.ts';
import { DELIVER, EPOCH } from '../integrations/outbound.ts';
import { Chain } from '../write/sql.ts';
import { enqueue, next_due } from '../runs/queue.ts';
import { canonicalHandle } from '../integrations/scope.ts';
import { membersByHandle } from './senders.ts';

export type EnvoysConfig = {
	engine: Pick<AgentEngine, 'manifest' | 'db' | 'live'>;
	conversations: Pick<ConversationsShape, 'send'>;
	/** The outbound area's delivery (`integrations.deliver`): shipped replies leave at once. */
	deliver: Effect.Effect<unknown, EngineError>;
	agents: AgentDrains['Service'];
	limits: Pick<RateLimits['Service'], 'charge'>;
	authorities?: Authorities;
	clock?: Effect.Effect<string>;
	announce: (at: string) => Effect.Effect<void>;
};

/** Fixed, recorded replies; internal text never reaches a sender. */
export const NOTICES = {
	rate_limited:
		'You are sending messages faster than I can answer. Please wait a moment and send your message again.'
} as const;

const ShippingRow = Schema.Struct({
	integration: Schema.String,
	thread: Schema.NullOr(Schema.String),
	definition: Schema.String,
	last: Schema.NullOr(
		Schema.Struct({
			sender: Schema.NullOr(Schema.String),
			subject: Schema.NullOr(Schema.String)
		})
	)
});

export const envoys = Effect.fn('Envoys.make')(function* (cfg: EnvoysConfig) {
	const { manifest: m, db } = cfg.engine;
	const clock =
		cfg.clock ?? Clock.currentTimeMillis.pipe(Effect.map((now) => new Date(now).toISOString()));
	const authorities = cfg.authorities ?? new Authorities(m, 'envoys');
	/** One limited-message notice per sender per window, so a flood is never answered by a flood. */
	const warned = new Set<string>();
	const inflight = yield* FiberSet.make<unknown, EngineError>();

	/**
	 * What one message charges. Every limit is the envoy's own: `envoys.*` per sender and per subject, and the default
	 * `agent` limit keyed by the envoy, so a desk's turns share one budget whoever sends. A member's policies never add
	 * limits.
	 */
	const chargesOf = Effect.fn('Envoys.chargesOf')(function* (
		batch: EnvoyBatch,
		row: EnvoyBatchRow
	) {
		const desk = yield* authorities.envoy(db, cfg.engine.live.publish, {
			envoy: batch.envoy,
			instance: batch.instance,
			sender: row.sender,
			member: null,
			dm: false
		});
		if (desk === null)
			return yield* Effect.fail(
				FuselageError.make(
					'stale',
					'admission',
					`'${batch.instance}' no longer serves the envoy ${batch.envoy}`
				)
			);
		return [
			...charges_for(desk, ['envoys.receive'], {
				sender: canonicalHandle(batch.handle, row.sender),
				subject: batch.envoy
			}),
			...charges_for(desk, ['agent'], { actor: batch.envoy })
		];
	});

	/** A fixed reply in the sender's conversation: the chat, or the mail thread (to the sender, `Re:` its subject). */
	const notify = (batch: EnvoyBatch, row: EnvoyBatchRow, text: string) =>
		cfg.conversations.send(
			batch.instance,
			batch.email
				? { to: [row.sender], subject: reSubject(row.subject), text, thread: batch.thread }
				: { to: batch.conversation, text },
			{ kind: batch.group ? 'group' : 'dm' }
		);

	/**
	 * Whom each of `batch`'s senders speaks as: the envoy, with the active member a proven handle names (an unknown sender
	 * only to a public envoy), or `null`. One lookup for every distinct sender, one authority per distinct member.
	 */
	const subjects = Effect.fn('Envoys.subjects')(function* (batch: EnvoyBatch) {
		const named = yield* membersByHandle(db, batch.instance, batch.handle, [
			...new Set(batch.rows.flatMap((row) => (row.proven ? [row.sender] : [])))
		]);
		const active = new Set<string>();
		for (const member of new Set(named.values()))
			if ((yield* authorities.member(db, cfg.engine.live.publish, member)) !== null)
				active.add(member);
		return (row: EnvoyBatchRow): As | null => {
			const found = row.proven ? named.get(row.sender) : undefined;
			const member = found !== undefined && active.has(found) ? found : null;
			if (member === null && batch.spec.audience !== 'public') return null;
			return {
				envoy: {
					name: batch.envoy,
					instance: batch.instance,
					sender: row.sender,
					member,
					dm: !batch.group
				}
			};
		};
	});

	/**
	 * Admits a settled batch of live inbound messages into an envoy's conversation.
	 * Audience and rate limits run per row; every row commits in one statement: the ignored and refused rows settled, the
	 * admitted ones promoted together with the conversation's `agent.turn` backstop run, and every charge saved. A
	 * rate-limited sender's notice follows the commit.
	 */
	const admitMessages = Effect.fn('Envoys.admitMessages')(function* (batch: EnvoyBatch) {
		const outcomes: EnvoyOutcome[] = [];
		const admitted: { readonly id: string; readonly as: As }[] = [];
		/** Rows that start no turn: ambient (`refused` as it was), or addressed and refused. */
		const settled: {
			readonly id: string;
			readonly addressed: boolean;
			readonly refused: 'unregistered' | 'rate_limited' | null;
		}[] = [];
		const limited: EnvoyBatchRow[] = [];
		const charges: Charge[] = [];
		const now = Date.parse(yield* clock);
		const subject = yield* subjects(batch);
		for (const row of batch.rows) {
			const as = subject(row);
			if (as === null && !row.addressed) {
				settled.push({ id: row.id, addressed: false, refused: null });
				outcomes.push('ambient');
				continue;
			}
			// never answered: a paired personal number is messaged by everyone it knows
			if (as === null) {
				settled.push({ id: row.id, addressed: true, refused: 'unregistered' });
				outcomes.push('unregistered');
				continue;
			}
			const owed = yield* chargesOf(batch, row);
			charges.push(...owed);
			const bounded = yield* cfg.limits.charge(owed, now);
			if (!bounded.ok && !row.addressed) {
				settled.push({ id: row.id, addressed: false, refused: null });
				outcomes.push('ambient');
				continue;
			}
			if (!bounded.ok) {
				settled.push({ id: row.id, addressed: true, refused: 'rate_limited' });
				const key = `${batch.envoy}\u0000${row.sender}\u0000${Math.floor(now / 1000) + bounded.retryAfter}`;
				if (!warned.has(key)) {
					warned.add(key);
					limited.push(row);
				}
				outcomes.push('rate_limited');
				continue;
			}
			admitted.push({ id: row.id, as });
			outcomes.push('queued');
		}
		const chain = new Chain();
		chargedPiece(chain, { charges, now });
		if (settled.length > 0)
			messagePiece(
				chain,
				`UPDATE sys_message m SET state = NULL, addressed = v.addressed, refused = coalesce(v.refused, m.refused)
				 FROM jsonb_to_recordset(${chain.p(settled)}::jsonb) AS v(id text, addressed boolean, refused text)
				 WHERE m.id = v.id`,
				'm.id'
			);
		if (admitted.length > 0) {
			const entries = admitted.map((entry) => ({ id: entry.id, as: entry.as }));
			const source = messagePiece(
				chain,
				`UPDATE sys_message m SET addressed = true, refused = NULL, role = 'user', state = 'queued', mode = 'agent',
				 "as" = v.as, content = jsonb_build_object('text', coalesce(m.text, '')), author = coalesce(m.sender_name, m.sender)
				 FROM (SELECT e->>'id' AS id, e->'as' AS "as" FROM jsonb_array_elements(${chain.p(entries)}::jsonb) e) v
				 WHERE m.id = v.id AND m.role IS NULL AND m.deleted_at IS NULL`,
				'm.id'
			);
			enqueueTurn(
				chain,
				batch.conversation,
				new Date(now).toISOString(),
				`EXISTS (SELECT 1 FROM ${source})`,
				admitted.every(({ as }) => visitorAs(as))
			);
		}
		if (settled.length > 0 || admitted.length > 0) {
			const result = yield* nativeCommit(
				db.write,
				cfg.engine.live.publish,
				chain,
				Schema.Struct({ ...CapturedResult.fields, due: Schema.NullOr(Schema.String) }),
				`${next_due(chain)}::text AS due`
			);
			if (result.due !== null) yield* cfg.announce(result.due);
		}
		for (const row of limited) yield* notify(batch, row, NOTICES.rate_limited);
		return { queued: admitted.length > 0, outcomes };
	});

	const drain = Effect.fn('Envoys.drain')(function* (conversation: string) {
		const r = yield* cfg.agents.drain(conversation, { onWrite: live(conversation) });
		return { ran: r.ran, sent: yield* ship(conversation) };
	});

	const kick = (conversation: string) =>
		FiberSet.run(
			inflight,
			drain(conversation).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
		).pipe(Effect.asVoid);

	/** Chat replies leave while the turn works: each finished assistant row is shipped as it is written (live updates). */
	const live = (conversation: string) => (row: { role: string | null }) =>
		row.role === 'assistant' ? ship(conversation) : Effect.succeed(0);

	const ship = Effect.fn('Envoys.ship')(function* (conversation: string) {
		const [res] = yield* db.read([
			sql(
				`SELECT c.integration, c.thread, i.integration AS definition, (SELECT jsonb_build_object('sender', sender, 'subject', email->>'subject')
			FROM sys_message WHERE conversation = c.id AND direction = 'inbound' ORDER BY seq DESC LIMIT 1) AS last
			FROM sys_conversation c JOIN sys_integration i ON i.id = c.integration WHERE c.id = $1 AND i.owner IS NULL`,
				conversation
			)
		]);
		if (res === undefined)
			return yield* FuselageError.make(
				'corrupt',
				'decode',
				'The envoy shipping query returned no result.'
			);
		const raw = res.rows[0];
		if (raw === undefined) return 0;
		const conv = yield* Schema.decodeUnknownEffect(ShippingRow)(raw).pipe(
			Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message, error))
		);
		const def = definitionOf(m, conv.definition);
		if (def === undefined) return 0;
		const email = conversationOf(def)?.kind === 'email',
			last = conv.last;
		if (email && conv.thread === null)
			return yield* FuselageError.make(
				'corrupt',
				'deliver',
				'The email conversation has no provider thread.'
			);
		const message = email
			? `jsonb_build_object('to', jsonb_build_array($4::text), 'subject', $5::text, 'text', m.text, 'thread', $6::text)`
			: `jsonb_build_object('to', $1::text, 'text', m.text)`;
		const now = yield* clock,
			chain = new Chain();
		chain.params.push(
			conversation,
			conv.integration,
			now,
			...(email ? [last?.sender ?? '', reSubject(last?.subject), conv.thread] : [])
		);
		const source = messagePiece(
			chain,
			`UPDATE sys_message m SET direction = 'outbound', status = 'queued', integration = $2, message = ${message},
            epoch = ${EPOCH}, next_attempt_at = $3::timestamptz
            WHERE m.conversation = $1 AND m.role = 'assistant' AND m.direction IS NULL AND coalesce(m.text, '') <> '' AND m.state IS DISTINCT FROM 'streaming'
            AND ${email ? `m.meta->>'tag' IN ('reply', 'failed')` : `(m.meta IS NULL OR m.meta->>'tag' IN ('reply', 'failed'))`}`,
			'm.id'
		);
		enqueue(chain, {
			select: `SELECT '${DELIVER}'::text AS automation, '{}'::jsonb AS input, $3::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth WHERE EXISTS (SELECT 1 FROM ${source})`
		});
		const result = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			chain,
			Schema.Struct({
				...CapturedResult.fields,
				n: Schema.Number,
				due: Schema.NullOr(Schema.String)
			}),
			`(SELECT count(*) FROM ${source})::int AS n, ${next_due(chain)}::text AS due`
		);
		const n = result.n;
		if (result.due !== null) yield* cfg.announce(result.due);
		if (n > 0) yield* cfg.deliver;
		return n;
	});

	return {
		admitMessages,
		drain,
		kick,
		settled: FiberSet.awaitEmpty(inflight)
	};
});

export type Envoys = Effect.Success<ReturnType<typeof envoys>>;

const reSubject = (s: unknown): string => {
	const x = typeof s === 'string' ? s : '';
	return /^re:/i.test(x) ? x : `Re: ${x}`;
};

export const EnvoysLive = Layer.effect(
	EnvoysTag,
	Effect.gen(function* () {
		const manifest = yield* Manifest,
			db = yield* TenantDb,
			publisher = yield* Live,
			conversations = yield* ConversationsTag,
			outbound = yield* Outbound,
			agents = yield* AgentDrains,
			limits = yield* RateLimits,
			registry = yield* TurnHandlers,
			wake = yield* Wake;
		const config = yield* EnvoyConfig;
		const api = yield* envoys({
			...config,
			engine: { manifest, db, live: publisher },
			conversations,
			deliver: outbound.deliver,
			agents,
			limits,
			announce: wake.at
		});
		yield* registry.register('Envoy', api.drain);
		return api;
	})
);

export const EnvoyConfig = Context.Reference<Pick<EnvoysConfig, 'clock' | 'authorities'>>(
	'fuselage/EnvoyConfig',
	{ defaultValue: () => ({}) }
);
