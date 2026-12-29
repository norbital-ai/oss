// Syncs: a model's rows exchanged with another system through an integration instance. A remote sync's
// author writes at most two guest bodies — `read` (their rows → the model's) and `write` (one committed change → a call
// to them) — and the engine owns the rest in the tenant's own Postgres: the read run (`read.ts`: one act per page with
// its cursor, id map and `$version` guard in the same statement), the webhook inbox (`hint.ts`: verified deliveries
// stored once, then a debounced read), and the outbox (`write.ts`: queued in the statement that wrote the record,
// delivered FIFO per record with retries, dead letter, rollback on refusal). File syncs are `file.ts`'s.
//
// Every active connection of the integration reads independently and receives committed changes. The id map and
// outbox carry the connection per replica; an inbound change fans out to peers. Its own connection receives only a
// correction when an older uncertain outbound delivery could overwrite that inbound image.
import { Clock, Context, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { bindingsAt } from '../query/reader.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { WorkspaceNotices, type WorkspaceNoticesShape } from '../notifications/workspace.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { Drivers, Logs } from '../ports.ts';
import {
	Activation,
	Guest,
	Identity,
	Live,
	Manifest,
	Reads,
	RunHandlers,
	type RunHandler,
	Wake,
	Callables,
	type GuestShape,
	type IdentityShape,
	type LiveShape,
	type ReadsShape,
	type CallablesShape
} from '../services.ts';
import type { EngineManifest } from '../manifest.ts';
import type { SyncEntry } from '../../decl/model.ts';
import type { ConnectionStatus } from '../../decl/runtime/connection.ts';
import type { Json } from '../../decl/values.ts';
import type { WebhookDelivery } from '../../decl/runtime/integration.ts';
import type { CronEntry, WorkspaceFault } from '@norbital-ai/host-api';
import type { Bindings, EngineActor } from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { duration, iso } from '../runs/time.ts';
import {
	definitionOf,
	instancesOf,
	integrationBody,
	writeStatus
} from '../integrations/instances.ts';
import { makeRead } from './read.ts';
import { makeDeliver } from './write.ts';
import { SYNC_DELIVER } from './outbox.ts';
import { Chain } from '../write/sql.ts';
import { enqueueDrain } from '../runs/queue.ts';
import { deliverRun } from '../integrations/outbound.ts';
import { msg as messagePiece } from '../conversations/store.ts';
import { makeHint } from './hint.ts';
import { failedBackfills, makeBackfill, replayBackfills, SYNC_BACKFILL } from './backfill.ts';

/** A sync's failure, as its integration's: a system out of reach fails every feed of it, and is one problem. */
export const sync_fault = (
	{ definition }: Pick<RemoteSync, 'definition'>,
	run: string | null,
	error: string
): WorkspaceFault => ({ kind: 'integration', name: definition, run, error });

/** One remote sync of a model, as the engine runs it. */
export type RemoteSync = {
	/** `'<model>.sync.<sync>'`: its read run, the actor's `by.sync` and the state tables' `sync`. */
	readonly name: string;
	readonly model: string;
	readonly sync: string;
	/** The guest target of its bodies, `'<model>.<sync>'`. */
	readonly target: string;
	/** The integration definition it goes through (`with`). */
	readonly definition: string;
	readonly read: boolean;
	readonly write: boolean;
	/** The configuration field whose values partition its read (one cursor each). */
	readonly partitions: string | undefined;
	/** Outbound `sync.write` batch size (`1..500`, default `100`). */
	readonly batch: number;
	readonly entry: SyncEntry;
};
const EVERY = '15min';
const memo = new WeakMap<EngineManifest, ReadonlyMap<string, RemoteSync>>();
/** Every remote sync by its run name `'<model>.sync.<sync>'`. */
export const syncs_of = (m: EngineManifest): ReadonlyMap<string, RemoteSync> => {
	let x = memo.get(m);
	if (x === undefined) {
		x = new Map(
			Object.entries(m.exposures).flatMap(([model, c]) =>
				Object.entries(c.syncs ?? {}).flatMap(([sync, entry]): [string, RemoteSync][] => {
					if (entry.with === 'file') return [];
					const name = `${model}.sync.${sync}`;
					return [
						[
							name,
							{
								name,
								model,
								sync,
								target: `${model}.${sync}`,
								definition: entry.with,
								read: entry.read === true,
								write: entry.write === true,
								partitions: entry.partitions,
								batch: entry.batch ?? 100,
								entry
							}
						]
					];
				})
			)
		);
		memo.set(m, x);
	}
	return x;
};
const DIVISORS = { minute: [5, 6, 10, 12, 15, 20, 30], hour: [1, 2, 3, 4, 6, 8, 12] };
/**
 * `every` as the host's clock fires it: a cron. Minimum cadence is 5 minutes so idle databases can suspend.
 * An interval that does not divide the hour or the day runs at the largest one that does below it
 * (`'7min'` every 6 minutes, `'5h'` every 4 hours); whole days run from midnight.
 */
export const everyCron = (every: string): string => {
	const minutes = Math.max(5, Math.floor(Result.getOrThrow(duration(every)) / 60_000));
	if (minutes < 60) {
		const n = DIVISORS.minute.filter((d) => d <= minutes).at(-1) ?? 5;
		return `*/${n} * * * *`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		const n = DIVISORS.hour.filter((d) => d <= hours).at(-1) ?? 1;
		return n === 1 ? '0 * * * *' : `0 */${n} * * *`;
	}
	const days = Math.min(31, Math.floor(hours / 24));
	return days === 1 ? '0 0 * * *' : `0 0 */${days} * *`;
};
/** The integrations something reads through, in the order their syncs are declared. */
export const connections_read = (m: EngineManifest): readonly string[] => [
	...new Set([...syncs_of(m).values()].filter((s) => s.read).map((s) => s.definition))
];
/** The run of a connection's timer: it reads every sync through integration `definition`. */
export const sync_pass = (definition: string) => `sync.read.${definition}`;
/** One timer for each integration something reads through, fired by the host's clock in the workspace's zone as an automation's cron is. */
export const syncTriggers = (m: EngineManifest): readonly CronEntry[] =>
	connections_read(m).map((definition) => ({
		id: sync_pass(definition),
		cron: everyCron(definitionOf(m, definition)?.every ?? EVERY),
		zone: m.workspace.tz
	}));
/** A read's attempts, on its connection's timer or in a run of its own. */
export const READ_RETRY = { attempts: 3, backoff: '10s' } as const;

/** What a sync writes and reads as: the system actor of that sync on that instance (never sent back through it). */
export const syncActor = (s: RemoteSync, instance: string, run: string): EngineActor => ({
	kind: 'system',
	run,
	by: { sync: s.name, instance }
});

export { SyncHealth } from './health-schema.ts';
import { SyncHealth, SyncDeadLetter } from './health-schema.ts';
/**
 * Outbox ids a caller names, as keys: one that is not an outbox id's own text (`id::text`) matches no row, as it never
 * did, and the rest are looked up by key, never by a scan of the outbox.
 */
const byKey = (ids: string) =>
	`ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(${ids}::jsonb) x WHERE x ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')`;
export type SyncsShape = {
	/** A pushing driver's `invalidate` of sync `'<model>.<sync>'`: one read of that instance and partition, unless one is queued. */
	readonly invalidate: (
		instance: string,
		sync: string,
		partition: string
	) => Effect.Effect<void, EngineError>;
	/** A verified webhook delivery: stored once per read sync over the instance's definition, then one debounced read each. */
	readonly hint: (instance: string, delivery: WebhookDelivery) => Effect.Effect<void, EngineError>;
	readonly health: (instance: string) => Effect.Effect<SyncHealth, EngineError>;
	readonly replay: (
		instance: string,
		ids?: readonly string[]
	) => Effect.Effect<{ readonly replayed: number }, EngineError>;
	readonly dead_letters: (
		instance: string
	) => Effect.Effect<readonly SyncDeadLetter[], EngineError>;
	readonly retire: (
		instance: string,
		id: string | readonly string[],
		actor: string
	) => Effect.Effect<{ readonly retired: number }, EngineError>;
	/** The definition's `test` body for a paired instance: fails with the body's failure; no body passes. */
	readonly test: (instance: string) => Effect.Effect<void, EngineError>;
	/**
	 * One page of read rows (`$id`, `$version`, `$deleted` and fields) committed for `instance` as a read run commits
	 * one, without the read body; a refused page fails with the act's outcome as its cause.
	 */
	readonly page: (
		sync: string,
		instance: string,
		rows: readonly Json[]
	) => Effect.Effect<void, EngineError>;
};
export class Syncs extends Context.Service<Syncs, SyncsShape>()('fuselage/Syncs') {}

/** What the sync areas run against, built once per activation. */
export type SyncEngine = {
	readonly manifest: EngineManifest;
	readonly db: TenantDbShape;
	readonly act: CallablesShape['acts'];
	readonly read: ReadsShape['run'];
	readonly authority: IdentityShape['authority'];
	readonly bindings: () => Effect.Effect<Bindings>;
	readonly guest: GuestShape;
	readonly links: Drivers['Service'];
	readonly live: LiveShape;
	readonly crypto: SecureRandom.SecureRandom['Service'];
	readonly announce: (at: string) => Effect.Effect<void>;
	/** A patch onto the instance's `status` (its health), when it changed. */
	readonly status: (instance: string, patch: ConnectionStatus) => Effect.Effect<void, EngineError>;
	/** A write that failed for good, told to the workspace's people (a read's run tells its own). */
	readonly failed: WorkspaceNoticesShape['failed'];
	readonly log: Logs['Service']['write'];
	/** This environment's epoch: an outbox row of another (a fork, a restore) is never sent. */
	readonly epoch: string;
};

export const SyncsLive = Layer.effect(
	Syncs,
	Effect.gen(function* () {
		const manifest = yield* Manifest,
			db = yield* TenantDb,
			callables = yield* Callables,
			reads = yield* Reads,
			identity = yield* Identity,
			guest = yield* Guest,
			drivers = yield* Drivers,
			wake = yield* Wake,
			live = yield* Live,
			activation = yield* Activation,
			registry = yield* RunHandlers,
			notices = yield* WorkspaceNotices,
			logs = yield* Logs;
		const context = yield* Effect.context<TenantDb | Manifest | Live | Wake | Logs>();
		const e: SyncEngine = {
			manifest,
			db,
			act: callables.acts,
			read: reads.run,
			authority: identity.authority,
			bindings: () =>
				Clock.currentTimeMillis.pipe(Effect.map((ms) => bindingsAt(ms, manifest.workspace.tz))),
			guest,
			links: drivers,
			live,
			crypto: yield* SecureRandom.SecureRandom,
			announce: wake.at,
			status: (instance, patch) =>
				writeStatus(instance, patch).pipe(Effect.provideContext(context)),
			failed: notices.failed,
			log: logs.write,
			epoch: activation.epoch
		};
		const reading = makeRead(e),
			delivering = makeDeliver(e),
			backfilling = makeBackfill(e),
			hinting = makeHint(e);
		const inbound = [...syncs_of(manifest).values()].filter((s) => s.read),
			connections = connections_read(manifest);
		yield* registry.register(
			{
				...Object.fromEntries(
					inbound.map((s) => [
						s.name,
						(input: Json, run: Parameters<RunHandler>[1]) => reading.run(s, input, run)
					])
				),
				...Object.fromEntries(
					connections.map((definition) => [
						sync_pass(definition),
						(_input: Json, run: Parameters<RunHandler>[1]) => reading.pass(definition, run)
					])
				),
				[SYNC_DELIVER]: () => delivering.deliver,
				[SYNC_BACKFILL]: (input) => backfilling(input)
			},
			{
				...Object.fromEntries(
					[...inbound.map((s) => s.name), ...connections.map(sync_pass)].map((name) => [
						name,
						READ_RETRY
					])
				),
				[SYNC_BACKFILL]: { attempts: 3, backoff: '10s' }
			},
			Object.fromEntries(
				connections.map((definition) => [
					sync_pass(definition),
					(now: number) => reading.rests(definition, now)
				])
			),
			// a read's pages commit by compare-and-set on its cursor: entering a slot twice reads twice, never applies twice
			connections.map(sync_pass)
		);
		return {
			health: Effect.fn('Syncs.health')(function* (instance: string) {
				const ms = yield* Clock.currentTimeMillis,
					now = iso(ms);
				const c = new Chain(),
					selected = c.p(instance),
					at = c.p(now);
				const failed = c.cte('initialization_failures', failedBackfills(manifest, c, instance));
				const definitions = c.p(
					JSON.stringify(
						Object.entries(manifest.integrations).flatMap(([name, definition]) =>
							definition.webhook === undefined ? [] : [name]
						)
					)
				);
				// `Chain.sql` also answers its `guarded` count: the health is the one named column
				const [answer] = yield* db.rows(
					Schema.Struct({ health: SyncHealth }),
					c.sql(`(SELECT jsonb_build_object(
					'pending', (SELECT count(*)::int FROM sys_outbox WHERE instance = ${selected} AND status IN ('queued','sending')),
					'dead', (SELECT count(*)::int FROM sys_outbox WHERE instance = ${selected} AND status = 'dead'),
					'failed', (SELECT count(*)::int FROM sys_outbox WHERE instance = ${selected} AND status = 'failed'),
					'initialization', (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE jsonb_build_object(
						'failed', count(*)::int, 'message', (SELECT coalesce(error ->> 'message', error ->> 'code')
						FROM ${failed} ORDER BY finished_at DESC NULLS LAST, id LIMIT 1)) END FROM ${failed}),
					'last_read_at', max(last_read_at)::text, 'last_change_at', max(last_change_at)::text,
					'last_hint_at', greatest(max(last_hint_at), (SELECT max(received_at) FROM sys_inbox
						WHERE instance = ${selected} AND body ->> 'kind' = 'webhook'))::text,
					'lag_seconds', extract(epoch FROM (${at}::timestamptz - max(last_read_at)))::float,
					'webhooks_quiet', EXISTS (SELECT 1 FROM sys_integration i WHERE i.id = ${selected} AND i.integration IN
						(SELECT jsonb_array_elements_text(${definitions}::jsonb))) AND coalesce(max(last_change_at) > coalesce(
						greatest(max(last_hint_at), (SELECT max(received_at) FROM sys_inbox WHERE instance = ${selected}
						AND body ->> 'kind' = 'webhook')), min(started_at)) + interval '30 minutes', false)
				) FROM sys_sync WHERE instance = ${selected}) AS health`)
				);
				if (answer === undefined)
					return yield* FuselageError.make(
						'corrupt',
						'decode',
						'the sync health read returned no row'
					);
				const health = answer.health;
				// a read that found nothing commits nothing, so this generation's memory may be the newer
				const read = reading.lastReadOf(instance);
				return read > Date.parse(health.last_read_at ?? '1970-01-01')
					? { ...health, last_read_at: iso(read), lag_seconds: (ms - read) / 1000 }
					: health;
			}),
			dead_letters: (instance: string) =>
				db.rows(SyncDeadLetter, {
					text: `SELECT id::text, model, record, record_revision AS revision, op, at::text,
						error ->> 'message' AS message,
						CASE WHEN writer IS NULL AND preserve_local AND op='update'
						THEN min(seq) OVER (PARTITION BY sync, model, op, at, error, writer, preserve_local)::text END AS snapshot_group FROM sys_outbox
						WHERE instance = $1 AND status = 'dead' ORDER BY seq LIMIT 250`,
					params: [instance]
				}),
			retire: Effect.fn('Syncs.retire')(function* (
				instance: string,
				id: string | readonly string[],
				actor: string
			) {
				const now = iso(yield* Clock.currentTimeMillis),
					c = new Chain();
				capturePiece(
					c,
					'retired',
					'sys_outbox',
					`UPDATE sys_outbox SET status = 'skipped',
					error = coalesce(error, '{}'::jsonb) || jsonb_build_object('retired', jsonb_build_object(
						'at', ${c.p(now)}::text, 'by', ${c.p(actor)}::text))
					WHERE instance = ${c.p(instance)} AND id = ANY(${byKey(c.p(typeof id === 'string' ? [id] : id))}) AND status = 'dead'`,
					{ returning: 'sys_outbox.id, sys_outbox.key' }
				);
				c.cte(
					'sends_skipped',
					`SELECT * FROM ${messagePiece(
						c,
						`UPDATE sys_message SET status = 'skipped', error = 'The source write was retired.'
					WHERE meta ->> 'sync_write' IN (SELECT key FROM retired) AND status = 'queued'`,
						'sys_message.id'
					)}`
				);
				deliverRun(c, 'sends_skipped', now);
				// a later change of the record was waiting behind the retired write
				enqueueDrain(c, SYNC_DELIVER, c.p(now), 'EXISTS (SELECT 1 FROM retired)');
				const answer = yield* nativeCommit(
					db.write,
					live.publish,
					c,
					Schema.Struct({ ...CapturedResult.fields, retired: Schema.Number }),
					'(SELECT count(*)::int FROM retired) AS retired'
				);
				if (answer.retired > 0) yield* wake.at(now);
				return { retired: answer.retired };
			}),
			replay: Effect.fn('Syncs.replay')(function* (instance: string, ids?: readonly string[]) {
				const now = iso(yield* Clock.currentTimeMillis),
					c = new Chain();
				capturePiece(
					c,
					'replayed',
					'sys_outbox',
					`UPDATE sys_outbox SET status = 'sending', attempts = 0,
					claimed_at = ${c.p(now)}::timestamptz - interval '6 minutes', next_attempt_at = ${c.p(now)}::timestamptz,
					error = CASE WHEN error ->> 'code' = 'identity_conflict' THEN error ELSE NULL END
					WHERE instance = ${c.p(instance)} AND status = 'dead'
					${ids === undefined ? '' : `AND id = ANY(${byKey(c.p(ids))})`}`
				);
				enqueueDrain(c, SYNC_DELIVER, c.p(now), 'EXISTS (SELECT 1 FROM replayed)');
				const initialized = ids === undefined ? replayBackfills(manifest, c, instance, now) : null;
				const answer = yield* nativeCommit(
					db.write,
					live.publish,
					c,
					Schema.Struct({ ...CapturedResult.fields, replayed: Schema.Number }),
					`((SELECT count(*)::int FROM replayed) + ${initialized === null ? '0' : `(SELECT count(*)::int FROM ${initialized})`}) AS replayed`
				);
				if (answer.replayed > 0) {
					yield* wake.at(now);
				}
				return { replayed: answer.replayed };
			}),
			invalidate: reading.invalidate,
			page: reading.page,
			hint: hinting.hint,
			test: Effect.fn('Syncs.test')(function* (instance: string) {
				const [inst] = yield* instancesOf(manifest, db, { ids: [instance] });
				if (inst === undefined)
					return yield* Effect.fail(
						FuselageError.make('not_found', 'decode', `No integration instance '${instance}'.`)
					);
				if (manifest.integrations[inst.integration]?.test !== true) return;
				const id = yield* e.crypto.uuidV7();
				yield* integrationBody(e, {
					id,
					actor: { kind: 'system', run: id, by: { platform: `${inst.integration}.test` } },
					kind: 'integration',
					target: `integration_definition.${inst.integration}.bodies.test`,
					args: [{ $ctx: true }],
					instance,
					configuration: inst.configuration,
					held: { ...inst, active: true }
				});
			})
		};
	})
);

export { syncState } from './write.ts';
