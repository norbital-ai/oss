import {
	Clock,
	Effect,
	Exit,
	FiberSet,
	Latch,
	Option,
	Predicate,
	PubSub,
	RcMap,
	Result,
	Schedule,
	Schema,
	Scope,
	Semaphore,
	Stream
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { bindingsAt } from '../query/reader.ts';
import { driver_name, driver_of, type IntegrationSpec } from '../../decl/runtime/integration.ts';
import type { ConnectionStatus } from '../../decl/runtime/connection.ts';
import { Instant, type Json } from '../../decl/values.ts';
import { under } from '../../protocol/wire.ts';
import {
	FacilityFailure,
	Fenced,
	ImportStart,
	ImportStartInput,
	type InstanceStatus,
	type LinkStatus,
	LinkStatus as LinkStatusSchema,
	OAUTH_CALLBACK,
	type OAuthClient,
	type OAuthVendor,
	type Pairing,
	Port,
	type PortFailure,
	type Provider,
	type ProviderChoice,
	SendRefused,
	type TcpPort,
	Unavailable
} from '@norbital-ai/host-api';
import { resolveImportStart } from './import-start.ts';
import type { InstanceMessage, IntegrationOffer } from '../../protocol/schema.ts';
import { readInstanceMessages } from '../conversations/history.ts';
import { LIMITS, type Authority } from '../contracts.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { is_transient, type EngineError } from '../errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { keyedSerial } from '../keyed-serial.ts';
import { madeByConnection } from '../log.ts';
import { Drivers, Logs } from '../ports.ts';
import {
	Conversations,
	Guest,
	Live,
	Manifest,
	Outbound,
	Reads,
	Wake,
	Callables,
	Identity
} from '../services.ts';
import { inbound } from './inbound.ts';
import { mayUpdate } from '../write/act.ts';
import { canonical } from '@norbital-ai/store';
import type { Credentials, InstanceRow } from './credentials.ts';
import { oauth_client_of } from './driver.ts';
import { LINK_DOWN, linkCalls, linkFailure, type LinkCalls } from './abi.ts';
import { conversational, definitionOf, integrationChoices, writeStatus } from './instances.ts';
import {
	importVerdict,
	keepsCredentials,
	movedLife,
	openedLife,
	pairsInPlace,
	reconciles,
	reconcilingLife,
	replacedLife,
	reportedLife,
	resumedLife,
	retiredLife,
	writeEpoch,
	writtenLife,
	type LinkLife
} from './links.kernel.ts';
import { same_secret } from '../crypto.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { Syncs, syncs_of } from '../sync/index.ts';
import { cappedBody, Replays, UNSTAMPED, verifiedWebhook } from './webhook.ts';
import {
	holdingSql,
	instancesSql,
	ownerSql,
	reconciledSql,
	reconcilingSql,
	rowSql,
	seenThreadsSql,
	storedThreadsSql
} from './links.sql.ts';

export const HOOKS = '/hooks/integration/';
export const webhook_url = (public_url: string, instance: string): string =>
	under(public_url, `${HOOKS}${encodeURIComponent(instance)}`);
export type LinkAdmission =
	| TenantDb
	| Manifest
	| Conversations
	| Outbound
	| Syncs
	| Live
	| Wake
	| Reads
	| Callables
	| Guest
	| Identity
	| WorkspaceNotices
	| Logs;
export type LinksHost = {
	readonly providers: readonly Provider[];
	/** A link's own work on the workspace (an ingest, a status), outside the compute envelope. */
	readonly enter: <A, E>(
		work: Effect.Effect<A, E, LinkAdmission>
	) => Effect.Effect<A, E | EngineError>;
	/** A guest body (a custom conversation's webhook, a test send), admitted under the compute envelope. */
	readonly admit: <A, E>(
		work: Effect.Effect<A, E, LinkAdmission>
	) => Effect.Effect<A, E | EngineError>;
	readonly credentials: Credentials;
	readonly public_url: string;
	/** Optional host-shared OAuth callback for multi-tenant subdomain hosts (`<platformOrigin>/hooks/oauth/callback`). */
	readonly oauth_callback?: { readonly url: string; readonly tenant: string } | undefined;
	readonly secrets?: Readonly<Record<string, string>> | undefined;
	/** The host's own OAuth clients, used where a definition sets none of its own (a tenant need not register an app). */
	readonly oauth?: Partial<Record<OAuthVendor, OAuthClient>> | undefined;
	readonly fetch?: typeof fetch | undefined;
	readonly tcp: TcpPort;
	readonly log?: ((line: string) => void) | undefined;
};
type LinkError = EngineError | PortFailure | SendRefused;
export type LinkManager = {
	readonly port: Drivers['Service'];
	readonly resume: Effect.Effect<void, LinkError>;
	readonly state: (instance: string) => Effect.Effect<InstanceStatus | undefined, LinkError>;
	/** Every definition with the providers this host offers for it, personal and workspace. */
	readonly offers: Effect.Effect<readonly IntegrationOffer[], LinkError>;
	/** All instances when omitted; the HTTP batch route applies the viewer's authority to every status. */
	readonly watch: (instance?: string) => Stream.Stream<InstanceStatus, LinkError>;
	readonly pair: (
		instance: string,
		input: Json,
		authority?: Authority
	) => Effect.Effect<void, LinkError>;
	readonly import_start: (
		instance: string,
		input: ImportStartInput,
		authority: Authority
	) => Effect.Effect<void, LinkError>;
	readonly unpair: (instance: string) => Effect.Effect<void, LinkError>;
	readonly test: (instance: string, input: Json) => Effect.Effect<void, LinkError>;
	readonly discover: (
		instance: string
	) => Effect.Effect<readonly { readonly id: string; readonly label: string }[], LinkError>;
	/** Known groups/channels and recent DMs on a conversation instance (live provider discovery + observed threads). */
	readonly threads: (instance: string) => Effect.Effect<
		{
			readonly groups: readonly {
				readonly id: string;
				readonly label: string;
				readonly last_at?: string;
			}[];
			readonly dms: readonly {
				readonly id: string;
				readonly handle: string;
				readonly label: string;
				readonly last_at?: string;
			}[];
		},
		LinkError
	>;
	/** Newest-first message & delivery history for a conversation instance (authorized via `may`). */
	readonly messages: (
		instance: string,
		before?: string
	) => Effect.Effect<readonly InstanceMessage[], LinkError>;
	readonly may: (
		authority: Authority,
		instance: string
	) => Effect.Effect<boolean | null, LinkError>;
	readonly webhook: (instance: string, request: Request) => Effect.Effect<Response, LinkError>;
	readonly callback: (request: Request) => Effect.Effect<Response, LinkError>;
	/** Same-origin OAuth state-binding `Set-Cookie` header for a pairing response, or `null` when cross-origin or non-OAuth. */
	readonly oauth_cookie?: (pairing: Pairing | null) => string | null;
	readonly close: Effect.Effect<void>;
};
const PROVIDER = 'provider';
/** Whether the row keeps a link's state: not while it is opening, pairing or coming back. */
const isDurable = (
	status: LinkStatus
): status is Extract<LinkStatus, { readonly state: 'connected' | 'unpaired' | 'error' }> =>
	status.state === 'connected' || status.state === 'unpaired' || status.state === 'error';
const REPLACED =
	'Another host opened this account, so this link stopped. Pair it again here to take it back.';
const fenced = (instance: string) => new Fenced({ instance, message: REPLACED });
const sourceChanged = () =>
	FuselageError.make(
		'source_changed',
		'admission',
		'The import start changed; reopen the link before importing.'
	);
const EXPIRED = 'This sign-in is unknown or has expired; start it again.';
const TEST_TEXT = 'Norbital test message: this integration is connected.';
const DAY = 86_400_000;
/** The least time between two reconciles of a link, however often it reconnects. */
const RECONCILE_GAP_MS = 3_600_000;
const isDatabase = (definition: IntegrationSpec) => driver_name(definition) === 'sqlserver';
const isRequest = (definition: IntegrationSpec) => driver_of(definition).request !== undefined;
const unavailable = (reason: string) => FuselageError.make('unavailable', 'facility', reason);
const gone = (instance: string) =>
	FuselageError.make('not_found', 'facility', `no integration instance '${instance}'`);
const RowSchema = Schema.Struct({
	integration: Schema.String,
	owner: Schema.NullOr(Schema.String),
	active: Schema.Boolean,
	status: Schema.Json,
	stored: Schema.Boolean,
	import_start: Schema.NullOr(ImportStart)
});
type Row = {
	integration: string;
	definition: IntegrationSpec;
	personal: boolean;
	active: boolean;
	status: Json;
	stored: boolean;
	import_start: ImportStart | null;
};
/** One link, open or opening. There is one of it: what an event changes, every callback the provider holds reads. */
type Held = {
	instance: string;
	integration: string;
	definition: IntegrationSpec;
	personal: boolean;
	import_start: ImportStart | null;
	provider: Provider;
	request: boolean;
	life: LinkLife;
	/** One credential write at a time: the next goes out under the epoch this one leaves. */
	readonly writes: Semaphore.Semaphore;
	values: Map<string, Json>;
	calls: LinkCalls;
	status: LinkStatus;
	since: string;
	pairing: Pairing | null;
	written: string | null;
	/** Open from each connect until a reconcile takes it. */
	readonly connects: Latch.Latch;
	stop?: Effect.Effect<void, PortFailure> | undefined;
};
type HeldState = Omit<Held, 'calls'>;
type Opened = {
	epoch: string | null;
	row: InstanceRow;
	values: ReadonlyMap<string, Json>;
	definition: IntegrationSpec;
};
const wipe = (names: Iterable<string>) =>
	new Map([...names].map((name): [string, null] => [name, null]));

export const integration_links = (
	h: LinksHost
): Effect.Effect<LinkManager, never, Scope.Scope | SecureRandom.SecureRandom> =>
	Effect.gen(function* () {
		const crypto = yield* SecureRandom.SecureRandom;
		const newId = crypto.uuidV7();
		const f = h.fetch ?? fetch;
		const callbackUrl = new URL(h.oauth_callback?.url ?? under(h.public_url, OAUTH_CALLBACK));
		// Bind OAuth `state` in an HttpOnly SameSite=Lax cookie whenever the callback shares the workspace origin.
		// Multi-tenant hosts serving `/hooks/oauth/callback` on a separate platform origin cannot receive workspace cookies
		// without a host-side callback-origin `/start` bounce, so enforcement applies strictly to same-origin callbacks.
		const sameOriginCallback = callbackUrl.origin === new URL(h.public_url).origin;
		const oauthCookieName =
			callbackUrl.protocol === 'https:' ? '__Secure-fuselage-oauth' : 'fuselage-oauth';
		const formatOAuthCookie = (value: string, maxAge: number): string =>
			`${oauthCookieName}=${encodeURIComponent(value)}; Path=${callbackUrl.pathname}; HttpOnly; SameSite=Lax${callbackUrl.protocol === 'https:' ? '; Secure' : ''}; Max-Age=${maxAge}`;
		const readOAuthCookie = (request: Request): string | null => {
			const raw = request.headers.get('cookie');
			if (raw === null) return null;
			let found: string | null = null;
			for (const part of raw.split(';')) {
				const eq = part.indexOf('=');
				if (eq < 0 || part.slice(0, eq).trim() !== oauthCookieName) continue;
				if (found !== null) return null;
				try {
					found = decodeURIComponent(part.slice(eq + 1).trim());
				} catch {
					return null;
				}
			}
			return found;
		};
		const callbacks = yield* FiberSet.make<unknown, LinkError>();
		// one instant of the day per manager: a workspace's links reconcile in one wake, and workspaces spread out
		const reconcileAt = Math.floor(Math.random() * DAY);
		const events = yield* Effect.acquireRelease(
			PubSub.unbounded<InstanceStatus>(),
			PubSub.shutdown
		);
		const live = new Map<string, Held>();
		const leases = new Map<string, Scope.Closeable>();
		const locks = yield* keyedSerial();
		const selected = new Map<string, { provider: Provider; opened: Opened }>();
		let stopped = false,
			watchers = 0;
		const logged = <A, E>(effect: Effect.Effect<A, E>) =>
			effect.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
		const serial = <A, E>(
			instance: string,
			work: Effect.Effect<A, E>
		): Effect.Effect<A, E | FuselageError> =>
			locks.serial(instance)(
				Effect.suspend((): Effect.Effect<A, E | FuselageError> =>
					stopped ? Effect.fail(unavailable('the integration links are closed')) : work
				)
			);
		const choices = (definition: IntegrationSpec, personal: boolean) =>
			h.providers.filter(
				(provider) =>
					provider.driver === driver_name(definition) && (!personal || provider.personal === true)
			);
		const pick = (definition: IntegrationSpec, stored: Json | undefined, personal: boolean) => {
			const providers = choices(definition, personal);
			return stored === undefined
				? providers.length === 1
					? providers[0]
					: undefined
				: providers.find((provider) => provider.id === stored);
		};
		/** The providers an instance of `definition` is offered, each saying whether this host can sign it in. */
		const offered = (definition: IntegrationSpec, personal: boolean) =>
			choices(definition, personal).map((provider): ProviderChoice => ({
				id: provider.id,
				...(provider.name === undefined ? {} : { name: provider.name }),
				...(provider.description === undefined ? {} : { description: provider.description }),
				...(provider.icon === undefined ? {} : { icon: provider.icon }),
				...(provider.import_start === undefined ? {} : { import_start: provider.import_start }),
				...(provider.describe?.({ personal, definition }) ?? {
					label: provider.label,
					setup: provider.setup
				}),
				...(provider.oauth === undefined ||
				oauth_client_of(definition, h.secrets, h.oauth, provider.oauth) !== undefined
					? {}
					: { available: false })
			}));
		const row = (instance: string) =>
			h.enter(
				Effect.gen(function* () {
					const db = yield* TenantDb;
					const manifest = yield* Manifest;
					const found = yield* db.one(RowSchema, rowSql(instance));
					if (Option.isNone(found)) return undefined;
					const x = found.value,
						definition = definitionOf(manifest, x.integration);
					return definition === undefined
						? undefined
						: {
								integration: x.integration,
								definition,
								personal: x.owner !== null,
								active: x.active,
								status: x.status,
								stored: x.stored,
								import_start: x.import_start
							};
				})
			);
		const definition = (instance: InstanceRow) =>
			h.enter(
				Effect.gen(function* () {
					const manifest = yield* Manifest;
					const value = definitionOf(manifest, instance.integration);
					return value === undefined ? yield* Effect.fail(gone(instance.integration)) : value;
				})
			);
		const view = (
			instance: string,
			x: Row,
			held: HeldState | undefined = live.get(instance)
		): InstanceStatus => {
			const providers = offered(x.definition, x.personal);
			const stored = Schema.decodeUnknownOption(LinkStatusSchema)(x.status);
			const base: LinkStatus =
				held !== undefined
					? held.status
					: Option.isSome(stored) && isDurable(stored.value)
						? stored.value
						: { state: 'unpaired' };
			const about = base.state === 'connected' ? base.about : undefined;
			const meta = {
				instance,
				integration: x.integration,
				driver: driver_name(x.definition),
				conversation: conversational(x.definition),
				stored: held === undefined ? x.stored : held.values.size > 0,
				...(held === undefined
					? {}
					: { since: held.since, pairing: held.pairing, provider: held.provider.id }),
				...(!x.personal && held?.provider.test !== undefined && base.state === 'connected'
					? { test: held.provider.test }
					: {}),
				providers,
				import_start: x.import_start,
				about: {
					...(Schema.is(Schema.Record(Schema.String, Schema.Json))(about) ? about : {}),
					...(providers.some((provider) => provider.setup.webhook === true)
						? { webhook_url: webhook_url(h.public_url, instance) }
						: {}),
					...(providers.some((provider) =>
						provider.setup.steps.some((step) => step.copy === 'redirect_url')
					)
						? { redirect_url: h.oauth_callback?.url ?? under(h.public_url, OAUTH_CALLBACK) }
						: {})
				}
			};
			switch (base.state) {
				case 'unpaired':
					return { ...base, ...meta };
				case 'connecting':
					return { ...base, ...meta };
				case 'pairing':
					return { ...base, ...meta };
				case 'connected':
					return { ...base, ...meta };
				case 'reconnecting':
					return { ...base, ...meta };
				case 'error':
					return { ...base, ...meta };
			}
		};
		const state = (instance: string) =>
			row(instance).pipe(Effect.map((x) => (x === undefined ? undefined : view(instance, x))));
		const publish = (instance: string) =>
			Effect.suspend(() =>
				watchers === 0
					? Effect.void
					: state(instance).pipe(
							Effect.flatMap((value) =>
								value === undefined
									? Effect.void
									: PubSub.publish(events, value).pipe(Effect.asVoid)
							)
						)
			);
		/** A link's own movement, for whoever watches: all of it is what the link holds, so a reconnect reads no database. */
		const moved = (held: HeldState) =>
			Effect.suspend(() =>
				watchers === 0
					? Effect.void
					: PubSub.publish(
							events,
							view(held.instance, { ...held, active: true, status: null, stored: false }, held)
						).pipe(Effect.asVoid)
			);
		const status = (instance: string, patch: ConnectionStatus) =>
			h.enter(writeStatus(instance, patch));
		const testSync = (instance: string) =>
			h.admit(Effect.flatMap(Syncs, (syncs) => syncs.test(instance)));
		/** A database is connected once its server answers and the workspace's own test passes; either one's words say why not. */
		const verifyDatabase = (instance: string, check: Effect.Effect<void, LinkError>) =>
			check.pipe(
				Effect.mapError((cause) =>
					FuselageError.make(
						'invalid_input',
						'facility',
						`${cause.message} Check the server, database, user and password.`,
						cause
					)
				),
				Effect.andThen(
					testSync(instance).pipe(
						Effect.mapError((cause) =>
							FuselageError.make('invalid_input', 'facility', cause.message, cause)
						)
					)
				),
				Effect.tap(() => status(instance, { state: 'connected', error: null, code: null })),
				Effect.tapError((refused) =>
					status(instance, {
						state: 'error',
						code: 'databaseTestFailed',
						error: refused.message
					})
				)
			);
		const replace = (held: HeldState) =>
			Effect.gen(function* () {
				const life = replacedLife(held.life);
				if (life === undefined) return;
				held.life = life;
				held.status = { state: 'error', code: 'replaced', error: REPLACED };
				held.pairing = null;
				held.since = new Date(yield* Clock.currentTimeMillis).toISOString();
				yield* held.stop ?? Effect.void;
				yield* moved(held);
			});
		const persist = (held: HeldState, changes: ReadonlyMap<string, Json | null>) =>
			Effect.gen(function* () {
				const sent = writeEpoch(held.life);
				if (sent.kind === 'fenced') return yield* Effect.fail(fenced(held.instance));
				const epoch = yield* h.credentials
					.write(held.instance, sent.epoch, changes, held.request)
					.pipe(
						Effect.tapError((error) =>
							error._tag === 'Fenced' || (error._tag === 'FuselageError' && error.code === 'fenced')
								? replace(held)
								: Effect.logWarning(error)
						),
						Effect.retry({
							times: 4,
							schedule: Schedule.min([
								Schedule.exponential('100 millis'),
								Schedule.spaced('5 seconds')
							]),
							while: (error) =>
								error._tag !== 'Fenced' &&
								!(
									error._tag === 'FuselageError' &&
									(error.code === 'fenced' || error.code === 'not_found')
								)
						})
					);
				held.life = writtenLife(held.life, sent.epoch, epoch);
				for (const [key, value] of changes)
					if (value === null) held.values.delete(key);
					else held.values.set(key, value);
			}).pipe(held.writes.withPermit, Effect.uninterruptible);
		/** Durable queued rows become due on each connection, including the first pairing and a restored host. */
		const resumeSends = (held: HeldState) =>
			Effect.suspend(() =>
				held.status.state === 'connected' && live.get(held.instance) === held
					? h
							.enter(Effect.flatMap(Outbound, (outbound) => outbound.resume(held.instance)))
							.pipe(logged)
					: Effect.void
			);
		const report = (held: HeldState, patch: LinkStatus) =>
			Effect.gen(function* () {
				if (held.life.state === 'replaced') return;
				const decoded = yield* Schema.decodeUnknownEffect(LinkStatusSchema)(patch).pipe(
					Effect.mapError(() =>
						FuselageError.make('bad_answer', 'facility', 'the link reported an invalid status')
					)
				);
				const { life, connect } = reportedLife(held.life, {
					was: held.status.state === 'connected',
					now: decoded.state === 'connected'
				});
				held.life = life;
				if (decoded.state !== held.status.state)
					held.since = new Date(yield* Clock.currentTimeMillis).toISOString();
				held.status = decoded;
				if (decoded.state !== 'pairing') held.pairing = null;
				yield* moved(held);
				// a database that signed in is not connected yet: `verifyDatabase` says when it is
				if (!isDurable(decoded) || (decoded.state === 'connected' && isDatabase(held.definition)))
					return;
				const durable: ConnectionStatus = {
					state: decoded.state,
					account: 'account' in decoded ? (decoded.account ?? null) : null,
					error: decoded.state === 'error' ? decoded.error : null,
					code: decoded.state === 'error' ? (decoded.code ?? null) : null,
					last_disconnect: 'last_disconnect' in decoded ? (decoded.last_disconnect ?? null) : null,
					// on the row, because delivery runs in the workspace and the provider is known only here
					idempotent_sends: held.provider.idempotent_sends ?? null
				};
				const key = canonical(durable);
				if (key !== held.written) {
					yield* status(held.instance, durable);
					held.written = key;
					// a member's own account is theirs to mend
					if (decoded.state === 'error' && !held.personal)
						yield* h.enter(
							Effect.flatMap(WorkspaceNotices, (notices) =>
								notices.failed({
									kind: 'integration',
									name: held.integration,
									run: null,
									error: decoded.error
								})
							)
						);
				}
				if (connect) {
					yield* held.connects.open;
					yield* resumeSends(held);
				}
			});
		/**
		 * One pass over `held`'s recent threads, one at a time: the fiber ends with the link's scope, and a link that left
		 * `connected` ends the pass. A thread the platform refuses is that thread's trouble; any other failure is the
		 * platform's, so the pass stops and the next one tries again.
		 */
		const reconcilePass = (held: Held) =>
			Effect.gen(function* () {
				const up = () => reconciles(held.life, held.status.state === 'connected');
				const life = reconcilingLife(held.life, held.status.state === 'connected');
				if (life === undefined) return;
				held.life = life;
				const { since, threads } = yield* h.enter(
					Effect.gen(function* () {
						yield* (yield* TenantDb).write(
							reconcilingSql(held.instance, new Date(yield* Clock.currentTimeMillis).toISOString())
						);
						return yield* (yield* Conversations).recent(held.instance);
					})
				);
				if (threads.length > 0) held.life = movedLife(held.life);
				for (const thread of threads) {
					if (!up()) return;
					yield* held.calls.reconcile(thread, since).pipe(
						Port.call('link.reconcile', LIMITS.callMs.http),
						Effect.flatMap((page) =>
							h.enter(
								Effect.flatMap(Conversations, (conversations) =>
									conversations.repair(held.instance, thread, since, page, held.import_start)
								)
							)
						),
						Effect.catchTag('FacilityFailure', (failure) =>
							failure.kind === 'invalid' || failure.kind === 'unsupported'
								? Effect.logWarning(failure)
								: Effect.fail(failure)
						)
					);
				}
			});
		/** How long a kept line still has until its daily reconcile, counted from the last one any generation began. */
		const untilDaily = (instance: string) =>
			h
				.enter(
					Effect.flatMap(TenantDb, (db) =>
						db.one(Schema.Struct({ value: Schema.String }), reconciledSql(instance))
					)
				)
				.pipe(
					Effect.flatMap((last) =>
						Effect.map(Clock.currentTimeMillis, (now) =>
							Option.match(last, {
								onNone: () => 0,
								onSome: ({ value }) => Math.max(0, Date.parse(value) + DAY - now)
							})
						)
					),
					Effect.tapCause(Effect.logWarning),
					Effect.orElseSucceed(() => DAY)
				);
		/**
		 * On each connect, and once a day while connected: a webhook is a hint, and a link repairs what it missed. A line
		 * the host kept (`Link.resumed`) missed nothing, so it has no connect to repair and waits for its day.
		 */
		const reconciling = (held: Held, resumed: boolean) =>
			Effect.gen(function* () {
				yield* resumed
					? Effect.raceFirst(
							held.connects.await,
							Effect.flatMap(untilDaily(held.instance), Effect.sleep)
						)
					: held.connects.await;
				yield* Effect.forever(
					Effect.gen(function* () {
						yield* held.connects.close;
						yield* logged(reconcilePass(held));
						yield* Effect.sleep(RECONCILE_GAP_MS);
						const now = yield* Clock.currentTimeMillis;
						yield* Effect.raceFirst(
							held.connects.await,
							Effect.sleep((((reconcileAt - now) % DAY) + DAY) % DAY)
						);
					})
				);
			});
		const checkedStart = (provider: Provider, value: Json | null) =>
			Effect.gen(function* () {
				const start = yield* Schema.decodeUnknownEffect(Schema.NullOr(ImportStart))(value).pipe(
					Effect.mapError(() =>
						FuselageError.make('invalid_input', 'admission', 'Choose a valid import start.')
					)
				);
				if (start === null || start.kind === 'all') return start;
				if (start.kind === 'since') {
					if (provider.import_start?.kind !== 'timestamp')
						return yield* Effect.fail(
							unavailable('This provider does not support a time-based import start.')
						);
					return start;
				}
				const capability = provider.import_start,
					validate = provider.validate_import_start?.bind(provider);
				if (
					start.provider !== provider.id ||
					capability?.kind !== 'native' ||
					validate === undefined ||
					capability.fields.some((field) => field.secret === true)
				)
					return yield* Effect.fail(
						unavailable('This provider does not support that import position.')
					);
				if (
					Object.keys(start.values).some(
						(key) => !capability.fields.some((field) => field.name === key)
					)
				)
					return yield* Effect.fail(
						FuselageError.make(
							'invalid_input',
							'admission',
							'The import position contains an unknown field.'
						)
					);
				const values = yield* Port.attempt('link.import_start', () => validate(start.values)).pipe(
					Effect.flatMap((values) =>
						Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String))(values).pipe(
							Effect.mapError(() =>
								FuselageError.make(
									'bad_answer',
									'facility',
									'The provider returned an invalid import position.'
								)
							)
						)
					)
				);
				if (
					Object.keys(values).some((key) => !capability.fields.some((field) => field.name === key))
				)
					return yield* Effect.fail(
						FuselageError.make(
							'bad_answer',
							'facility',
							'The provider returned an unknown import field.'
						)
					);
				return { ...start, values };
			});
		const saveImportStart = (
			instance: string,
			input: ImportStartInput,
			authority: Authority,
			provider_id?: string
		) =>
			Effect.gen(function* () {
				const loaded = yield* h.credentials.read(instance),
					def = yield* definition(loaded.row);
				const provider = pick(
					def,
					provider_id ?? loaded.values.get(PROVIDER),
					loaded.row.owner !== null
				);
				if (provider === undefined)
					return yield* Effect.fail(
						unavailable('Choose a provider before setting the import start.')
					);
				const now = yield* Clock.currentTimeMillis;
				const start = yield* checkedStart(
					provider,
					yield* resolveImportStart(
						input,
						now,
						provider.import_start?.kind === 'timestamp'
							? provider.import_start.precision
							: undefined
					)
				);
				const key = yield* newId;
				const outcome = yield* h.enter(
					Effect.gen(function* () {
						const callables = yield* Callables,
							manifest = yield* Manifest;
						const at = new Date(now).toISOString();
						return (yield* callables.acts({
							name: 'sys_integration.update',
							acts: [
								{
									model: 'sys_integration',
									verb: 'update',
									input: [{ target: instance, set: { import_start: start } }]
								}
							],
							from: 'Client',
							key,
							issuedAt: at,
							authority,
							invocationId: key,
							bindings: bindingsAt(now, manifest.workspace.tz)
						})).outcome;
					})
				);
				if (outcome.kind !== 'committed')
					return yield* Effect.fail(
						FuselageError.make(
							outcome.kind === 'refused'
								? outcome.code
								: outcome.kind === 'pending_approval'
									? 'pending_approval'
									: 'conflict',
							'admission',
							outcome.kind === 'refused' ? outcome.message : 'The import start was not applied.'
						)
					);
				const held = live.get(instance);
				if (held !== undefined && canonical(held.import_start) !== canonical(start)) {
					held.life = retiredLife(held.life);
					yield* port.changed(instance);
				}
				yield* publish(instance);
			});
		const acquire = (instance: string, provider: Provider, o: Opened) =>
			Effect.gen(function* () {
				const import_start = yield* checkedStart(provider, o.row.import_start);
				const syncs = yield* h.enter(
					Effect.map(Manifest, (manifest) =>
						[...syncs_of(manifest).values()].flatMap((sync) =>
							sync.definition === o.row.integration && sync.read
								? [
										{
											name: sync.name,
											...(sync.partitions === undefined ? {} : { partitions: sync.partitions })
										}
									]
								: []
						)
					)
				);
				const scope = yield* Scope.Scope;
				const tasks = yield* FiberSet.make<unknown, LinkError>();
				const run = yield* FiberSet.runtimePromise(tasks)();
				const launch = yield* FiberSet.runtime(tasks)();
				const signalScope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
					Scope.close(owned, Exit.void)
				);
				const abort = Scope.close(signalScope, Exit.void);
				const signal = yield* Effect.abortSignal.pipe(
					Effect.provideService(Scope.Scope, signalScope)
				);
				const held: HeldState = {
					instance,
					integration: o.row.integration,
					definition: o.definition,
					personal: o.row.owner !== null,
					import_start,
					provider,
					request: isRequest(o.definition),
					life: openedLife(o.epoch),
					writes: yield* Semaphore.make(1),
					values: new Map(o.values),
					status: { state: 'connecting' },
					since: new Date(yield* Clock.currentTimeMillis).toISOString(),
					pairing: null,
					written: null,
					connects: yield* Latch.make(),
					stop: abort
				};
				const value = yield* Port.attempt('link', () =>
					provider.open({
						instance,
						definition: o.definition,
						syncs,
						personal: o.row.owner !== null,
						configuration: o.row.configuration,
						import_start,
						webhook_url: webhook_url(h.public_url, instance),
						redirect_url: h.oauth_callback?.url ?? under(h.public_url, OAUTH_CALLBACK),
						signal,
						// each state() call is a fresh secure nonce; multi-tenant hosts append `.tenant` for platform callback routing
						state: () =>
							Promise.resolve(
								h.oauth_callback === undefined
									? `${globalThis.crypto.randomUUID()}.${instance}`
									: `${globalThis.crypto.randomUUID()}.${instance}.${h.oauth_callback.tenant}`
							),
						oauth_client: (vendor) =>
							Promise.resolve(oauth_client_of(o.definition, h.secrets, h.oauth, vendor)),
						fetch: (input, init) =>
							held.life.state === 'replaced'
								? Promise.reject(fenced(instance))
								: f(input, {
										...init,
										signal: init?.signal == null ? signal : AbortSignal.any([signal, init.signal])
									}),
						tcp: {
							connect: (endpoint, connecting) =>
								held.life.state === 'replaced'
									? Promise.reject(fenced(instance))
									: h.tcp.connect(endpoint, AbortSignal.any([signal, connecting]))
						},
						credentials: {
							load: () =>
								Promise.resolve(new Map([...held.values].filter(([key]) => key !== PROVIDER))),
							write: (changes) =>
								held.life.state === 'replaced'
									? Promise.reject(fenced(instance))
									: run(
											changes.has(PROVIDER)
												? Effect.fail(
														FuselageError.make(
															'invalid_input',
															'facility',
															`'${PROVIDER}' is the host's credential`
														)
													)
												: persist(held, changes),
											// Returning the fence must survive the lease closure it triggered.
											{ uninterruptible: true }
										).then(() => {})
						},
						emit: (event) => {
							const verdict = importVerdict(held.life);
							if (verdict !== 'import')
								return Promise.reject(verdict === 'fenced' ? fenced(instance) : sourceChanged());
							return run(
								h.enter(
									event.kind === 'invalidate'
										? Effect.flatMap(Syncs, (syncs) =>
												syncs.invalidate(instance, event.sync, event.partition)
											)
										: Effect.flatMap(Conversations, (conversations) => {
												held.life = movedLife(held.life);
												return conversations.receive(instance, event, import_start);
											})
								)
							).then(() => {});
						},
						status: (patch) =>
							held.life.state === 'replaced'
								? Promise.resolve()
								: run(report(held, patch)).then(() => {}),
						pairing: (pairing) => {
							if (held.life.state !== 'replaced') {
								held.pairing = pairing;
								launch(logged(moved(held)));
							}
						}
					})
				);
				const resumed = value.resumed === true;
				if (resumed) {
					// a report made while it opened came before this answer, and is that same line's
					if (held.status.state === 'connected') yield* held.connects.close;
					held.life = resumedLife(held.life);
				}
				const calls = linkCalls(value, run, instance);
				const closeProvider = yield* Effect.cached(abort.pipe(Effect.andThen(calls.close)));
				const opened: Held = Object.assign(held, {
					calls,
					stop: Effect.gen(function* () {
						yield* abort;
						const lease = live.get(instance) === opened ? leases.get(instance) : undefined;
						// A credential callback cannot wait for a provider close that drains that same callback.
						yield* FiberSet.run(
							callbacks,
							logged(lease === undefined ? closeProvider : Scope.close(lease, Exit.void))
						);
					})
				});
				yield* Effect.addFinalizer(() =>
					closeProvider.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
				);
				if (opened.life.state === 'replaced') return yield* Effect.fail(fenced(instance));
				if (value.renew !== undefined)
					yield* Effect.forkIn(
						Effect.gen(function* () {
							const at = yield* opened.calls.renew.pipe(
								Effect.catch((error) =>
									Effect.logWarning(error).pipe(
										Effect.andThen(Clock.currentTimeMillis),
										Effect.map((now) => new Date(now + 60_000).toISOString())
									)
								)
							);
							if (at === null || opened.life.state === 'replaced') return false;
							const now = yield* Clock.currentTimeMillis;
							yield* Effect.sleep(Math.max(0, Date.parse(at) - now));
							return true;
						}).pipe(Effect.repeat({ until: (again) => !again })),
						scope
					);
				if (value.reconcile !== undefined)
					yield* Effect.forkIn(reconciling(opened, resumed), scope);
				return opened;
			});
		const map = yield* RcMap.make({
			lookup: (instance: string) =>
				Effect.gen(function* () {
					const chosen = selected.get(instance);
					if (chosen !== undefined) return yield* acquire(instance, chosen.provider, chosen.opened);
					const loaded = yield* h.credentials.open(instance);
					const def = yield* definition(loaded.row);
					const provider = pick(def, loaded.values.get(PROVIDER), loaded.row.owner !== null);
					if (provider === undefined || loaded.values.get(PROVIDER) === undefined)
						return yield* Effect.fail(
							unavailable(`this host has no registered provider for '${instance}'`)
						);
					return yield* acquire(instance, provider, { ...loaded, definition: def });
				})
		});
		const shut = (instance: string) =>
			Effect.gen(function* () {
				live.delete(instance);
				const lease = leases.get(instance);
				leases.delete(instance);
				if (lease !== undefined) yield* Scope.close(lease, Exit.void);
				yield* RcMap.invalidate(map, instance);
			});
		const start = (instance: string) =>
			Effect.gen(function* () {
				if (live.has(instance)) return;
				const lease = yield* Scope.make();
				const opened = yield* RcMap.get(map, instance).pipe(
					Effect.provideService(Scope.Scope, lease),
					Effect.onError(() =>
						Scope.close(lease, Exit.void).pipe(Effect.andThen(RcMap.invalidate(map, instance)))
					)
				);
				leases.set(instance, lease);
				live.set(instance, opened);
				yield* moved(opened);
				// a resumed line's too: what was sent before this manager opened it found no link and waits a day (`LINK_DOWN`)
				yield* resumeSends(opened);
			});
		/** Re-read durable state before each reopen; an account may be paused, removed or unpaired during startup. */
		const restore = (instance: string) =>
			Effect.gen(function* () {
				const current = yield* row(instance);
				if (current?.active === true && current.stored && !isRequest(current.definition))
					yield* start(instance);
			});
		const retryOpening = (error: EngineError | PortFailure): boolean => {
			if (stopped) return false;
			switch (error._tag) {
				case 'FacilityFailure':
					return error.kind === 'upstream' || error.kind === 'timeout';
				case 'Unavailable':
				case 'Fenced':
					return false;
				case 'FuselageError':
					return error.code !== 'fenced' && is_transient(error);
				default:
					return (
						(error._tag === 'DbError' && error.sqlstate.startsWith('08')) || is_transient(error)
					);
			}
		};
		const linked = (instance: string) =>
			Effect.suspend((): Effect.Effect<Held, FuselageError | Fenced> => {
				const held = live.get(instance);
				return held === undefined
					? Effect.fail(unavailable(`'${instance}' is not connected`))
					: held.life.state === 'replaced'
						? Effect.fail(fenced(instance))
						: Effect.succeed(held);
			});
		const transient = <A, E>(instance: string, use: (held: Held) => Effect.Effect<A, E>) =>
			Effect.scoped(
				Effect.gen(function* () {
					if (stopped) return yield* Effect.fail(unavailable('the integration links are closed'));
					const loaded = yield* h.credentials.read(instance),
						def = yield* definition(loaded.row);
					const provider = pick(def, loaded.values.get(PROVIDER), loaded.row.owner !== null);
					if (provider === undefined)
						return yield* Effect.fail(unavailable(`this host has no provider for '${instance}'`));
					return yield* use(yield* acquire(instance, provider, { ...loaded, definition: def }));
				})
			);
		/**
		 * A valid workspace conversation account waits for its initial pairing or reconnect (`LINK_DOWN`). Its durable
		 * queue is resumed by the connected transition, independently from this host's in-memory link state.
		 */
		const sending = (instance: string) =>
			Effect.gen(function* () {
				const held = live.get(instance);
				if (held?.life.state !== 'replaced') {
					if (held?.status.state === 'connected') {
						held.life = movedLife(held.life);
						return held;
					}
					const current = yield* row(instance);
					if (current === undefined || current.personal || !conversational(current.definition))
						return yield* Effect.fail(
							new FacilityFailure({
								kind: 'invalid',
								message: `'${instance}' is not a workspace conversation account`
							})
						);
					return yield* Effect.fail(
						new Unavailable({ facility: LINK_DOWN, reason: `'${instance}' is not connected` })
					);
				}
				return yield* linked(instance);
			});
		const port: Drivers['Service'] = {
			available: true,
			send: (instance, message, attachments) =>
				sending(instance).pipe(
					Effect.mapError(linkFailure(instance)),
					Effect.flatMap((held) => held.calls.send(message, attachments))
				),
			typing: (instance, to, on) =>
				linked(instance).pipe(
					Effect.mapError(Port.failure('link')),
					Effect.flatMap((held) => held.calls.typing(to, on))
				),
			// a request driver opens a link per call; a pushing driver's call (a calendar write) goes through its standing link
			request: (instance, op) =>
				Effect.gen(function* () {
					const x = yield* row(instance);
					if (x !== undefined && !isRequest(x.definition))
						return yield* linked(instance).pipe(Effect.flatMap((held) => held.calls.request(op)));
					return yield* transient(instance, (held) => held.calls.request(op));
				}).pipe(Effect.mapError(linkFailure(instance))),
			read: (instance, feed, partition, cursor) =>
				linked(instance).pipe(
					Effect.mapError(Port.failure('link')),
					Effect.flatMap((held) => held.calls.read(feed, partition, cursor))
				),
			changed: (instance) =>
				serial(
					instance,
					Effect.gen(function* () {
						const held = live.get(instance);
						if (held?.request === true || held?.life.state === 'replaced') return;
						yield* shut(instance);
						yield* restore(instance);
					})
				).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
		};
		const replays = new Replays();
		const custom = (instance: string, request: Request) =>
			Effect.gen(function* () {
				const found = yield* h.credentials
					.read(instance)
					.pipe(
						Effect.catchTag('FuselageError', (error) =>
							error.code === 'not_found' ? Effect.succeed(undefined) : Effect.fail(error)
						)
					);
				if (found === undefined) return new Response(null, { status: 404 });
				const d = yield* definition(found.row);
				if (d.webhook === undefined) return new Response(null, { status: 404 });
				if (!found.row.active) return new Response(null, { status: 503 });
				const credential = found.values.get('credential'),
					secret = Predicate.isObject(credential) ? credential[d.webhook.verify.secret] : undefined;
				if (typeof secret !== 'string' || secret === '') return new Response(null, { status: 401 });
				const headers = Object.fromEntries(request.headers),
					body = yield* Port.attempt('webhook', () => cappedBody(request));
				if (body === null) return new Response(null, { status: 413 });
				const now = yield* Clock.currentTimeMillis;
				const verified = verifiedWebhook(
					d.webhook.verify.scheme,
					secret,
					{
						method: request.method,
						headers,
						query: Object.fromEntries(new URL(request.url).searchParams),
						body
					},
					now
				);
				if ('answer' in verified)
					return new Response(verified.answer.body ?? null, { status: verified.answer.status });
				// a delivery already answered within the window is a replay: answered, nothing run again
				const replay = UNSTAMPED.includes(d.webhook.verify.scheme)
					? `${instance}:${verified.delivery}`
					: undefined;
				if (replay !== undefined && replays.has(replay, now))
					return new Response(null, { status: 200 });
				const answered = (response: Response) => {
					if (replay !== undefined && response.ok) replays.add(replay, now);
					return response;
				};
				const { authorization: _, ...shown } = headers;
				// a handler answers each delivery itself; without one, a delivery is a sync's hint
				if (d.webhook.handle === true)
					return answered(
						yield* h.admit(
							inbound(yield* newId, { id: instance, ...found.row }, d.webhook.policies ?? [], {
								method: request.method,
								headers: shown,
								query: Object.fromEntries(new URL(request.url).searchParams),
								body: verified.body ?? null,
								text: new TextDecoder().decode(body)
							})
						)
					);
				if (verified.body === undefined) return new Response(null, { status: 400 });
				yield* h.admit(
					Effect.gen(function* () {
						yield* (yield* Syncs).hint(instance, {
							kind: 'webhook',
							id: verified.delivery,
							at: Instant.fromEpochMillis(now),
							body: verified.body ?? null,
							headers: shown
						});
						yield* (yield* Logs).write({ event: 'connection.webhook' });
					}).pipe(
						madeByConnection({ id: instance, ...found.row }, { invocation: verified.delivery })
					)
				);
				return answered(new Response(null, { status: 200 }));
			});
		const webhook = (instance: string, request: Request) => {
			const held = live.get(instance);
			return (
				held !== undefined && held.life.state !== 'replaced'
					? held.calls
							.webhook(request)
							.pipe(Effect.catchTag('Unavailable', () => custom(instance, request)))
					: custom(instance, request)
			).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.catch(() => Effect.succeed(new Response(null, { status: 500 })))
			);
		};
		const close = Effect.gen(function* () {
			if (stopped) return;
			stopped = true;
			yield* Effect.forEach([...leases.keys()], shut, { concurrency: 'unbounded' });
			yield* FiberSet.awaitEmpty(callbacks);
			yield* PubSub.shutdown(events);
		});
		yield* Effect.addFinalizer(() => close);
		return {
			port,
			close,
			resume: h
				.enter(
					Effect.gen(function* () {
						const db = yield* TenantDb;
						const manifest = yield* Manifest;
						const rows = yield* db.rows(
							Schema.Struct({ id: Schema.String, integration: Schema.String }),
							holdingSql(PROVIDER)
						);
						return rows.flatMap((x) => {
							const d = definitionOf(manifest, x.integration);
							return d === undefined || isRequest(d) ? [] : [x.id];
						});
					})
				)
				.pipe(
					Effect.flatMap((ids) =>
						Effect.gen(function* () {
							const results = yield* Effect.forEach(
								ids,
								(instance) =>
									serial(instance, restore(instance)).pipe(
										Effect.retry({
											times: 4,
											while: retryOpening,
											schedule: Schedule.min([
												Schedule.exponential('100 millis'),
												Schedule.spaced('5 seconds')
											])
										}),
										Effect.tapError((error) => Effect.logWarning(error)),
										Effect.result
									),
								{ concurrency: 'unbounded' }
							);
							// an instance this host cannot serve (no registered provider) stays closed; it does not fail the resume
							const failure = results.find(
								(result) =>
									Result.isFailure(result) &&
									!(
										result.failure._tag === 'FuselageError' && result.failure.code === 'unavailable'
									)
							);
							if (failure !== undefined && Result.isFailure(failure))
								return yield* Effect.fail(failure.failure);
						})
					)
				),
			state,
			offers: h.enter(
				Effect.map(Manifest, (manifest) =>
					integrationChoices(manifest).map(({ definition, ...choice }): IntegrationOffer => ({
						...choice,
						driver: driver_name(definition),
						configuration: definition.configuration ?? {},
						providers: offered(definition, choice.scope === 'personal')
					}))
				)
			),
			watch: (instance) =>
				Stream.unwrap(
					Effect.gen(function* () {
						const subscription = yield* PubSub.subscribe(events);
						yield* Effect.acquireRelease(
							Effect.sync(() => {
								watchers++;
							}),
							() =>
								Effect.sync(() => {
									watchers--;
								})
						);
						const ids =
							instance === undefined
								? yield* h
										.enter(
											Effect.flatMap(TenantDb, (db) =>
												db.rows(Schema.Struct({ id: Schema.String }), instancesSql())
											)
										)
										.pipe(Effect.map((rows) => rows.map((row) => row.id)))
								: [instance];
						const initial = yield* Effect.forEach(ids, state);
						return Stream.concat(
							Stream.fromArray(initial.filter((value) => value !== undefined)),
							Stream.fromSubscription(subscription).pipe(
								Stream.filter((value) => instance === undefined || value.instance === instance)
							)
						);
					})
				),
			import_start: (instance, input, authority) => saveImportStart(instance, input, authority),
			pair: (instance, input, authority) =>
				Effect.gen(function* () {
					if (Predicate.isObject(input) && input['import_start'] !== undefined) {
						if (authority === undefined)
							return yield* Effect.fail(
								FuselageError.make('forbidden', 'admission', 'Sign in to change the import start.')
							);
						const start = yield* Schema.decodeUnknownEffect(ImportStartInput)(
							input['import_start']
						).pipe(
							Effect.mapError(() =>
								FuselageError.make('invalid_input', 'decode', 'Choose a valid import start.')
							)
						);
						yield* saveImportStart(
							instance,
							start,
							authority,
							typeof input['provider'] === 'string' ? input['provider'] : undefined
						);
					}
					return yield* serial(
						instance,
						Effect.gen(function* () {
							const x = yield* row(instance);
							if (x === undefined) return yield* Effect.fail(gone(instance));
							const body = Predicate.isObject(input) ? input : {},
								ps = choices(x.definition, x.personal);
							if (ps.length === 0)
								return yield* Effect.fail(
									unavailable(`this host has no registered ${driver_name(x.definition)} provider`)
								);
							const provider =
								typeof body['provider'] === 'string'
									? ps.find((p) => p.id === body['provider'])
									: ps.length === 1
										? ps[0]
										: undefined;
							if (provider === undefined)
								return yield* Effect.fail(
									FuselageError.make(
										'invalid_input',
										'facility',
										`choose how to connect this ${driver_name(x.definition)} instance: ${ps.map((p) => p.id).join(', ')}`
									)
								);
							const { provider: _, import_start: _start, ...rest } = body;
							const current = live.get(instance);
							if (
								current !== undefined &&
								pairsInPlace(
									{ life: current.life, provider: current.provider.id },
									{ provider: provider.id, database: isDatabase(x.definition) }
								)
							) {
								yield* current.calls.pair(rest).pipe(Effect.ensuring(logged(publish(instance))));
								return;
							}
							yield* shut(instance);
							const loaded = yield* h.credentials.open(instance);
							const keeps = keepsCredentials(
								current?.life,
								loaded.values.get(PROVIDER),
								provider.id
							);
							const epoch =
								!keeps && loaded.values.size > 0
									? yield* h.credentials.write(
											instance,
											loaded.epoch,
											wipe(loaded.values.keys()),
											isRequest(x.definition)
										)
									: loaded.epoch;
							selected.set(instance, {
								provider,
								opened: {
									epoch,
									row: loaded.row,
									values: keeps ? loaded.values : new Map(),
									definition: x.definition
								}
							});
							yield* start(instance).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										selected.delete(instance);
									})
								)
							);
							const next = yield* linked(instance);
							const database = isDatabase(x.definition);
							if (database) yield* status(instance, { state: 'unpaired', error: null, code: null });
							yield* next.calls.pair(rest).pipe(
								Effect.andThen(persist(next, new Map([[PROVIDER, provider.id]]))),
								Effect.andThen(
									database ? verifyDatabase(instance, next.calls.test(null)) : Effect.void
								),
								Effect.onError(() =>
									shut(instance).pipe(
										Effect.andThen(logged(persist(next, wipe(next.values.keys())))),
										Effect.andThen(logged(publish(instance)))
									)
								)
							);
							if (next.request && next.status.state !== 'pairing') yield* shut(instance);
							yield* publish(instance);
						})
					);
				}),
			unpair: (instance) =>
				serial(
					instance,
					Effect.gen(function* () {
						const held = live.get(instance);
						const existing = yield* row(instance);
						const stored =
							existing === undefined
								? Option.none()
								: Schema.decodeUnknownOption(LinkStatusSchema)(existing.status);
						const wasPaired =
							held?.status.state === 'connected' ||
							held?.status.state === 'reconnecting' ||
							(existing !== undefined &&
								(existing.stored || (Option.isSome(stored) && stored.value.state === 'connected')));
						// the provider forgets this host first (a linked device logs out, a grant is revoked) …
						if (held !== undefined && held.life.state !== 'replaced')
							yield* held.calls.unpair.pipe(Effect.ensuring(shut(instance)));
						else yield* shut(instance);
						// … then every stored credential goes, after the link closed: a close that flushes keys cannot rewrite them
						const loaded = yield* h.credentials.open(instance);
						yield* h.credentials.write(instance, loaded.epoch, wipe(loaded.values.keys()));
						yield* status(instance, {
							state: 'unpaired',
							account: null,
							error: null,
							code: wasPaired ? 'disconnected' : null,
							last_disconnect: null
						});
						yield* publish(instance);
					})
				),
			test: (instance, input) =>
				serial(
					instance,
					Effect.gen(function* () {
						const x = yield* row(instance);
						if (x === undefined) return yield* Effect.fail(gone(instance));
						if (isDatabase(x.definition))
							return yield* verifyDatabase(
								instance,
								transient(instance, (held) => held.calls.test(input))
							);
						if (conversational(x.definition) && !isRequest(x.definition)) {
							if (x.personal)
								return yield* Effect.fail(
									FuselageError.make(
										'invalid_input',
										'facility',
										'A personal account sends no test message.'
									)
								);
							if (!live.has(instance) && choices(x.definition, false).length === 0)
								return yield* Effect.fail(
									unavailable(`this host has no registered provider for '${instance}'`)
								);
							if (!live.has(instance))
								return yield* Effect.fail(
									FuselageError.make(
										'invalid_input',
										'facility',
										'this integration cannot send a test message now'
									)
								);
							const held = yield* linked(instance);
							if (held.status.state !== 'connected' || held.provider.test === undefined)
								return yield* Effect.fail(
									FuselageError.make(
										'invalid_input',
										'facility',
										'this integration cannot send a test message now'
									)
								);
							const to =
								held.provider.test.to === undefined
									? held.status.account
									: Predicate.isObject(input) && typeof input['to'] === 'string'
										? input['to'].trim()
										: undefined;
							yield* held.calls.test(input).pipe(
								Effect.catchTag('Unavailable', (): Effect.Effect<void, LinkError> =>
									Effect.gen(function* () {
										if (to === undefined)
											return yield* Effect.fail(
												FuselageError.make(
													'invalid_input',
													'facility',
													'name where the test message goes'
												)
											);
										const id = yield* newId;
										yield* held.calls.send(
											driver_name(x.definition) === 'email'
												? {
														id,
														to: [to],
														subject: 'Norbital test message',
														text: TEST_TEXT
													}
												: { id, to, text: TEST_TEXT }
										);
									})
								)
							);
						} else if (isRequest(x.definition))
							yield* transient(instance, (held) => held.calls.test(input));
						else yield* linked(instance).pipe(Effect.flatMap((held) => held.calls.test(input)));
						yield* testSync(instance);
					})
				).pipe(
					Port.call('link.test', 60_000),
					// whoever pressed the button reads why it failed, in the provider's words
					Effect.mapError((cause) =>
						cause instanceof SendRefused || cause._tag === 'FacilityFailure'
							? FuselageError.make('invalid_input', 'facility', cause.message, cause)
							: cause
					)
				),
			discover: (instance) =>
				serial(
					instance,
					Effect.gen(function* () {
						const x = yield* row(instance);
						if (x === undefined) return yield* Effect.fail(gone(instance));
						return yield* isRequest(x.definition)
							? transient(instance, (held) => held.calls.discover)
							: linked(instance).pipe(Effect.flatMap((held) => held.calls.discover));
					})
				),
			threads: (instance) =>
				Effect.gen(function* () {
					const x = yield* row(instance);
					if (x === undefined) return yield* Effect.fail(gone(instance));
					const liveDiscovered: readonly { readonly id: string; readonly label: string }[] =
						live.has(instance) && conversational(x.definition)
							? yield* linked(instance).pipe(
									Effect.flatMap((held) => held.calls.discover),
									Effect.tapCause(Effect.logWarning),
									Effect.catch(() =>
										Effect.succeed<readonly { readonly id: string; readonly label: string }[]>([])
									)
								)
							: [];
					const SeenRow = Schema.Struct({
						thread: Schema.String,
						kind: Schema.String,
						title: Schema.NullOr(Schema.String),
						sender: Schema.NullOr(Schema.String),
						sender_name: Schema.NullOr(Schema.String),
						last_at: Schema.NullOr(Schema.String)
					});
					const { seen, stored } = yield* h.enter(
						Effect.gen(function* () {
							const db = yield* TenantDb;
							const [seenRows, convRows] = yield* Effect.all([
								db.rows(SeenRow, seenThreadsSql(instance)),
								db.rows(SeenRow, storedThreadsSql(instance))
							]);
							return { seen: seenRows, stored: convRows };
						})
					);
					const groups = new Map<string, { id: string; label: string; last_at?: string }>();
					const dms = new Map<
						string,
						{ id: string; handle: string; label: string; last_at?: string }
					>();
					for (const item of liveDiscovered)
						groups.set(item.id, { id: item.id, label: item.label });
					for (const entry of [...seen, ...stored]) {
						if (entry.kind === 'group') {
							const prev = groups.get(entry.thread);
							const label =
								entry.title !== null && entry.title.trim() !== ''
									? entry.title.trim()
									: (prev?.label ?? entry.thread);
							const last_at =
								prev?.last_at !== undefined && entry.last_at !== null
									? prev.last_at > entry.last_at
										? prev.last_at
										: entry.last_at
									: (prev?.last_at ?? entry.last_at ?? undefined);
							groups.set(entry.thread, {
								id: entry.thread,
								label,
								...(last_at === undefined ? {} : { last_at })
							});
						} else {
							const handle =
								entry.sender !== null && entry.sender.trim() !== ''
									? entry.sender.trim()
									: (entry.thread.split('\u001f')[0] ?? entry.thread);
							if (handle === '') continue;
							const prev = dms.get(handle);
							const name = entry.sender_name ?? entry.title;
							const label =
								name !== null && name.trim() !== '' && name.trim() !== handle
									? `${name.trim()} (${handle})`
									: (prev?.label ?? handle);
							const last_at =
								prev?.last_at !== undefined && entry.last_at !== null
									? prev.last_at > entry.last_at
										? prev.last_at
										: entry.last_at
									: (prev?.last_at ?? entry.last_at ?? undefined);
							dms.set(handle, {
								id: entry.thread,
								handle,
								label,
								...(last_at === undefined ? {} : { last_at })
							});
						}
					}
					const byRecency = <T extends { label: string; last_at?: string }>(a: T, b: T) =>
						(b.last_at ?? '').localeCompare(a.last_at ?? '') || a.label.localeCompare(b.label);
					return {
						groups: [...groups.values()].sort(byRecency),
						dms: [...dms.values()].sort(byRecency)
					};
				}),
			messages: (instance, before) =>
				h.enter(Effect.flatMap(TenantDb, (db) => readInstanceMessages(db, instance, before))),
			may: (authority, instance) =>
				h.enter(
					Effect.gen(function* () {
						const manifest = yield* Manifest;
						const db = yield* TenantDb;
						const guest = yield* Guest;
						// Personal connections are strictly owner-isolated: never accessible to admins or other members.
						const found = yield* db.one(
							Schema.Struct({ owner: Schema.NullOr(Schema.String) }),
							ownerSql(instance)
						);
						if (Option.isNone(found)) return null;
						if (found.value.owner !== null) {
							return (
								authority.actor.kind === 'member' &&
								!authority.actor.external &&
								authority.actor.id === found.value.owner
							);
						}
						const bindings = bindingsAt(yield* Clock.currentTimeMillis, manifest.workspace.tz);
						// workspace instance update checks judge a host verb on it
						return yield* mayUpdate(
							{ manifest, db, guest },
							'sys_integration',
							instance,
							authority,
							bindings
						);
					})
				),
			webhook,
			oauth_cookie: (pairing) => {
				if (!sameOriginCallback || pairing?.kind !== 'oauth') return null;
				const oauthState = URL.parse(pairing.value)?.searchParams.get('state');
				return oauthState === null || oauthState === undefined || oauthState === ''
					? null
					: formatOAuthCookie(oauthState, 600);
			},
			callback: (request) => {
				const rawState = new URL(request.url).searchParams.get('state') ?? '';
				if (sameOriginCallback) {
					const bound = readOAuthCookie(request);
					if (bound === null || rawState === '' || !same_secret(bound, rawState))
						return Effect.succeed(
							new Response(EXPIRED, {
								status: 400,
								headers: { 'cache-control': 'no-store' }
							})
						);
				}
				let stripped = rawState;
				if (h.oauth_callback !== undefined) {
					const suffix = `.${h.oauth_callback.tenant}`;
					if (!rawState.endsWith(suffix))
						return Effect.succeed(new Response(EXPIRED, { status: 400 }));
					stripped = rawState.slice(0, -suffix.length);
				}
				const dot = stripped.indexOf('.');
				const held = dot < 0 ? undefined : live.get(stripped.slice(dot + 1));
				return held === undefined || held.life.state === 'replaced'
					? Effect.succeed(new Response(EXPIRED, { status: 400 }))
					: webhook(held.instance, request).pipe(
							Effect.map((response) => {
								if (!sameOriginCallback) return response;
								const headers = new Headers(response.headers);
								headers.append('set-cookie', formatOAuthCookie('', 0));
								return new Response(response.body, {
									status: response.status,
									statusText: response.statusText,
									headers
								});
							})
						);
			}
		};
	});
