// The workspace the benchmark measures: one generation's engine, shell and HTTP routes in this process, over PGlite, ports
// that answer nothing and a clock the run moves.
import { randomBytes, randomUUID } from 'node:crypto';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import { Clock, Context, Duration, Effect, type Fiber, Layer, Option, Schema } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/http';
import { off } from '@norbital-ai/host-api';
import { images_port, keys_port, node_guests } from '@norbital-ai/host-api/node';
import { memory_audit } from '../../fuselage-cli/src/test/audit.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import type { Json } from '../src/decl/values.ts';
import { compile_authority, type Holder } from '../src/engine/access/authority.ts';
import { RateWindows } from '../src/engine/access/rate.ts';
import { audit_from_abi } from '../src/engine/audit.ts';
import type { Authority } from '../src/engine/contracts.ts';
import { TenantDb, type TenantDbShape } from '../src/engine/db/tenant-db.ts';
import { EngineLive } from '../src/engine/host.ts';
import { lazyKeys, make_identity_host } from '../src/engine/identity/session.ts';
import { layered, type EngineManifest } from '../src/engine/manifest.ts';
import {
	Ai,
	Browser,
	Convert,
	DeadlinePort,
	Drivers,
	Files,
	Geo,
	GuestIsolates,
	Http,
	Images,
	Keys,
	Logs,
	Render,
	Transport,
	WebRead
} from '../src/engine/ports.ts';
import { triggers_of } from '../src/engine/runs/queue.ts';
import { Activation, HostIdentity, Live } from '../src/engine/services.ts';
import { FuselageHost, FuselageHostLive } from '../src/protocol/host.ts';
import { SessionAuthority } from '../src/protocol/http.ts';
import { ActReply, QReply } from '../src/protocol/schema.ts';
import { HEADERS, PATHS } from '../src/protocol/wire.ts';
import { ShellConfig, ShellRoutes, Turnstile } from '../src/shell/host.ts';
import { refused, refused_files } from '../tests/support/refused.ts';

const URL_OF = 'http://localhost';
/** Names the caller a request is made as (`as`). */
const CALLER = 'bench-caller';

/** The engine's time: it stands still until `advance`, which wakes what slept until then. */
const virtual_clock = (start: string) => {
	let now = Date.parse(start);
	const wall = Context.get(Context.empty(), Clock.Clock);
	const sleepers = new Set<{ readonly at: number; readonly wake: () => void }>();
	// fibers a step woke that have neither slept again nor ended
	const woken = new Set<Fiber.Fiber<unknown, unknown>>(),
		observed = new WeakSet<Fiber.Fiber<unknown, unknown>>();
	const clock: Clock.Clock = {
		monotonicTimeNanosUnsafe: () => wall.monotonicTimeNanosUnsafe(),
		monotonicTimeNanos: wall.monotonicTimeNanos,
		currentTimeMillisUnsafe: () => now,
		currentTimeMillis: Effect.sync(() => now),
		currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
		currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
		sleep: (duration) => {
			const ms = Duration.toMillis(duration);
			if (ms <= 0) return Effect.yieldNow;
			return Effect.withFiber((fiber) => {
				woken.delete(fiber);
				return Effect.callback<void>((resume) => {
					const sleeper = {
						at: now + ms,
						wake: () => {
							woken.add(fiber);
							if (!observed.has(fiber)) {
								observed.add(fiber);
								fiber.addObserver(() => woken.delete(fiber));
							}
							resume(Effect.void);
						}
					};
					sleepers.add(sleeper);
					return Effect.sync(() => sleepers.delete(sleeper));
				});
			});
		}
	};
	return {
		clock,
		advance: (ms: number) => {
			now += ms;
			for (const sleeper of [...sleepers].toSorted((a, b) => a.at - b.at))
				if (sleeper.at <= now) {
					sleepers.delete(sleeper);
					sleeper.wake();
				}
		},
		/** Everything a step woke has slept again or ended. */
		quiet: Effect.callback<void>((resume) => {
			const settle = () => (woken.size > 0 ? setImmediate(settle) : resume(Effect.void));
			settle();
		})
	};
};

/** The engine's host: no facility answers, the audit trail is held in memory, and no deadline is ever called. */
const ports = () =>
	Layer.mergeAll(
		audit_from_abi(memory_audit().port),
		Logs.fromAbi({ write: () => {}, query: async () => [] }),
		Files.fromAbi(refused_files),
		Ai.fromAbi({ system1: off, system2: off, embed: off }),
		Keys.fromAbi(keys_port(randomBytes(32))),
		Http.fromAbi(off),
		Turnstile.fromAbi(off),
		Transport.fromAbi({ Mail: { send: refused('email') }, Sms: off, Push: off }),
		GuestIsolates.fromAbi(node_guests({})),
		Drivers.fromAbi(off),
		Images.fromAbi(images_port),
		Convert.fromAbi(off),
		Render.fromAbi(off),
		WebRead.fromAbi(off),
		Browser.fromAbi(off),
		Geo.fromAbi(off),
		Layer.succeed(DeadlinePort, {
			announce: () => Effect.void,
			settle: () => Effect.void,
			teardown: () => Effect.void
		})
	).pipe(Layer.provideMerge(Layer.mergeAll(BunFileSystem.layer, BunPath.layer, BunCrypto.layer)));

