// Envoys: runtime `sys_envoy` admission, turn execution, and live reply shipping.
// Channel buffering, Envoy binding resolution, and System 1 filtering belong to `ChannelTriage`
// (`conversations/triage.ts`), which calls `admitMessages` with settled live inbound rows.
// Admission enforces audience (`private` vs `public` via registered handles in `senders.ts`),
// fixed notices (`envoys.unrecognised`, `envoys.rate_limited`), rate limits (`envoys.receive`
// per sender/subject and `agent` desk-wide), and promotes admitted rows into the agent transcript.
import { sql } from '../db/sql.ts';
import { Clock, Context, Effect, FiberSet, Layer, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { charges_for, RateWindows } from '../access/rate.ts';
import { AGENT_LIMITS, AgentDrains, type As } from '../agent/index.ts';
import { TURN_RUN } from '../agent/turns.ts';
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
import { BoltError } from '../../protocol/errors.ts';
import type { AgentEngine } from '../agent/index.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import type { EngineError } from '../errors.ts';
import { TurnHandlers } from '../agent/turns.ts';
import { Authorities } from '../identity/actor.ts';
import { conversationOf, definitionOf } from '../integrations/instances.ts';
import type { EnvoySpec } from './spec.ts';
import { DELIVER, EPOCH } from '../integrations/outbound.ts';
import { Chain } from '../write/sql.ts';
import { enqueue, next_due } from '../runs/queue.ts';
import { canonicalHandle, memberByHandle } from './senders.ts';

export type EnvoysConfig = {
	engine: Pick<AgentEngine, 'manifest' | 'db' | 'live'>;
	conversations: Pick<ConversationsShape, 'send'>;
	/** The outbound area's delivery (`integrations.deliver`): shipped replies leave at once. */
	deliver: Effect.Effect<unknown, EngineError>;
	agents: AgentDrains['Service'];
	authorities?: Authorities;
	clock?: Effect.Effect<string>;
	announce: (at: string) => Effect.Effect<void>;
	/** The name a notice uses for this workspace. */
	workspace?: string;
};

/** Fixed, recorded replies; internal text never reaches a sender. */
export const NOTICES = {
	rate_limited:
		'You are sending messages faster than I can answer. Please wait a moment and send your message again.',
	unrecognised: (account: string, workspace: string) =>
		`This ${account} account is not recognised by ${workspace}. Ask an administrator to add it to your profile.`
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
	const windows = new RateWindows();
	/** One limited-message notice per sender per window, so a flood is never answered by a flood. */
	const warned = new Set<string>();
	const inflight = yield* FiberSet.make<unknown, EngineError>();

	/**
	 * Every limit is the envoy's own: `envoys.*` per sender and per subject, and the default `agent` limit keyed by the
	 * envoy, so a desk's turns share one budget whoever sends. A member's policies never add limits.
	 */
	const charge = Effect.fn('Envoys.charge')(function* (
		batch: EnvoyBatch,
		row: EnvoyBatchRow,
		key: 'envoys.receive' | 'envoys.unrecognised',
		turn: boolean = false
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
				BoltError.make(
					'stale',
					'admission',
					`'${batch.instance}' no longer serves the envoy ${batch.envoy}`
				)
			);
		return windows.charge(
			[
				...charges_for(desk, [key], {
					sender: canonicalHandle(batch.handle, row.sender),
					subject: batch.envoy
				}),
				...(turn ? charges_for(desk, ['agent'], { actor: batch.envoy }) : [])
			],
			Date.parse(yield* clock)
		);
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

	/** A notice only the sender should read (not recognised): their own DM, never the group that mentioned the envoy. */
	const tell = (batch: EnvoyBatch, row: EnvoyBatchRow, text: string) =>
		batch.group && !batch.email
			? cfg.conversations.send(batch.instance, { to: row.sender, text }, { kind: 'dm' })
			: notify(batch, row, text);

	const mark = (rowId: string, set: string, ...params: Json[]) => {
		const chain = new Chain();
		chain.params.push(rowId, ...params);
		messagePiece(chain, `UPDATE sys_message SET ${set} WHERE id = $1`, 'id');
		return nativeCommit(db.write, cfg.engine.live.publish, chain, CapturedResult);
	};

	const subject = Effect.fn('Envoys.subject')(function* (
		batch: EnvoyBatch,
		spec: EnvoySpec,
		row: EnvoyBatchRow
	) {
		const found = row.proven ? yield* memberByHandle(db, batch.handle, row.sender) : null;
		const member =
			found !== null && (yield* authorities.member(db, cfg.engine.live.publish, found)) !== null
				? found
				: null;
		if (member === null && spec.audience !== 'public') return null;
		return {
			envoy: {
				name: batch.envoy,
				instance: batch.instance,
				sender: row.sender,
				member,
				dm: !batch.group
			}
		} satisfies As;
	});

	/**
	 * Admits a settled batch of live inbound messages into an envoy's conversation.
	 * Audience and rate limits run per row; admitted rows promote together into one atomic commit with
	 * the conversation's `agent.turn` backstop run.
	 */
	const admitMessages = Effect.fn('Envoys.admitMessages')(function* (batch: EnvoyBatch) {
		const outcomes: EnvoyOutcome[] = [];
		const admitted: { readonly id: string; readonly as: As }[] = [];
		for (const row of batch.rows) {
			const as = yield* subject(batch, batch.spec, row);
			if (as === null && !row.addressed) {
				yield* mark(row.id, 'state = NULL, addressed = false');
				outcomes.push('ambient');
				continue;
			}
			if (as === null) {
				yield* mark(row.id, `state = NULL, addressed = true, refused = 'unregistered'`);
				if (
					canonicalHandle(batch.handle, row.sender) !== '' &&
					(yield* charge(batch, row, 'envoys.unrecognised')).ok
				)
					yield* tell(
						batch,
						row,
						NOTICES.unrecognised(batch.label, cfg.workspace ?? 'this workspace')
					);
				outcomes.push('unregistered');
				continue;
			}
			const bounded = yield* charge(batch, row, 'envoys.receive', true);
			if (!bounded.ok && !row.addressed) {
				yield* mark(row.id, 'state = NULL, addressed = false');
				outcomes.push('ambient');
				continue;
			}
			if (!bounded.ok) {
				yield* mark(row.id, `state = NULL, addressed = true, refused = 'rate_limited'`);
				const key = `${batch.envoy}\u0000${row.sender}\u0000${Math.floor(Date.parse(yield* clock) / 1000) + bounded.retryAfter}`;
				if (!warned.has(key)) {
					warned.add(key);
					yield* notify(batch, row, NOTICES.rate_limited);
				}
				outcomes.push('rate_limited');
				continue;
			}
			admitted.push({ id: row.id, as });
			outcomes.push('queued');
		}
		if (admitted.length === 0) return { queued: false, outcomes };
		const now = yield* clock;
		const due = new Date(Date.parse(now) + AGENT_LIMITS.leaseMs).toISOString();
		const chain = new Chain();
		const entries = admitted.map((entry) => ({ id: entry.id, as: entry.as }));
		const source = messagePiece(
			chain,
			`UPDATE sys_message m SET addressed = true, refused = NULL, role = 'user', state = 'queued', mode = 'agent',
			 "as" = v.as, content = jsonb_build_object('text', coalesce(m.text, '')), author = coalesce(m.sender_name, m.sender)
			 FROM (SELECT e->>'id' AS id, e->'as' AS "as" FROM jsonb_array_elements(${chain.p(entries)}::jsonb) e) v
			 WHERE m.id = v.id AND m.role IS NULL AND m.deleted_at IS NULL`,
			'm.id'
		);
		enqueue(chain, {
			select: `SELECT '${TURN_RUN}'::text AS automation, jsonb_build_object('conversation', ${chain.p(batch.conversation)}::text) AS input,
			 ${chain.p(due)}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth WHERE EXISTS (SELECT 1 FROM ${source})
			 AND NOT EXISTS (SELECT 1 FROM sys_run WHERE automation = '${TURN_RUN}' AND state = 'queued' AND input->>'conversation' = ${chain.p(batch.conversation)})`
		});
		const result = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			chain,
			Schema.Struct({ ...CapturedResult.fields, due: Schema.NullOr(Schema.String) }),
			`${next_due(chain)}::text AS due`
		);
		if (result.due !== null) yield* cfg.announce(result.due);
		return { queued: true, outcomes };
	});

	const track = (work: Effect.Effect<unknown, EngineError>) =>
		FiberSet.run(inflight, work.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)).pipe(
			Effect.asVoid
		);

	const drain = Effect.fn('Envoys.drain')(function* (conversation: string) {
		const r = yield* cfg.agents.drain(conversation, { onWrite: live(conversation) });
		return { ran: r.ran, sent: yield* ship(conversation) };
	});

	const kick = (conversation: string) => track(drain(conversation));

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
			return yield* BoltError.make('corrupt', 'decode', 'The envoy shipping query returned no result.');
		const raw = res.rows[0];
		if (raw === undefined) return 0;
		const conv = yield* Schema.decodeUnknownEffect(ShippingRow)(raw).pipe(
			Effect.mapError((error) => BoltError.make('corrupt', 'decode', error.message, error))
		);
		const def = definitionOf(m, conv.definition);
		if (def === undefined) return 0;
		const email = conversationOf(def)?.kind === 'email',
			last = conv.last;
		if (email && conv.thread === null)
			return yield* BoltError.make('corrupt', 'deliver', 'The email conversation has no provider thread.');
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
			Schema.Struct({ ...CapturedResult.fields, n: Schema.Number, due: Schema.NullOr(Schema.String) }),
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
			registry = yield* TurnHandlers,
			wake = yield* Wake;
		const config = yield* EnvoyConfig;
		const api = yield* envoys({
			...config,
			engine: { manifest, db, live: publisher },
			conversations,
			deliver: outbound.deliver,
			agents,
			announce: wake.at
		});
		yield* registry.register('Envoy', api.drain);
		return api;
	})
);

export const EnvoyConfig = Context.Reference<
	Pick<EnvoysConfig, 'workspace' | 'clock' | 'authorities'>
>('bolt/EnvoyConfig', { defaultValue: () => ({}) });