/** `manifest` served over the database `measured` makes of a fresh one. */
export const serve = Effect.fnUntraced(function* (
	manifest: EngineManifest,
	measured: (db: TenantDbShape) => TenantDbShape
) {
	const m = layered(manifest),
		time = virtual_clock('2026-09-25T10:00:00.000Z');
	const stored = Context.get(yield* Layer.build(TestDb.layer(m)), TenantDb),
		db = measured(stored);
	const callers = new Map<string, Authority>();
	const context = yield* Layer.build(
		FuselageHostLive.pipe(
			Layer.provideMerge(
				Layer.succeed(SessionAuthority, {
					of: (request) =>
						Effect.sync(() => Option.fromUndefinedOr(callers.get(request.headers[CALLER] ?? '')))
				})
			),
			Layer.provideMerge(ShellRoutes),
			Layer.provideMerge(
				Layer.succeed(ShellConfig, {
					public_url: URL_OF,
					workspace: () => ({ name: 'Bench', handle: 'bench' })
				})
			),
			Layer.provideMerge(EngineLive(m)),
			Layer.provideMerge(
				Layer.effect(
					HostIdentity,
					make_identity_host({
						db,
						now: Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms)),
						windows: new RateWindows(),
						keys: lazyKeys(db),
						public_url: URL_OF,
						locale: m.workspace.locale,
						writes: triggers_of(m).writes
					})
				)
			),
			Layer.provideMerge(
				Layer.mergeAll(
					ports(),
					Layer.succeed(TenantDb, db),
					Layer.succeed(Clock.Clock, time.clock),
					Layer.succeed(Activation, {
						scope: 'bench',
						epoch: '',
						release: 'bench',
						public_url: URL_OF,
						guest: Option.none()
					})
				)
			)
		)
	);
	const host = Context.get(context, FuselageHost);
	/** A member under `policies` (an administrator holds none), written past the generation, and what they send its routes. */
	const as = Effect.fnUntraced(function* (policies: readonly string[], admin: boolean) {
		const id = randomUUID();
		yield* stored.write({
			text: `INSERT INTO sys_user (id, name, kind, admin) VALUES ($1, $1, 'staff', $2)`,
			params: [id, admin]
		});
		const holder: Holder = {
			actor: {
				kind: 'member',
				id,
				email: null,
				phone: null,
				external: false,
				teams: [],
				team_path: [],
				admin,
				party: null
			},
			policies,
			admin,
			teamTree: [],
			personalMcp: false
		};
		const authority = yield* compile_authority(m, holder, `bench:${id}`);
		callers.set(id, authority);
		const post = <A>(path: string, reply: Schema.Decoder<A>, body: Json) =>
			Effect.gen(function* () {
				const answered = yield* host.handle(
					HttpServerRequest.fromWeb(
						new Request(`${URL_OF}${path}`, {
							method: 'POST',
							headers: {
								'content-type': 'application/json',
								[CALLER]: id,
								[HEADERS.key]: randomUUID()
							},
							body: JSON.stringify(body)
						})
					)
				);
				if (Option.isNone(answered)) return yield* Effect.die(new Error(`${path} is no route`));
				const response = HttpServerResponse.toWeb(answered.value, { context });
				const json = yield* Effect.promise((): Promise<unknown> => response.json());
				return yield* Effect.orDie(Schema.decodeUnknownEffect(reply)(json));
			}).pipe(Effect.provide(context));
		return {
			authority,
			/** A page's reads, as `view` lowers them. */
			query: (request: Json) => post(PATHS.q, QReply, { reads: [{ m: 'view', a: [request] }] }),
			/** Writes by callable; any outcome but a commit is a defect of the run. */
			act: (acts: Json) =>
				Effect.gen(function* () {
					const { outcome } = yield* post(PATHS.act, ActReply, {
						acts,
						issued_at: new Date(time.clock.currentTimeMillisUnsafe()).toISOString()
					});
					return outcome.kind === 'committed'
						? outcome
						: yield* Effect.die(new Error(`the write answered ${JSON.stringify(outcome)}`));
				})
		};
	});
	return { live: Context.get(context, Live), as, advance: time.advance, quiet: time.quiet };
});
