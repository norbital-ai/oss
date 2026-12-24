// The test kit's engine: a whole workspace host (database, engine, identity, shell, HTTP routes and fake ports) assembled
// in one scoped Layer, so fuselage-cli's kit names this one entry instead of the internals it is built from.
import { input_schema, type Kind } from '@norbital-ai/store/kind';
import { SYSTEM_COLUMNS, q } from '@norbital-ai/store';
import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import {
	Clock,
	Context,
	Cron,
	Duration,
	Effect,
	type Fiber,
	FileSystem,
	Layer,
	type Path,
	Option,
	Predicate,
	Redacted,
	Result,
	Schema,
	Semaphore
} from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { PlatformError } from 'effect/PlatformError';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
	ActInput,
	ActMap,
	ActMapOutput,
	ActOptions,
	Callable,
	Committed,
	HistoryOptions,
	PendingApproval,
	ReadAnswer,
	ReadRequest,
	ReadRequestBase
} from '../decl/ctx.ts';
import { ActRefused, ActUnknown, act_failure, type ActFailure } from '../decl/errors/act.ts';
import {
	type AiPort,
	AiPortResponseSchema,
	type AiRequest,
	type AiResponse,
	type AuditPort,
	type AuditRecord,
	DbError,
	DOWNLOAD,
	type DriverEvent,
	type DriverPage,
	type Facilities,
	FacilityFailure,
	type FilesPort,
	type GuestIsolatesPort,
	type GuestProgram,
	logged_phone,
	data_type,
	LOG_INDEX,
	type LogQuery,
	type LogRow,
	media_type,
	off,
	Port,
	type PortFailure,
	type Provider,
	type SendRefused,
	type Sql,
	type TransportPort,
	uuidv7
} from '@norbital-ai/host-api';
import { ReadFailed } from '../decl/errors/read.ts';
import { nullable_of_expr } from '../decl/model.ts';
import type {
	AutomationName,
	FileSyncName,
	Is,
	ModelName,
	ReadSyncName,
	ReadableName,
	Row,
	RowState
} from '../decl/names.ts';
import type { StartInput, StartOutput } from '../decl/runtime/facilities.ts';
import type { AutomationSpecOf } from '../decl/runtime/names.ts';
import type { SyncControlInput } from '../decl/runtime/sync.ts';
import type { FileRef, Id, Json } from '../decl/values.ts';
import { compile_authority, type Holder } from '../engine/access/authority.ts';
import { RateWindows } from '../engine/access/rate.ts';
import { boot_triggers, triggers_of } from '../engine/runs/queue.ts';
import { reconcileTimers } from '../engine/runs/timers.ts';
import { with_browser } from '../engine/agent/browser.ts';
import { SmartThrottle } from '../engine/agent/throttle.ts';
import { pack_asset_loader, type Artifact } from '../engine/artifact/read.ts';
import { audit_shape } from '../engine/audit.ts';
import { decode_acts } from '../engine/callables/index.ts';
import { output_schema } from '../engine/callables/output.ts';
import type { Authority, EngineActor } from '../engine/contracts.ts';
import { TenantDb, type TenantDbShape } from '../engine/db/tenant-db.ts';
import { EnvoyConfig } from '../engine/envoys/index.ts';
import { type EngineError } from '../engine/errors.ts';
import { EngineLive, type EngineServices } from '../engine/host.ts';
import { Authorities } from '../engine/identity/actor.ts';
import { member_column, member_value, parse_address } from '../engine/identity/address.ts';
import { closure, teamGraph } from '../engine/identity/graph.ts';
import {
	load_keys,
	make_identity_host,
	mint,
	send_code,
	signup_of,
	verify_code,
	type IdentityHost
} from '../engine/identity/session.ts';
import { layered, layers, type EngineManifest } from '../engine/manifest.ts';
import {
	Ai,
	Browser,
	type Bundler,
	Convert,
	Render,
	DeadlinePort,
	Docs,
	Drivers,
	Files,
	Geo,
	GuestIsolates,
	Http,
	Images,
	Keys,
	Logs,
	Transport,
	WebRead,
	type TransportMessage
} from '../engine/ports.ts';
import { lower_read, ReadsLive } from '../engine/query/engine.ts';
import { duration } from '../engine/runs/time.ts';
import {
	Activation,
	AgentHost,
	Agents,
	Callables,
	ChannelTriage,
	Conversations,
	Envoys,
	HostIdentity,
	Live,
	Reads,
	RunHandlers,
	Runs,
	type OutboundFile,
	type ShapeOf
} from '../engine/services.ts';
import { Syncs, syncs_of } from '../engine/sync/index.ts';
import { integration_links } from '../engine/integrations/links.ts';
import { credentials } from '../engine/integrations/credentials.ts';
import { Secrets } from '../engine/secrets.ts';
import { SYNC_DELIVER } from '../engine/sync/outbox.ts';
import { IDENTITY, drain, load_pack, source_of, type Pack } from '../engine/write/pack.ts';
import { restore_source, seed as restore, type SeedPack } from '../engine/write/seed.ts';
import { unmet } from '../facilities/needs.ts';
import {
	artifact_port,
	keys_port,
	loopback_http_port,
	loopback_tcp_port,
	makeScriptChecker,
	script_workspace,
	tenant_db_port,
	typing_port
} from '@norbital-ai/host-api/node';
import { node_ports } from '../node/ports.ts';
import { DOCS_DIR } from '../node/docs.ts';
import { file_ref } from '../page/file-ref.ts';
import { catalog } from '../protocol/catalog.ts';
import type { ImportReport } from '../protocol/output-contract.ts';
import { FuselageError } from '../protocol/errors.ts';
import { facility_layers } from '../protocol/facility-layers.ts';
import { FuselageHost, FuselageHostLive } from '../protocol/host.ts';
import { SessionAuthority, bindings } from '../protocol/http.ts';
import { PublicPages, public_pages } from '../protocol/pages.ts';
import { decode_read_request, plan_read_request, type ReadPlan } from '../protocol/read-request.ts';
import { RowStateFields } from '../protocol/record-contracts.ts';
import { ActReply, NoticeLink, QReply, WireError } from '../protocol/schema.ts';
import { HEADERS, PATHS, refusal_of_status } from '../protocol/wire.ts';
import { cookie_names } from '../shell/nav.ts';
import {
	ShellConfig,
	ShellRoutes,
	Turnstile,
	session_authority,
	type ShellHostConfig
} from '../shell/host.ts';

/**
 * Reads, writes, approval decisions, uploads and automation starts through the real host routes under one authority, with
 * native decoded values and typed failures. `query` takes the page's and `ctx.query`'s read request: a layer map of
 * roots and their declared layers, answered per root and typed as a page's `ctx.query` is. A run's result schema
 * describes the running manifest; use an explicit decoder when a test needs a more specific output type. Writes are batches: `act` takes a
 * map of generated callables to their inputs and answers as `ctx.act` does, its `records` typed by model; a policy `check` that denies fails with `ActRefused` (`rule`, `row`, `path`, `field`), one that
 * approves answers `pending_approval`.
 */
type NativeAnswers = ReturnType<typeof nativeAnswers>;
/** An untyped request's decoded pages or aggregates; dynamic field values retain their native values. */
type NativeReadAnswer = Effect.Success<ReturnType<NativeAnswers['wire']>>;
const KitRevision = Schema.Struct({
	revision: Schema.Int,
	at: input_schema({ kind: 'instant' }).pipe(Schema.decodeTo(Schema.String)),
	actor: Schema.NullOr(Schema.Struct({ kind: Schema.String, id: Schema.String })),
	cause: Schema.Literals(['direct', 'cascade', 'derived', 'seed', 'erased'])
});
/** A record's revisions, oldest first, each with the fields it changed as the model declares them. */
type KitHistory<C> = readonly (typeof KitRevision.Type & {
	readonly changed: Partial<Omit<Row<C>, 'id' | keyof RowState>>;
})[];
/** A native queued-job receipt, including the actual written records or held approval. */
type NativeJobAnswer = Effect.Success<ReturnType<NativeAnswers['queued']>>;
/** What starting `A` answers: a call's declared output, or a run's receipt. */
type KitRunAnswer<A> = string extends A
	? Json | NativeJobAnswer
	: AutomationSpecOf<A> extends { mode: 'call' }
		? StartOutput<A>
		: NativeJobAnswer;
interface KitQuery {
	<const R extends ReadRequestBase>(
		request: ReadRequest<R>
	): Effect.Effect<ReadAnswer<R>, ReadFailed>;
}
type KitActInput<A extends ActMap> = A &
	(string extends keyof A
		? Readonly<Record<string, Json>>
		: { readonly [N in keyof A]: N extends Callable ? NoInfer<ActInput<N>> : never });
/**
 * A map write's outcome as `ctx.act` answers it, its records typed by model. A runtime-indexed map names no generated
 * callable: its records and outputs stay as the wire carries them.
 */
type KitActAnswer<A extends ActMap> = string extends keyof A
	?
			| typeof outcomes.pending_approval.Type
			| (Omit<typeof outcomes.committed.Type, 'output'> & {
					readonly output: { readonly [callable: string]: ImportReport | null };
			  })
	: Committed<ActMapOutput<A>> | PendingApproval;
interface KitAct {
	<const A extends ActMap>(
		acts: KitActInput<A>,
		options?: ActOptions
	): Effect.Effect<KitActAnswer<A>, ActFailure>;
}
interface Caller {
	readonly authority: Authority;
	readonly query: KitQuery;
	/**
	 * Fuselage's own host-conformance suites only, over ad hoc manifests no generated names describe: a read request as the
	 * wire carries it, decoded by the host's one decoder. `@norbital-ai/fuselage-cli`'s kit leaves it out.
	 */
	wire_query(request: object): Effect.Effect<NativeReadAnswer, ReadFailed>;
	/**
	 * A record's revisions as the page's `fuselage.history` reads them, oldest first; `at` starts from an instant, a revision
	 * or just before an approval request. A record as of a revision: take its `at`, then read the root with `as_of`.
	 */
	history<C extends string>(
		model: Is<C, ReadableName>,
		id: NoInfer<Id<C>>,
		options?: HistoryOptions<C>
	): Effect.Effect<KitHistory<C>, ReadFailed>;
	readonly act: KitAct;
	/**
	 * Starts an automation: answers a call's declared output, or a run's receipt, with native decoded values. An `output`
	 * schema decodes that answer further (a narrower shape, or an automation named only as the test runs).
	 */
	run<const A extends string, O = KitRunAnswer<A>>(
		automation: string extends A ? string : Is<A, AutomationName>,
		input: NoInfer<string extends A ? Json : StartInput<A>>,
		output?: Schema.Decoder<O>,
		options?: NoInfer<AutomationSpecOf<A> extends { mode: 'call' } ? never : { id?: string }>
	): Effect.Effect<O, ActFailure | Schema.SchemaError>;
	/** Native manual sync control through its real host route. */
	sync_control<const M extends string, const S extends string>(
		model: Is<M, ModelName>,
		sync: Is<S, FileSyncName<M> | ReadSyncName<M>>,
		input: NoInfer<SyncControlInput<M, S>>,
		options?: { id?: string }
	): Effect.Effect<NativeJobAnswer, ActFailure>;
	upload(
		field: `${string}.${string}`,
		file: { name: string; mime: string; bytes: Uint8Array; id?: string }
	): Effect.Effect<Committed<FileRef> | PendingApproval, ActFailure>;
	/** `fuselage.approvals.decide`: approve, reject or request changes on a request this caller may decide now (a reason for the last two), or withdraw their own. */
	readonly approvals: {
		decide(
			request_id: string,
			input: {
				revision?: number;
				decision: 'approve' | 'reject' | 'request_changes' | 'withdraw';
				reason?: string;
			}
		): Effect.Effect<void, ActFailure>;
	};
}
const FailedRun = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	error: Schema.NullOr(Schema.String)
});
/** The runs that failed in one `run_due`, each with its own error; a test that expects them flips the call. */
export class RunsFailed extends Schema.TaggedError<RunsFailed>()('RunsFailed', {
	runs: Schema.Array(FailedRun)
}) {
	readonly message = this.runs.map((run) => `${run.automation} failed: ${run.error}`).join('\n');
}
/** `run_due` passes before it dies: a chain longer than this is a run requeueing itself at the same instant. */
const DRAIN_PASSES = 32;
/** Invalid test configuration, fixture input or compiler setup; these failures cannot be mistaken for a business refusal. */
export class KitInvalid extends Schema.TaggedError<KitInvalid>()('KitInvalid', {
	message: Schema.String
}) {}
/** Failures while acquiring or operating a test workspace: invalid fixtures, engine faults, port failures and platform I/O errors. */
type KitFailure = KitInvalid | EngineError | PortFailure | PlatformError;
/** Ordered AI responses per model class, supplied inline or by a JSON file containing a `turns` array. */
type Cassette = { readonly [modelClass: string]: readonly AiResponse[] | string };
/** AI playback configuration: response cassettes and an optional System 1 responder. */
type CassetteOptions = {
	cassette: Cassette;
	sys_1?: Ai['Service']['ask'];
};
/**
 * The default integration driver fake, a test's remote system: inspect sent messages and typing notices; `answer` is the
 * remote a sync's `read` and `write` reach through `ctx.request` (a request driver's call: list pages, write acks,
 * refusals): it answers as the driver does, `{ status, body }` with `body` the value `ctx.request` yields (already decoded
 * JSON, not bytes), and `op` is the request as made (`path` is relative to the definition's base URL). `page` is a pushing
 * driver's page of items for a sync (`read`'s `items`, a calendar's events).
 */
type FakeLinks = {
	readonly sent: { instance: string; message: Json; attachments?: readonly OutboundFile[] }[];
	/** Typing notices in order: `on` shows the assistant typing, `false` stops it. */
	readonly typed: { instance: string; to: string; on: boolean }[];
	answer: (instance: string, op: Json) => Effect.Effect<Json, PortFailure>;
	page: (
		instance: string,
		sync: string,
		partition: string,
		cursor: Json | null
	) => Effect.Effect<DriverPage, PortFailure>;
};
/** Observations of the kit's default file, deadline, transport and integration ports, plus AI requests and remaining responses when cassette playback is enabled. */
type Fakes = {
	readonly audit: ReadonlyMap<string, AuditRecord>;
	/** `origin` is what `download` fetches: a URL's body, or a 404 for a URL it lacks. */
	readonly files: {
		readonly blobs: Map<string, Uint8Array>;
		readonly origin: Map<string, Uint8Array>;
	};
	readonly deadlines: {
		readonly announced: { scope: string; at: string }[];
		readonly settled: { scope: string; at: string | null }[];
	};
	readonly sent: TransportMessage[];
	readonly links: FakeLinks;
	/** The runtime log the kit's host holds: every event written, oldest first, `id` its position. */
	readonly logs: LogRow[];
	readonly ai?: {
		readonly requests: readonly AiRequest[];
		remaining(): { readonly [modelClass: string]: number };
	};
};
const RANK = { info: 0, warn: 1, error: 2 } as const;
/** The kit host's runtime log reader: a host store's page over `rows`, newest first (the tail reads forward). */
const read_log_rows = (rows: readonly LogRow[], x: LogQuery): readonly LogRow[] => {
	const text = x.text?.toLowerCase();
	const kept = rows.filter(
		(r) =>
			(x.before === undefined || Number(r.id) < Number(x.before)) &&
			(x.after === undefined || Number(r.id) > Number(x.after)) &&
			(x.level === undefined || r.severity === x.level) &&
			(x.min === undefined || RANK[r.severity] >= RANK[x.min]) &&
			(text === undefined ||
				`${r.event} ${JSON.stringify(r.attributes)}`.toLowerCase().includes(text)) &&
			(x.conversation === undefined || r.conversation === x.conversation) &&
			(x.run === undefined || r.run === x.run) &&
			LOG_INDEX.every(
				(name) =>
					x[name] === undefined ||
					(Predicate.isObject(r.attributes) && r.attributes[name] === x[name])
			) &&
			(x.since === undefined || Date.parse(r.at) >= Date.parse(x.since)) &&
			(x.until === undefined || Date.parse(r.at) < Date.parse(x.until))
	);
	const limit = Math.min(Math.max(1, x.limit ?? 200), 200);
	return x.after === undefined
		? kept.toReversed().slice(0, limit)
		: kept.slice(0, limit).toReversed();
};
type DefaultPorts =
	| Logs
	| Files
	| Http
	| Images
	| Convert
	| Render
	| WebRead
	| Browser
	| Geo
	| Transport
	| DeadlinePort
	| Drivers
	| Ai;
/** Tests may also supply the optional file bundler, or a guest runner of their own. Only the default ports are always available. */
type TestPorts = DefaultPorts | Bundler | GuestIsolates;
/**
 * A resolved test workspace: the manifest and guest to run (the kit checks source or reads a release first), the database
 * it opens over the layered manifest, its guest runner and audit store, then seed data, time, host configuration and
 * native port overrides.
 */
type TestEngineBase<P extends TestPorts> = {
	manifest: EngineManifest;
	guest?: GuestProgram | undefined;
	/** The write callbacks the guest carries per verb: `'<model>.create'`, `'<model>.update'`, `'<model>.delete'`. */
	transforms?: Iterable<string> | undefined;
	/** A release verified by read_artifact; public HTTP requests execute its isolated server programs. */
	artifact?: Artifact | undefined;
	db: (m: EngineManifest) => Layer.Layer<TenantDb, KitFailure>;
	guests: GuestIsolatesPort;
	/** The audit facility's store; `fakes.audit` reads its records. */
	audit: { readonly port: AuditPort; readonly records: ReadonlyMap<string, AuditRecord> };
	now?: string;
	secrets_key?: Redacted.Redacted<Uint8Array>;
	ports?: Layer.Layer<P, KitFailure>;
	fakes?: Ai extends P ? { ai?: never } : { ai?: CassetteOptions };
	links?: null;
	/**
	 * Automations whose schedules never fire in this workspace: a test of other mechanisms does not pay for them (an AI
	 * automation's weekly run, which a test host with no model only refuses). A test still starts one by hand.
	 */
	crons_off?: readonly string[];
	/** The integration providers `integrations.pair` pairs an instance with (a test's fake provider). */
	providers?: readonly Provider[];
	host?: Partial<ShellHostConfig> & {
		envoys?: ShapeOf<typeof EnvoyConfig>;
		agent?: ShapeOf<typeof AgentHost>;
	};
};
type TestEngineSeed =
	| {
			/** Rows loaded with their assets; mutually exclusive with `seed`. */
			pack: (m: EngineManifest) => Effect.Effect<Pack, KitFailure>;
			seed?: never;
	  }
	| {
			pack?: undefined;
			seed?: 'none' | SeedPack;
	  };
type TestEngineOptions<P extends TestPorts> = TestEngineBase<P> & TestEngineSeed;
/** A scoped workspace's test controls: create callers, inspect native rows and port observations, advance its clock, run due work, and exercise real HTTP and integration entry points. */
type Kit = {
	readonly manifest: EngineManifest;
	/** The verified artifact hash, or the explicit in-memory test release. */
	readonly release: string;
	readonly db: TenantDbShape;
	/** A write callback's native stored reader (`ctx.query`), unscoped, in this workspace. */
	readonly stored_query: KitQuery;
	/** Fail the next single request containing all named query roots. Other reads continue normally. */
	fail_next_read(
		roots: readonly [string, ...string[]],
		message: string
	): Effect.Effect<void, KitInvalid>;
	/** An automation's native batch writer, under this caller's authority. */
	body_acts(who: Holder | Authority): Effect.Effect<KitAct, FuselageError>;
	readonly fakes: Fakes;
	/**
	 * The workspace's real integration sync runner: `read` runs a remote sync's read, `deliver` drains committed writes, `write`
	 * commits one page of rows as `read` answers them (`$id`, `$version`, `$deleted` and fields) exactly as a read run
	 * commits a page, without the read body (`instance` defaults to the sync's one instance; a refused page fails with
	 * the act's failure), and `test` runs an instance's integration `test` body.
	 */
	readonly syncs: {
		read(
			name: string,
			options?: { readonly instance?: string; readonly partition?: string }
		): Effect.Effect<{ readonly pages: number }, EngineError | KitInvalid>;
		deliver(): Effect.Effect<{ readonly delivered: number }, EngineError | KitInvalid>;
		write(
			name: string,
			rows: readonly Json[],
			options?: { readonly instance?: string }
		): Effect.Effect<void, ActFailure | EngineError | KitInvalid>;
		test(instance: string): Effect.Effect<void, EngineError>;
	};
	/**
	 * The host's integration links over `providers`: `pair` pairs an instance as the settings page does (its provider
	 * writes the credential and status), `may` answers whether `who` may manage it (`null`: no such instance).
	 */
	readonly integrations: {
		pair(
			instance: string,
			input: Json
		): Effect.Effect<void, EngineError | PortFailure | SendRefused>;
		may(
			who: Holder | Authority,
			instance: string
		): Effect.Effect<boolean | null, EngineError | PortFailure | SendRefused>;
	};
	readonly count: { readonly reads: number; readonly writes: number; reset(): void };
	readonly clock: { now(): string; set(instant: string): void; advance(value: string): void };
	readonly admin: Holder;
	member(
		policies: readonly string[],
		over?: Partial<Extract<EngineActor, { kind: 'member' }>>
	): Holder & { readonly id: string };
	/** A caller under `who`; a member's teams scope as a sign-in's do: each team and every team under it. */
	as(who: Holder | Authority): Effect.Effect<Caller, FuselageError>;
	visitor(app: string, options?: { readonly ip?: string }): Effect.Effect<Caller, FuselageError>;
	/** The row as it stands now, as the `{ id, revision }` an update's or a delete's `target` takes. */
	target<C extends string>(
		model: Is<C, ModelName>,
		id: NoInfer<Id<C>>
	): Effect.Effect<{ readonly id: Id<C>; readonly revision: number }, EngineError>;
	/** A sign-in by `address`, as a host's: an invited (or signing-up) newcomer joins, writing `sys_user` and waking its listeners. */
	sign_in(address: string): Effect.Effect<Authority, KitFailure>;
	/**
	 * Fires crons due at the clock and drains every run due at it, chained runs included; dies if work stays due. Fails
	 * with the runs that failed in this call (`RunsFailed`): a test that expects one flips it,
	 * `yield* Effect.flip(t.run_due())`.
	 */
	run_due(): Effect.Effect<void, RunsFailed>;
	/** True when no `fus_timer` row and no queued/running `sys_run` row is pending (optionally filtered to one automation). */
	quiet(automation?: string): Effect.Effect<boolean, EngineError>;
	/**
	 * Steps the virtual clock day-by-day from `from` (ISO date or instant) for `days` days, running `run_due()` at each day
	 * and invoking `fn(dayIso, index)` if supplied. It ends at the first day a run fails, as `run_due` does.
	 */
	walk(
		options: { readonly from: string; readonly days: number },
		fn?: (day: string, index: number) => Effect.Effect<void, EngineError>
	): Effect.Effect<void, RunsFailed | EngineError>;
	/**
	 * The host dies as `runId` ends, before its end is recorded: nothing more reaches the database, no retry runs, and the
	 * run stays `running` for its lease to reclaim (`run_due` past the lease) to rerun from the start. Every other run in
	 * flight in that wake dies with it and waits for its lease the same way. Fails when `runId` is not claimed in this
	 * wake: a run queued behind a running one (a crashed one included) waits for that one's lease before it can be crashed.
	 */
	crash(runId: string): Effect.Effect<void, KitFailure>;
	/** Waits for background work to go quiet. It runs nothing queued: `run_due` runs model effects and started automations. */
	settled(): Effect.Effect<void>;
	/** Inbound conversation messages through the instance's link; a message the engine cannot decode fails the call. */
	receive(
		instance: string,
		messages: Json | readonly Json[],
		options?: { readonly history?: true; readonly bins?: readonly Uint8Array[] }
	): Effect.Effect<void, EngineError | KitInvalid>;
	/** Any other event a driver hands the engine: a delivery report, a cleared chat, presence, an outbound reference. */
	event(
		instance: string,
		event: Exclude<DriverEvent, { kind: 'messages' | 'invalidate' }>
	): Effect.Effect<void, EngineError>;
	/** Real native HTTP routes, including isolated public SSR when acquired from an artifact. */
	handle(request: Request, options?: { readonly address?: string }): Effect.Effect<Response>;
	session(id: string): Effect.Effect<string, KitFailure>;
};
/** The engine, database, host, shell and port services made available alongside `TestWorkspace` by its layer. */
type WorkspaceServices =
	| EngineServices
	| SecureRandom.SecureRandom
	| TenantDb
	| FuselageHost
	| DefaultPorts
	| Keys
	| GuestIsolates
	| Docs
	| FileSystem.FileSystem
	| Path.Path
	| Activation
	| ShellConfig
	| HostIdentity
	| Turnstile
	| SessionAuthority;

const outcomes = ActReply.fields.outcome.pipe(Schema.toTaggedUnion('kind')).cases;
const jobHandle = Schema.Struct({ id: Schema.String, automation: Schema.String });
/** A queued automation's actual native receipt, suitable as a `run` result decoder. */
const JobResult = Schema.Union([
	outcomes.pending_approval,
	Schema.Struct({ ...outcomes.committed.fields, output: jobHandle })
]);
/** A native query row's fixed metadata; its manifest-dependent fields retain their decoded values. */
const NativeReadRow = Schema.StructWithRest(
	Schema.Struct({
		id: Schema.String,
		$distance: Schema.optionalKey(Schema.Number),
		...RowStateFields
	}),
	[Schema.Record(Schema.String, Schema.Unknown)]
);
type NativeReadRow = typeof NativeReadRow.Type;

/** Native results use the host's catalogue and kind codecs. */
const nativeAnswers = (manifest: EngineManifest) => {
	const m = layered(manifest),
		cat = catalog(m);
	const absent = Schema.Null;
	const kind = (spec: Kind): Schema.Decoder<unknown> => output_schema(m, spec);
	const identity = (model: string) => {
		const info = cat.models.get(model);
		if (info === undefined) throw new KitInvalid({ message: `unknown model '${model}'` });
		return info.fields.get('id')?.pg === 'uuid'
			? input_schema({ kind: 'ref', to: model }).pipe(Schema.decodeTo(Schema.String))
			: Schema.String;
	};
	const computedKinds = {
		text: input_schema({ kind: 'text' }),
		int: input_schema({ kind: 'int' }),
		decimal: input_schema({ kind: 'money' }),
		money: input_schema({ kind: 'money' }),
		bool: input_schema({ kind: 'bool' }),
		date: input_schema({ kind: 'date' }),
		instant: input_schema({ kind: 'instant' })
	};
	/** A field's native codec on `model`: a ref's id (or arc), its declared kind, a computed value or a system column. */
	const fieldCodec = (model: string, name: string): Schema.Decoder<unknown> => {
		const spec = m.models[model];
		const relation = m.relationships[`${model}.${name}`];
		const declared = spec?.fields[name],
			computed = spec?.computed?.[name];
		if (relation !== undefined) {
			const codec =
				typeof relation.to === 'string'
					? identity(relation.to)
					: Schema.Union(
							relation.to.map((target) =>
								Schema.Struct({ model: Schema.Literal(target), id: identity(target) })
							)
						);
			return relation.optional ? Schema.NullOr(codec) : codec;
		}
		if (declared !== undefined) return kind(declared);
		if (computed !== undefined) {
			const value = computedKinds[computed.kind];
			return spec === undefined || nullable_of_expr(computed.expr, spec)
				? Schema.NullOr(value)
				: value;
		}
		if (name === 'revision') return Schema.Int;
		if (name === 'created_at' || name === 'updated_at') return input_schema({ kind: 'instant' });
		if (name === 'created_by' || name === 'updated_by') return Schema.NullOr(identity('sys_user'));
		throw new KitInvalid({ message: `unknown field '${model}.${name}'` });
	};
	const loose = Schema.optionalKey(Schema.Record(Schema.String, Schema.Json));
	const decimals = Schema.optionalKey(
		Schema.Record(Schema.String, Schema.NullOr(input_schema({ kind: 'money' })))
	);
	/** One aggregate row of a read request's root or many-layer: bucket `key`, `count` and the measures. */
	const aggRow = Schema.Struct({
		key: loose,
		count: Schema.optionalKey(Schema.Number),
		sum: decimals,
		avg: decimals,
		min: loose,
		max: loose
	});
	/**
	 * One row of read layer `path` under `root`: `id`, any field of the layer's model (the host picks the exposed or named
	 * ones), and each named sub-layer under its relation name in place of the FK (a ref: the row or `null`; a many-relation:
	 * its rows, or its aggregate). Root rows carry `$distance` (an index search) and the row state.
	 */
	/** Every column of `model` but `id`, each optional (the host picks which come: the output's fields or the named ones). */
	const anyColumns = (model: string) => {
		const names = new Set<string>([
			...SYSTEM_COLUMNS,
			...Object.keys(m.models[model]?.fields ?? {}),
			...Object.keys(m.models[model]?.computed ?? {}),
			...Object.keys(m.relationships)
				.filter((key) => key.startsWith(`${model}.`))
				.map((key) => key.slice(model.length + 1))
		]);
		names.delete('id');
		return Object.fromEntries(
			[...names].map((name): [string, Schema.optionalKey<Schema.Decoder<unknown>>] => {
				return [name, Schema.optionalKey(fieldCodec(model, name))];
			})
		);
	};
	/** A record's revisions (`history`), oldest first: each one's number, instant, actor, cause and changed fields. */
	const revisions = (model: string) =>
		Schema.Array(
			Schema.Struct({
				...KitRevision.fields,
				changed: Schema.Struct(anyColumns(model))
			})
		);
	const requestRow = (
		root: string,
		path: string,
		named: ReadPlan[string]
	): Schema.Decoder<NativeReadRow> => {
		const model = layers(m)[root]?.[path];
		if (model === undefined)
			throw new KitInvalid({ message: `'${path}' is not a read layer ${root} declares` });
		const columns: Record<
			string,
			Schema.Decoder<unknown> | Schema.optionalKey<Schema.Decoder<unknown>>
		> = anyColumns(model);
		for (const [sub, layer] of Object.entries(named)) {
			const name = sub.slice(path.length + 1);
			if (!sub.startsWith(`${path}.`) || name.includes('.')) continue;
			columns[name] =
				layer.aggregate !== undefined
					? layer.aggregate.by === undefined
						? aggRow
						: Schema.Array(aggRow)
					: m.relationships[`${model}.${name}`] !== undefined
						? Schema.NullOr(requestRow(root, sub, named))
						: Schema.Array(requestRow(root, sub, named));
		}
		return Schema.Struct(
			path === root
				? {
						id: identity(model),
						...columns,
						$distance: Schema.optionalKey(Schema.Number),
						...RowStateFields
					}
				: { id: identity(model), ...columns, $label: RowStateFields.$label }
		);
	};
	/** A read request's answer: per root a page of layer rows, or its aggregate (a page of buckets with `by`). */
	const requestAnswer = (request: unknown) => {
		const plan = Result.match(
			Result.flatMap(decode_read_request(request), (json) => plan_read_request(json, m.exposures)),
			{
				onSuccess: (value) => value,
				onFailure: (message) => {
					throw new KitInvalid({ message });
				}
			}
		);
		return Schema.Struct(
			Object.fromEntries(
				Object.entries(plan).map(([root, named]) => {
					const aggregate = named[root]?.aggregate;
					return [
						root,
						aggregate === undefined
							? page(requestRow(root, root, named))
							: aggregate.by === undefined
								? aggRow
								: page(aggRow)
					] as const;
				})
			)
		);
	};
	const page = <A>(member: Schema.Decoder<A>) =>
		Schema.Struct({
			rows: Schema.Array(member),
			next: Schema.optionalKey(Schema.NullOr(Schema.String)),
			total: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
		});
	const records = Schema.Array(
		Schema.Union(
			[...cat.exposures.keys()].map((model) =>
				Schema.Struct({
					model: Schema.Literal(model),
					id: identity(model),
					revision: Schema.Int
				})
			)
		)
	);
	const outputOf = (name: string) => {
		const dot = name.lastIndexOf('.'),
			model = name.slice(0, dot),
			callable = name.slice(dot + 1);
		return callable === 'import'
			? Schema.Struct({
					rows: Schema.Array(
						Schema.Struct({
							index: Schema.NullOr(Schema.Int),
							id: Schema.NullOr(identity(model)),
							action: Schema.Literals(['created', 'updated', 'kept', 'skipped', 'deleted'])
						})
					)
				})
			: absent;
	};
	const pendingApproval = Schema.Struct({
		...outcomes.pending_approval.fields,
		records
	});
	const startCodec = Schema.Union([
		pendingApproval,
		Schema.Struct({
			...outcomes.committed.fields,
			output: jobHandle,
			records
		})
	]);
	const mapCodec = (acts: ActMap) =>
		Schema.Union([
			pendingApproval,
			Schema.Struct({
				...outcomes.committed.fields,
				output: Schema.Struct(
					Object.fromEntries(Object.keys(acts).map((name) => [name, outputOf(name)]))
				),
				records
			})
		]);
	/** A decoder's values under the static type their request names; the refinement is the decoder's own type side. */
	const claimed = <A>(schema: Schema.Decoder<unknown>) => {
		const valid = Schema.is(Schema.toType(schema));
		return schema.pipe(Schema.decodeTo(Schema.declare((value: unknown): value is A => valid(value))));
	};
	/** The returned value's type comes from its actual decoder. */
	const native = <A>(make: () => Schema.Decoder<A>, value: unknown) =>
		Effect.gen(function* () {
			const schema = yield* Effect.try({
				try: make,
				catch: (error) =>
					error instanceof KitInvalid
						? error
						: FuselageError.make(
								'bad_answer',
								'decode',
								error instanceof Error ? error.message : String(error),
								error
							)
			});
			return yield* Schema.decodeUnknownEffect(schema)(value);
		});
	return {
		/** A read request's answer, per root, as native values under the request's own answer type. */
		read: <const R extends ReadRequestBase>(request: ReadRequest<R>, value: unknown) =>
			native(() => claimed<ReadAnswer<R>>(requestAnswer(request)), value),
		/** The same answer for a request no generated name types (`wire_query`). */
		wire: (request: unknown, value: unknown) => native(() => requestAnswer(request), value),
		history: <C>(model: string, value: unknown) =>
			native(() => claimed<KitHistory<C>>(revisions(model)), value),
		run: <A = unknown>(name: string, value: unknown) =>
			Effect.gen(function* () {
				const automation = m.automations[name];
				if (automation?.mode !== 'call') return yield* native(() => claimed<A>(startCodec), value);
				const result = yield* Schema.decodeUnknownEffect(
					Schema.Struct({ kind: Schema.Literal('committed'), output: Schema.Unknown })
				)(value);
				return yield* native(() => claimed<A>(output_schema(m, automation.output)), result.output);
			}),
		map: <const A extends ActMap>(value: unknown, input: KitActInput<A>) =>
			native(() => claimed<KitActAnswer<A>>(mapCodec(input)), value),
		queued: (value: unknown) => native(() => startCodec, value)
	};
};
/** The address the kit's sign-ins come from. */
const KIT_IP = '127.0.0.1';
const invalid = (e: unknown) =>
	new KitInvalid({ message: e instanceof Error ? e.message : String(e) });
/** Explicit fixture callbacks activate the same per-verb markers that compiled model declarations carry. */
function markedTransforms(manifest: EngineManifest, names: ReadonlySet<string>): EngineManifest {
	if (names.size === 0) return manifest;
	const exposures = { ...manifest.exposures };
	for (const name of names) {
		const dot = name.lastIndexOf('.'),
			model = name.slice(0, dot),
			verb = name.slice(dot + 1),
			spec = exposures[model];
		if (dot < 1 || (verb !== 'create' && verb !== 'update' && verb !== 'delete'))
			throw new KitInvalid({
				message: `TestWorkspace transform '${name}' must name '<model>.create', '<model>.update' or '<model>.delete'.`
			});
		const declared = spec?.[verb];
		if (spec === undefined || declared === undefined)
			throw new KitInvalid({
				message: `TestWorkspace transform '${name}' has no declared write verb.`
			});
		exposures[model] = { ...spec, [verb]: { ...declared, transform: true } };
	}
	return { ...manifest, exposures };
}
const node = NodeChildProcessSpawner.layer.pipe(
	Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeCrypto.layer))
);

/** A deterministic, zero-cost System 1 responder for tests: prefer the `respond` choice, otherwise the first choice, and return zero scores. */
const respond_system_1: Ai['Service']['ask'] = (request) =>
	Effect.sync(() => ({
		cost_usd: 0,
		provider: 'test',
		answers: Object.fromEntries(
			Object.entries(request.questions).map(([id, question]) => [
				id,
				question.type === 'noul'
					? { type: 'noul', noul: 0 }
					: question.type === 'choice'
						? {
								type: 'choice',
								choice: Object.hasOwn(question.criteria, 'respond')
									? 'respond'
									: (Object.keys(question.criteria)[0] ?? ''),
								confidence: 1,
								probabilities: {}
							}
						: { type: 'score', score: 0, level: 0, confidence: 1, probabilities: {}, legend: {} }
			])
		)
	}));
/** The kit's providers list no models: a test names a cassette's class. */
const unlisted = async () => ({ models: [], default: 'default' });
/** Schema-decoded cassettes as the intelligence group's `system1` and `system2`. */
const cassette_ai = (options: CassetteOptions) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const turns = new Map<string, AiResponse[]>();
		for (const [modelClass, record] of Object.entries(options.cassette)) {
			const raw =
				typeof record === 'string'
					? (yield* Schema.decodeUnknownEffect(
							Schema.fromJsonString(Schema.Struct({ turns: Schema.Array(Schema.Unknown) }))
						)(yield* fs.readFileString(record))).turns
					: record;
			const decoded: AiResponse[] = [];
			for (const [turn, value] of raw.entries())
				decoded.push(
					yield* Schema.decodeUnknownEffect(AiPortResponseSchema)(value).pipe(
						Effect.mapError(
							() =>
								new KitInvalid({
									message: `cassette: '${modelClass}' turn ${turn} is not an AiResponse`
								})
						)
					)
				);
			turns.set(modelClass, decoded);
		}
		const requests: AiRequest[] = [];
		const ask = options.sys_1 ?? respond_system_1;
		const system1: AiPort['sys_1'] = {
			ask: (request, signal, model) => Effect.runPromise(ask(request, model), { signal }),
			catalog: unlisted
		};
		const system2: AiPort['sys_2'] = {
			models: [...turns.keys()],
			catalog: async () => ({
				models: [...turns.keys()].map((id) => ({ id, label: id })),
				default: 'default'
			}),
			infer: async (request, _signal, onDelta) => {
				requests.push(request);
				const next = turns.get(request.model)?.shift();
				// an exhausted cassette is the fixture's own refusal, never a provider blip to wait out
				if (next === undefined)
					throw new FacilityFailure({
						kind: 'invalid',
						message: `cassette: '${request.model}' has no turn left (${requests.length} requests played)`
					});
				if (typeof next.content === 'string' && next.content !== '') onDelta?.(next.content);
				return next;
			}
		};
		return {
			requests,
			remaining: () => Object.fromEntries([...turns].map(([name, list]) => [name, list.length])),
			system1,
			system2
		};
	}).pipe(Effect.provide(node), Effect.mapError(invalid));

/** The transport ABI bodies the kit's host records as `fakes.sent`. */
const MailBody = Schema.Struct({
	to: Schema.String,
	subject: Schema.String,
	text: Schema.String,
	html: Schema.optionalKey(Schema.String),
	link: Schema.optionalKey(Schema.String)
});
const SmsBody = Schema.Struct({ to: Schema.String, text: Schema.String });
const PushBody = Schema.Struct({
	id: Schema.String,
	subscription: Schema.Struct({
		kind: Schema.Literals(['web', 'apns']),
		endpoint: Schema.String,
		keys: Schema.Json
	}),
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
	path: Schema.String
});

/** A test workspace's controls, as the layer from `test_engine` provides them; the kit's `TestWorkspace` is this service. */
export class TestEngine extends Context.Service<TestEngine, Kit>()(
	'@norbital-ai/fuselage/tooling/TestEngine'
) {
	/** A queued automation's actual native receipt, suitable as a `run` result decoder. */
	static readonly JobResult = JobResult;
	/** A native query row's fixed metadata; its manifest-dependent fields retain their decoded values. */
	static readonly NativeReadRow = NativeReadRow;
	/** A deterministic, zero-cost System 1 responder: the `respond` choice, else the first choice, and zero scores. */
	static readonly respond_system_1 = respond_system_1;
}

/**
 * A whole workspace host in scope: the database, engine, identity, shell and native HTTP routes over the kit's fake ports,
 * the same routes a deployed workspace serves. The kit's `TestWorkspace.layer` resolves a root or a release first.
 */
export const test_engine = <P extends TestPorts = never>(
	options: TestEngineOptions<P>
): Layer.Layer<TestEngine | WorkspaceServices, KitFailure> =>
	Layer.effectContext(
		Effect.gen(function* () {
			const { artifact, guest } = options;
			const seed = options.seed ?? 'none';
			const callbacks = new Set(options.transforms);
			const m = layered(
					yield* Effect.try({
						try: () => markedTransforms(options.manifest, callbacks),
						catch: invalid
					})
				),
				count = {
					reads: 0,
					writes: 0,
					reset() {
						count.reads = 0;
						count.writes = 0;
					}
				};
			yield* boot_triggers(m);
			const dbContext = yield* Layer.build(options.db(m)),
				inner = Context.get(dbContext, TenantDb);
			const members = yield* Semaphore.make(1),
				pending: Sql[] = [];
			type CrashState =
				| { readonly _tag: 'idle' }
				| { readonly _tag: 'armed'; readonly runId: string }
				| { readonly _tag: 'crashed' };
			let crashState: CrashState = { _tag: 'idle' };
			const readCrashState = (): CrashState => crashState;
			// a crash is the process dying, not a failed statement: no retry or recovery runs, and nothing more reaches
			// the database until the next boot
			const crashBoundary = (statements: readonly Sql[]) =>
				Effect.suspend(() => {
					const current = crashState;
					if (current._tag === 'idle') return Effect.void;
					if (
						current._tag === 'armed' &&
						!statements.some(
							(statement) =>
								/UPDATE sys_run s SET state = \$/.test(statement.text) &&
								JSON.stringify(statement.params).includes(current.runId)
						)
					)
						return Effect.void;
					crashState = { _tag: 'crashed' };
					return Effect.die(
						new KitInvalid({ message: 'crash: the host died before the run recorded its end' })
					);
				});
			const flush = Semaphore.withPermit(members)(
				Effect.gen(function* () {
					while (pending.length > 0) {
						const sql = pending[0];
						if (sql === undefined) break;
						yield* inner.write(sql);
						pending.shift();
					}
				})
			);
			const db = TenantDb.typed({
				read: (statements) =>
					Effect.gen(function* () {
						yield* flush;
						count.reads++;
						return yield* inner.read(statements);
					}),
				write: (statement, lock) =>
					Effect.gen(function* () {
						yield* flush;
						yield* crashBoundary([statement]);
						count.writes++;
						return yield* inner.write(statement, lock);
					}),
				// one act commits as one native batch: it counts as one write, as a single statement always has
				transaction: (batch) =>
					Effect.andThen(flush, crashBoundary(batch.statements)).pipe(
						Effect.andThen(Effect.sync(() => count.writes++)),
						Effect.andThen(inner.transaction(batch))
					)
			});
			let now = options.now ?? '2026-09-25T10:00:00.000Z';
			// the host's cron clock, stepped by `run_due`: a slot at or before this instant has had its turn
			let cronsThrough = Date.parse(now);
			const ranSlots = new Set<string>();
			const liveClock = Context.get(Context.empty(), Clock.Clock);
			// engine sleeps (debounce, wake and refresh timers) wait on this virtual time: `set`/`advance` wakes them, never the wall clock
			const sleepers = new Set<{ readonly at: number; readonly wake: () => void }>();
			// fibers a clock step woke that have not yet slept again or ended: `run_due` and `settled` wait for them, so work
			// a step made due (a debounce timer, a heartbeat) finishes before the host's own due work looks at the rows
			const woken = new Set<Fiber.Fiber<unknown, unknown>>(),
				observed = new WeakSet<Fiber.Fiber<unknown, unknown>>();
			const failedRuns = inner.rows(FailedRun, {
				text: `SELECT id::text AS id, automation, error->>'message' AS error FROM sys_run WHERE state = 'failed'`,
				params: []
			});
			const quiet = Effect.callback<void>((resume) => {
				const settle = () => (woken.size > 0 ? setImmediate(settle) : resume(Effect.void));
				settle();
			});
			const wakeDue = () => {
				const at = Date.parse(now);
				for (const s of [...sleepers].toSorted((a, b) => a.at - b.at))
					if (s.at <= at) {
						sleepers.delete(s);
						s.wake();
					}
			};
			const clock: Clock.Clock = {
				monotonicTimeNanosUnsafe: () => liveClock.monotonicTimeNanosUnsafe(),
				monotonicTimeNanos: liveClock.monotonicTimeNanos,
				sleep: (duration) => {
					const ms = Duration.toMillis(duration);
					if (ms <= 0) return Effect.yieldNow;
					return Effect.withFiber((fiber) => {
						woken.delete(fiber);
						return Effect.callback<void>((resume) => {
							const sleeper = {
								at: Date.parse(now) + ms,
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
				},
				currentTimeMillisUnsafe: () => Date.parse(now),
				currentTimeMillis: Effect.sync(() => Date.parse(now)),
				currentTimeNanosUnsafe: () => BigInt(Date.parse(now)) * 1_000_000n,
				currentTimeNanos: Effect.sync(() => BigInt(Date.parse(now)) * 1_000_000n)
			};
			const auditStore = options.audit;
			const f: Fakes = {
				audit: auditStore.records,
				files: { blobs: new Map(), origin: new Map() },
				deadlines: { announced: [], settled: [] },
				sent: [],
				links: {
					sent: [],
					typed: [],
					answer: (instance) => Port.unavailable('link', `'${instance}' has no link`),
					page: (instance) => Port.unavailable('link', `'${instance}' has no link`)
				},
				logs: []
			};
			const overrides = options.ports === undefined ? undefined : yield* Layer.build(options.ports);
			if (
				options.fakes?.ai !== undefined &&
				overrides !== undefined &&
				Option.isSome(Context.getOption(overrides, Ai))
			)
				return yield* new KitInvalid({
					message: 'TestWorkspace: provide an Ai port or fakes.ai, not both'
				});
			const cassette =
				options.fakes?.ai === undefined ? undefined : yield* cassette_ai(options.fakes.ai);
			const fakes: Fakes = {
				...f,
				...(cassette === undefined
					? {}
					: { ai: { requests: cassette.requests, remaining: cassette.remaining } })
			};
			const {
				envoys: envoyConfig,
				agent: agentConfig,
				secure: hostSecure,
				...shellConfig
			} = options.host ?? {};
			const public_url = shellConfig.public_url ?? 'http://localhost';
			const secure = hostSecure ?? new URL(public_url).protocol === 'https:';
			const record = (message: TransportMessage) => {
				f.sent.push(message);
				return { provider_id: `${message._tag}:${f.sent.length}` };
			};
			const transport = (decode: (value: unknown) => Promise<TransportMessage>): TransportPort => ({
				send: async (_kind, value) => record(await decode(value))
			});
			const mail = transport(async (value) => ({
				_tag: 'Mail',
				...(await Schema.decodeUnknownPromise(MailBody)(value))
			}));
			const sms = transport(async (value) => ({
				_tag: 'Sms',
				...(await Schema.decodeUnknownPromise(SmsBody)(value))
			}));
			const push = transport(async (value) => ({
				_tag: 'Push',
				...(await Schema.decodeUnknownPromise(PushBody)(value))
			}));
			const phone = logged_phone(() => {}, true);
			const files: FilesPort = {
				put: async (bytes, meta) => {
					const key = randomUUID();
					f.files.blobs.set(key, bytes);
					return {
						key,
						bytes: bytes.byteLength,
						sha256: createHash('sha256').update(bytes).digest('hex'),
						mime: meta.mime
					};
				},
				get: async (key, max) => {
					const bytes = f.files.blobs.get(key);
					if (bytes === undefined)
						throw new FacilityFailure({ kind: 'invalid', message: 'the file is not stored' });
					if (bytes.byteLength > max)
						throw new FacilityFailure({
							kind: 'invalid',
							message: `the file is over ${max} bytes`
						});
					return bytes;
				},
				url: async (key) => `memory://${key}`,
				remove: async (key) => {
					f.files.blobs.delete(key);
				},
				// the host's rule without the network: media or a data file by its first bytes, anything else refused
				download: async (url) => {
					const bytes = f.files.origin.get(url);
					if (bytes === undefined)
						throw new FacilityFailure({
							kind: 'upstream',
							message: 'The URL answered 404.',
							status: 404
						});
					const name = url.split(/[?#]/)[0]?.split('/').at(-1) || 'download',
						head = bytes.subarray(0, DOWNLOAD.headBytes),
						mime = media_type(head) ?? data_type(head, name);
					if (mime === undefined)
						throw new FacilityFailure({
							kind: 'invalid',
							message:
								'The file is neither media (an image, audio, video, a PDF or an HTML page) nor a data file (csv or tsv by its name, xlsx, docx, pptx or zip); nothing was stored.'
						});
					const key = randomUUID();
					f.files.blobs.set(key, bytes);
					return {
						key,
						bytes: bytes.byteLength,
						sha256: createHash('sha256').update(bytes).digest('hex'),
						mime,
						name
					};
				}
			};
			// a member the test scripts nothing for answers as an absent one does
			const scripted = (facility: string) =>
				Promise.reject({
					kind: 'unavailable',
					facility,
					reason: `the host provides no ${facility}`
				});
			// the kit is a host like any other: one `Facilities` record, its needs check, the shared ABI adapters
			const facilities: Facilities = {
				storage: { database: tenant_db_port(db), files },
				logs: {
					runtime: {
						write: (event) => {
							f.logs.push({ ...event, id: String(f.logs.length + 1) });
						},
						query: async (query) => read_log_rows(f.logs, query)
					},
					audit: auditStore.port
				},
				transactional: {
					mail,
					sms,
					phone,
					push: () => push,
					challenge: { site_key: 'dev', verify: async (token) => token === 'dev-pass' },
					fixed_codes: true
				},
				intelligence: {
					// the deterministic decision a cassette also starts from: a workspace with an `ai` block needs system1
					system1: cassette?.system1 ?? {
						ask: (request, signal) => Effect.runPromise(respond_system_1(request), { signal }),
						catalog: unlisted
					},
					system2: cassette?.system2 ?? {
						models: [],
						catalog: unlisted,
						infer: () => scripted('ai')
					},
					embed: { embed: () => scripted('ai.embed') }
				},
				ports: {
					webhooks: { public_url },
					outbound: {
						http: loopback_http_port,
						tcp: loopback_tcp_port
					}
				},
				keys: keys_port(
					options.secrets_key === undefined ? randomBytes(32) : Redacted.value(options.secrets_key)
				)
			};
			const missing = unmet(m.needs, facilities);
			if (missing.length > 0)
				return yield* new KitInvalid({
					message: `TestWorkspace: the bundle needs ${missing.join(', ')}, which the test host leaves off`
				});
			const links =
				options.links === null
					? Drivers.fromAbi(off)
					: Layer.succeed(Drivers, {
							available: true,
							send: (instance, message, attachments) =>
								Effect.sync(() => {
									f.links.sent.push({
										instance,
										message,
										...(attachments === undefined ? {} : { attachments })
									});
									return { provider_id: `${instance}:${f.links.sent.length}` };
								}),
							typing: (instance, to, on) =>
								Effect.sync(() => {
									f.links.typed.push({ instance, to, on });
								}),
							unpaced: true,
							request: (instance, op) => f.links.answer(instance, op),
							read: (instance, sync, partition, cursor) =>
								f.links.page(instance, sync, partition, cursor),
							changed: () => Effect.void
						});
			const native = node_ports(artifact === undefined ? {} : { release: artifact.dir });
			const ports = Layer.mergeAll(
				facility_layers(facilities),
				GuestIsolates.fromAbi(options.guests),
				links,
				Images.fromAbi(native.images),
				// without a release, the docs directory stands in for one: only its `../docs/` reads are made
				Docs.fromAbi(
					native.artifact ?? artifact_port(fileURLToPath(DOCS_DIR), fileURLToPath(DOCS_DIR))
				),
				Convert.fromAbi(off),
				Render.fromAbi(off),
				WebRead.fromAbi(off),
				Browser.fromAbi(off),
				Geo.fromAbi(off),
				Layer.succeed(DeadlinePort, {
					announce: (scope, at) =>
						Effect.sync(() => {
							f.deadlines.announced.push({ scope, at });
						}),
					settle: (scope, at) =>
						Effect.sync(() => {
							f.deadlines.settled.push({ scope, at });
						}),
					teardown: () => Effect.void
				})
			);
			const hostPorts =
				overrides === undefined ? ports : Layer.merge(ports, Layer.succeedContext(overrides));
			const identityHost: IdentityHost = yield* make_identity_host({
				audit: yield* audit_shape(auditStore.port).pipe(Effect.provide(NodeCrypto.layer)),
				db,
				now: Effect.sync(() => new Date(now)),
				windows: new RateWindows(),
				keys: yield* load_keys(db),
				mail,
				sms,
				phone,
				dev_sink: true,
				public_url,
				locale: m.workspace.locale,
				writes: triggers_of(m).writes,
				...(signup_of(m) === undefined ? {} : { signup: signup_of(m) })
			}).pipe(Effect.provide(NodeCrypto.layer));
			const findModules = (start: string): string | undefined => {
				let dir = start;
				for (;;) {
					const candidate = join(dir, 'node_modules');
					if (existsSync(join(candidate, '@norbital-ai', 'fuselage'))) return candidate;
					const parent = dirname(dir);
					if (parent === dir) return undefined;
					dir = parent;
				}
			};
			const defaultTypeService =
				agentConfig?.typeService !== undefined
					? agentConfig.typeService
					: yield* Effect.gen(function* () {
							const modules =
								(artifact === undefined ? undefined : findModules(artifact.dir)) ??
								findModules(dirname(fileURLToPath(import.meta.url)));
							const scripts =
								modules === undefined
									? null
									: script_workspace(
											artifact?.artifact.hash ?? 'test',
											// a manifest alone has no files: each request brings the names written from it
											artifact === undefined ? modules : join(artifact.dir, 'workspace'),
											modules
										);
							// the suite's machine is shared by its other files: a slow check is no fault of the script's; and the
							// compiler is a real process, whatever time the test makes it
							const checker = yield* makeScriptChecker({ limitMs: 60_000 }).pipe(
								Effect.provideService(Clock.Clock, liveClock)
							);
							return typing_port(checker, () => scripts);
						});
			const base = Layer.mergeAll(
				Layer.succeed(HostIdentity, identityHost),
				node,
				Layer.succeed(EnvoyConfig, envoyConfig ?? {}),
				Layer.effect(
					AgentHost,
					with_browser({
						typeService: defaultTypeService,
						...agentConfig,
						nativeFeedback: shellConfig.feedback === undefined && shellConfig.live === undefined
					})
				).pipe(Layer.provide(hostPorts)),
				hostPorts,
				Layer.succeed(TenantDb, db),
				Layer.succeed(Clock.Clock, clock),
				Layer.succeed(Activation, {
					scope: 'test',
					epoch: '',
					release: artifact?.artifact.hash ?? 'test',
					public_url,
					guest: Option.fromNullishOr(guest),
					...(shellConfig.live === undefined ? {} : { preview: true as const })
				})
			);
			if (options.pack !== undefined && options.seed !== undefined)
				return yield* new KitInvalid({
					message: 'TestWorkspace: provide pack or seed, not both'
				});
			const pack = options.pack === undefined ? undefined : yield* options.pack(m);
			if (pack !== undefined) {
				const portContext = yield* Layer.build(hostPorts);
				yield* pack_asset_loader(db, m, source_of(pack), Context.get(portContext, Files), now).pipe(
					Effect.flatMap((loader) => drain(loader.step)),
					Effect.provide(node)
				);
			} else if (typeof seed === 'object' && Object.keys(seed).length > 0) {
				if (IDENTITY.some((model) => seed[model] !== undefined)) {
					const pack: Pack = {
						dir: '',
						rows: seed,
						meta: {
							format: 1,
							name: 'test',
							hash: '',
							start: [],
							assets: [],
							rows: Object.fromEntries(
								Object.entries(seed).map(([name, rows]) => [name, rows.length])
							)
						}
					};
					yield* load_pack(db, m, source_of(pack), now);
				} else {
					yield* restore(m, db, restore_source(seed), now);
					yield* reconcileTimers(m, db, now);
				}
			}
			// Decorate the workspace's real read service. The fixture has no dependency on generated SQL.
			const failures: { roots: readonly string[]; message: string }[] = [];
			const reads = Layer.effect(
				Reads,
				Effect.map(Reads, (actual) =>
					Reads.of({
						run: (batch, reader, bindings, from) =>
							Effect.suspend(() => {
								if (failures.length > 0) {
									for (const request of batch) {
										if (request.kind !== 'request') continue;
										const names = new Set(request.roots.map(({ root }) => root));
										const index = failures.findIndex(({ roots }) =>
											roots.every((name) => names.has(name))
										);
										if (index < 0) continue;
										const [failure] = failures.splice(index, 1);
										if (failure) return Effect.fail(DbError.make('XX000', failure.message));
									}
								}
								return actual.run(batch, reader, bindings, from);
							})
					})
				)
			).pipe(Layer.provide(ReadsLive));
			const engineContext = yield* Layer.build(
				EngineLive(m, undefined, reads).pipe(Layer.provideMerge(base))
			);
			const runs = Context.get(engineContext, Runs),
				live = Context.get(engineContext, Live),
				runHandlers = Context.get(engineContext, RunHandlers),
				envoys = Context.get(engineContext, Envoys),
				agents = Context.get(engineContext, Agents),
				channelTriage = Context.get(engineContext, ChannelTriage),
				throttle = Context.get(engineContext, SmartThrottle),
				integration = Context.get(engineContext, Conversations),
				syncs = Context.get(engineContext, Syncs);
			const cronsOff = new Set(options.crons_off ?? []);
			const scheduled = new Set((yield* runs.crons).map((entry) => entry.id));
			const notScheduled = [...cronsOff].filter((name) => !scheduled.has(name));
			if (notScheduled.length > 0)
				return yield* new KitInvalid({
					message: `TestWorkspace: crons_off names ${notScheduled.join(', ')}, which has no schedule in this workspace`
				});

			const shellBase = Layer.mergeAll(
				Layer.succeed(ShellConfig, {
					public_url,
					workspace: () => ({ name: 'Test', handle: 'test' }),
					secure,
					...shellConfig
				}),
				Layer.succeedContext(engineContext)
			);
			// built once, as a host does: what it holds lives as long as the workspace
			const shellContext = yield* Layer.build(shellBase);
			const authorities = new Map<string, Authority>();
			const resolve = yield* session_authority.pipe(
				Effect.provide(shellContext),
				Effect.provideService(TenantDb, db)
			);
			const session = Layer.succeed(SessionAuthority, {
				of: (request) => {
					const authority = authorities.get(request.headers['fuselage-test-authority'] ?? '');
					return authority === undefined
						? resolve(request).pipe(
								Effect.provide(shellContext),
								Effect.provideService(TenantDb, db)
							)
						: Effect.succeed(Option.some(authority));
				}
			});
			const hostContext = yield* Layer.build(
				FuselageHostLive.pipe(
					Layer.provideMerge(session),
					Layer.provideMerge(ShellRoutes),
					Layer.provideMerge(Layer.succeedContext(shellContext))
				)
			);
			const host = Context.get(hostContext, FuselageHost);
			const manager = yield* integration_links({
				providers: options.providers ?? [],
				enter: (work) => work.pipe(Effect.provide(hostContext)),
				admit: (work) => work.pipe(Effect.provide(hostContext)),
				credentials: yield* credentials(db, Context.get(engineContext, Secrets)).pipe(
					Effect.provide(NodeCrypto.layer)
				),
				public_url,
				tcp: loopback_tcp_port,
				log: () => {}
			}).pipe(Effect.provide(NodeCrypto.layer));
			const renderer =
				artifact === undefined
					? Option.none()
					: Option.some(
							Context.get(
								yield* Layer.build(
									public_pages(artifact).pipe(Layer.provide(Layer.succeedContext(hostContext)))
								).pipe(Effect.mapError(invalid)),
								PublicPages
							)
						);
			const handle: Kit['handle'] = (request, opts = {}) =>
				Effect.gen(function* () {
					const native = HttpServerRequest.fromWeb(request).modify({
						remoteAddress: Option.some(opts.address ?? '203.0.113.50')
					});
					const rendered = Option.isSome(renderer)
						? yield* renderer.value.render(native)
						: Option.none();
					return Option.isSome(rendered) ? rendered : yield* host.handle(native);
				}).pipe(
					Effect.map((response) =>
						Option.isSome(response)
							? HttpServerResponse.toWeb(response.value, { context: hostContext })
							: new Response(null, { status: 404 })
					),
					Effect.provide(hostContext)
				);
			const responseJson = (response: Response) =>
				Effect.tryPromise({ try: (): Promise<unknown> => response.json(), catch: invalid });
			const answer = nativeAnswers(m);
			const storedReads = Context.get(engineContext, Reads),
				calls = Context.get(engineContext, Callables);
			const readFailure = (error: { readonly message: string }) =>
				error instanceof ReadFailed
					? error
					: new ReadFailed({
							code:
								error instanceof FuselageError
									? error.code
									: error instanceof DbError
										? 'internal'
										: 'protocol',
							message: error.message
						});
			const decodeFailure = (error: unknown) =>
				error instanceof FuselageError
					? error
					: FuselageError.make(
							'invalid_input',
							'decode',
							error instanceof Error ? error.message : String(error),
							error
						);
			const wireJson = (value: unknown) =>
				Effect.try({ try: () => JSON.stringify(value), catch: decodeFailure }).pipe(
					Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json)))
				);
			const decodeArgs = (args: readonly unknown[]) =>
				Effect.flatMap(wireJson(args), Schema.decodeUnknownEffect(Schema.Array(Schema.Json)));
			const stored_query: KitQuery = (request) => {
				const query = Effect.gen(function* () {
					const b = yield* bindings;
					// a read request crosses as its one argument, all roots in one crossing
					const args = yield* decodeArgs([request]);
					const ir = yield* lower_read(m, 'db.query', args);
					const value = (yield* storedReads.run([ir], { as: 'workspace' }, b))[0];
					if (value === undefined)
						return yield* Effect.fail(
							new ReadFailed({
								code: 'protocol',
								message: 'The host returned no stored read answer.'
							})
						);
					return yield* answer.read(request, value);
				});
				return query.pipe(Effect.mapError(readFailure), Effect.provide(hostContext));
			};
			const authorityOf = (who: Holder | Authority) =>
				Effect.gen(function* () {
					if ('models' in who) return who;
					const { actor } = who;
					if (actor.kind !== 'member' || who.teamTree !== undefined || actor.teams.length === 0)
						return yield* compile_authority(m, who, `test:${randomUUID()}`);
					// a member's teams scope as a sign-in resolves them: each team and every team under it, as the graph stands
					const graph = yield* Effect.orDie(Effect.andThen(flush, teamGraph(inner, true)));
					const teamTree = [...new Set(actor.teams.flatMap((team) => closure(graph, team)))];
					return yield* compile_authority(m, { ...who, teamTree }, `test:${randomUUID()}`);
				});
			const body_acts: Kit['body_acts'] = (who) =>
				Effect.map(
					authorityOf(who),
					(authority): KitAct =>
						<const A extends ActMap>(acts: KitActInput<A>, options: ActOptions = {}) =>
							Effect.gen(function* () {
								const decoded = yield* wireJson(acts).pipe(
									Effect.flatMap((input) => decode_acts(m, input, options)),
									Effect.mapError(
										(error) =>
											new ActRefused({
												code: error instanceof FuselageError ? error.code : 'invalid_input',
												message: error.message
											})
									)
								);
								const b = yield* bindings;
								const key = options.key ?? randomUUID();
								const { outcome } = yield* calls
									.acts({
										name: 'act',
										acts: decoded.acts,
										outputs: decoded.outputs,
										key,
										issuedAt: b.now,
										authority,
										bindings: b,
										invocationId: key,
										from: 'Server'
									})
									.pipe(Effect.orDie);
								const failure = act_failure(outcome);
								if (Option.isSome(failure)) return yield* Effect.fail(failure.value);
								return yield* answer.map(outcome, acts).pipe(Effect.orDie);
							}).pipe(Effect.provide(hostContext))
				);
			const caller = (authority: Authority, address = '203.0.113.7'): Caller => {
				const key = randomUUID();
				authorities.set(key, authority);
				const request = (path: string, body: unknown, headers: Record<string, string> = {}) =>
					handle(
						new Request(`http://localhost${path}`, {
							method: 'POST',
							headers: {
								'content-type': 'application/json',
								'fuselage-test-authority': key,
								...headers
							},
							body: JSON.stringify(body)
						}),
						{ address }
					);
				const read = (member: string, args: readonly unknown[]) =>
					Effect.gen(function* () {
						const answer = yield* responseJson(
							yield* request(PATHS.q, { reads: [{ m: member, a: args }] })
						);
						const error = Schema.decodeUnknownOption(WireError)(answer);
						if (Option.isSome(error)) return yield* Effect.fail(new ReadFailed(error.value.error));
						const reply = yield* Schema.decodeUnknownEffect(QReply)(answer).pipe(
							Effect.mapError((e) => new ReadFailed({ code: 'internal', message: e.message }))
						);
						const value = reply.answers[0];
						if (value === undefined)
							return yield* Effect.fail(
								new ReadFailed({ code: 'protocol', message: 'The host returned no read answer.' })
							);
						return value;
					}).pipe(
						Effect.mapError((e) =>
							e instanceof ReadFailed ? e : new ReadFailed({ code: 'internal', message: e.message })
						)
					);
				const sendAct = (
					body: Readonly<Record<string, unknown>>,
					opts: ActOptions = {},
					path: string = PATHS.act
				) =>
					Effect.gen(function* () {
						const { key } = opts;
						const id = key ?? randomUUID();
						const response = yield* request(
							path,
							{ ...body, issued_at: now },
							{ [HEADERS.key]: id }
						);
						const answer = yield* responseJson(response);
						const error = Schema.decodeUnknownOption(WireError)(answer);
						if (Option.isSome(error)) {
							const code = refusal_of_status(response.status);
							return yield* Effect.fail(
								code === null
									? new ActUnknown({ invocation: id })
									: new ActRefused({
											code: error.value.error.code,
											message: error.value.error.message
										})
							);
						}
						const reply = yield* Schema.decodeUnknownEffect(ActReply)(answer).pipe(Effect.orDie);
						const failure = act_failure(reply.outcome);
						if (Option.isSome(failure)) return yield* Effect.fail(failure.value);
						// past the person-wait the write runs on as its run: `running` is an outcome, not a defect
						if (
							reply.outcome.kind === 'pending_approval' ||
							reply.outcome.kind === 'committed' ||
							reply.outcome.kind === 'running'
						)
							return reply.outcome;
						return yield* Effect.die(reply.outcome);
					}).pipe(Effect.catchTag('KitInvalid', Effect.die));
				const readError = (error: { readonly message: string }) =>
					new ReadFailed({ code: 'protocol', message: error.message });
				// a read request crosses as `{ m: 'query', a: [request] }`, as the page's and a body's do
				const wire_query = (request: object) =>
					read('query', [request]).pipe(
						Effect.flatMap((value) => answer.wire(request, value).pipe(Effect.mapError(readError)))
					);
				const callerQuery: KitQuery = (request) =>
					read('query', [request]).pipe(
						Effect.flatMap((value) => answer.read(request, value).pipe(Effect.mapError(readError)))
					);
				// History crosses with its full options object, including the selected output.
				const history = <C extends string>(
					model: Is<C, ReadableName>,
					id: NoInfer<Id<C>>,
					options: HistoryOptions<C> = {}
				) => {
					return read('history', [model, id, options]).pipe(
						Effect.flatMap((value) => answer.history<C>(model, value).pipe(Effect.mapError(readError)))
					);
				};
				return {
					authority,
					query: callerQuery,
					wire_query,
					history,
					act: <const A extends ActMap>(acts: KitActInput<A>, opts?: ActOptions) =>
						sendAct({ acts }, opts).pipe(
							Effect.flatMap((value) =>
								value.kind === 'running'
									? Effect.die(new Error(`A kit write was handed off to run ${value.run}.`))
									: answer.map(value, acts).pipe(Effect.orDie)
							)
						),
					run: <const A extends string, O = KitRunAnswer<A>>(
						name: string extends A ? string : Is<A, AutomationName>,
						input: NoInfer<string extends A ? Json : StartInput<A>>,
						output?: Schema.Decoder<O>,
						opts?: { id?: string }
					) =>
						sendAct({
							callable: 'run',
							input: {
								automation: name,
								input,
								...(m.automations[name]?.mode === 'call'
									? {}
									: { id: opts?.id ?? uuidv7(Date.parse(now)) })
							}
						}).pipe(
							Effect.flatMap((value) =>
								value.kind === 'running'
									? Effect.die(value)
									: output === undefined
										? answer.run<O>(name, value).pipe(Effect.orDie)
										: answer
												.run(name, value)
												.pipe(Effect.orDie, Effect.flatMap(Schema.decodeUnknownEffect(output)))
							)
						),
					sync_control: <const M extends string, const S extends string>(
						model: Is<M, ModelName>,
						sync: Is<S, FileSyncName<M> | ReadSyncName<M>>,
						input: NoInfer<SyncControlInput<M, S>>,
						opts?: { id?: string }
					) => {
						const id = opts?.id ?? uuidv7(Date.parse(now));
						return sendAct({ model, sync, id, input }, { key: id }, PATHS.sync_control).pipe(
							Effect.flatMap((value) => answer.queued(value).pipe(Effect.orDie))
						);
					},
					approvals: {
						decide: (request_id, input) =>
							Effect.gen(function* () {
								// A test can pin the review it saw or read the current view as this caller.
								let revision = input.revision;
								if (revision === undefined) {
									const [view] = yield* read('approvals', [{ ids: [request_id], all: true }]).pipe(
										Effect.flatMap(
											Schema.decodeUnknownEffect(
												Schema.Array(Schema.Struct({ revision: Schema.Int }))
											)
										),
										Effect.mapError(
											(e) => new ActRefused({ code: 'invalid_input', message: e.message })
										)
									);
									// An outsider or late caller may only know the original request.
									// Still exercise the server's decision checks, without reading as another user.
									revision = view?.revision ?? 1;
								}
								const value = yield* sendAct({
									callable: 'approvals.decide',
									input: { request_id, ...input, revision }
								});
								if (value.kind !== 'committed') return yield* Effect.die(value);
							})
					},
					upload: (field, file) =>
						Effect.gen(function* () {
							const req = new Request(`http://localhost${PATHS.files}${field}`, {
								method: 'PUT',
								headers: {
									'content-type': file.mime,
									'fuselage-test-authority': key,
									'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
									[HEADERS.key]: file.id ?? randomUUID()
								},
								body: new Uint8Array(file.bytes)
							});
							const answer = yield* responseJson(yield* handle(req, { address }));
							const error = Schema.decodeUnknownOption(WireError)(answer);
							if (Option.isSome(error))
								return yield* Effect.fail(new ActRefused(error.value.error));
							const output = yield* Schema.decodeUnknownEffect(
								Schema.Struct({
									id: Schema.String,
									name: Schema.String,
									mime: Schema.String,
									bytes: Schema.Number,
									sha256: Schema.String
								})
							)(answer).pipe(Effect.orDie);
							return {
								kind: 'committed' as const,
								output: { ...output, ...file_ref(output) },
								records: []
							};
						}).pipe(Effect.catchTag('KitInvalid', Effect.die))
				};
			};
			let admin: Holder | undefined;
			const member: Kit['member'] = (policies, over = {}) => {
				const actor: Extract<EngineActor, { kind: 'member' }> = {
					kind: 'member',
					id: randomUUID(),
					email: null,
					phone: null,
					external: false,
					teams: [],
					team_path: [],
					admin: false,
					party: null,
					...over
				};
				// a team the member is put in holds the member's policies, as an administrator would have set it
				for (const team of actor.teams)
					pending.push({
						text: 'INSERT INTO sys_team (id, name, policies) VALUES ($1,$1,ARRAY(SELECT jsonb_array_elements_text($2::jsonb))) ON CONFLICT DO NOTHING',
						params: [team, JSON.stringify(policies)]
					});
				pending.push({
					text: 'INSERT INTO sys_user (id, email, phone, name, kind, admin, party, team) VALUES ($1,$2,$7,$3,$4,$5,$6::jsonb,$8) ON CONFLICT DO NOTHING',
					params: [
						actor.id,
						actor.email,
						actor.email ?? actor.phone ?? actor.id,
						actor.external ? 'external' : 'staff',
						actor.admin,
						actor.party === null ? null : JSON.stringify(actor.party),
						actor.phone,
						actor.teams[0] ?? null
					]
				});
				return { actor, id: actor.id, policies, admin: actor.admin };
			};
			const syncRun = <A>(name: string, input: Json, codec: Schema.Decoder<A>) =>
				Effect.gen(function* () {
					const handler = yield* runHandlers.handler(name);
					if (Option.isNone(handler))
						return yield* Effect.fail(new KitInvalid({ message: `No sync handler '${name}'.` }));
					const value = yield* handler.value(input, { id: randomUUID(), starter: null });
					return yield* Schema.decodeUnknownEffect(codec)(value).pipe(Effect.mapError(invalid));
				}).pipe(Effect.provide(hostContext));
			const kit: Kit = {
				manifest: m,
				release: artifact?.artifact.hash ?? 'test',
				db,
				stored_query,
				fail_next_read: (roots, message) =>
					Effect.gen(function* () {
						for (const name of roots)
							if (m.models[name] === undefined)
								return yield* new KitInvalid({ message: `Unknown test read root '${name}'.` });
						failures.push({ roots: [...roots], message });
					}),
				body_acts,
				fakes,
				syncs: {
					read: (name, options = {}) =>
						syncs_of(m).get(name)?.read === true
							? syncRun(name, options, Schema.Struct({ pages: Schema.Int }))
							: Effect.fail(new KitInvalid({ message: `No remote read sync '${name}'.` })),
					deliver: () => syncRun(SYNC_DELIVER, {}, Schema.Struct({ delivered: Schema.Int })),
					write: (name, rows, options = {}) =>
						Effect.gen(function* () {
							const sync = syncs_of(m).get(name);
							if (sync?.read !== true)
								return yield* new KitInvalid({ message: `No remote read sync '${name}'.` });
							const [result] = yield* db.read([
								{
									text: 'SELECT id FROM sys_integration WHERE integration = $1 ORDER BY id',
									params: [sync.definition]
								}
							]);
							const ids = (result?.rows ?? []).flatMap((row) =>
								typeof row['id'] === 'string' ? [row['id']] : []
							);
							const instance = options.instance ?? (ids.length === 1 ? ids[0] : undefined);
							if (instance === undefined)
								return yield* new KitInvalid({
									message: `syncs.write: '${name}' has ${ids.length} instances; name one with { instance }`
								});
							yield* syncs.page(name, instance, rows).pipe(
								Effect.catch((error): Effect.Effect<never, ActFailure | EngineError> => {
									const failure = act_failure(
										error instanceof FuselageError ? error.cause : undefined
									);
									return Option.isSome(failure) ? Effect.fail(failure.value) : Effect.fail(error);
								})
							);
						}).pipe(Effect.provide(hostContext)),
					test: (instance) => syncs.test(instance).pipe(Effect.provide(hostContext))
				},
				integrations: {
					pair: (instance, input) => manager.pair(instance, input),
					may: (who, instance) =>
						Effect.flatMap(authorityOf(who), (authority) => manager.may(authority, instance))
				},
				count,
				member,
				get admin() {
					return (admin ??= member([], { admin: true }));
				},
				clock: {
					now: () => now,
					set: (value) => {
						now = new Date(value).toISOString();
						// back in time the crons have those slots still ahead of them: a file's tests share one workspace
						cronsThrough = Math.min(cronsThrough, Date.parse(now) - 1);
						wakeDue();
					},
					advance: (value) => {
						now = new Date(Date.parse(now) + Result.getOrThrow(duration(value))).toISOString();
						wakeDue();
					}
				},
				as: (who) => Effect.map(authorityOf(who), (authority) => caller(authority)),
				visitor: (app, opts) =>
					Effect.map(new Authorities(m, 'test').visitor(app, randomUUID()), (authority) =>
						caller(authority, opts?.ip)
					),
				target: (model, id) =>
					db
						.value(Schema.Int, {
							text: `SELECT revision FROM ${q(model)} WHERE id = $1`,
							params: [id]
						})
						.pipe(Effect.map((revision) => ({ id, revision }))),
				sign_in: (address) =>
					Effect.gen(function* () {
						const addressParts = parse_address(address);
						if (addressParts === null)
							return yield* Effect.fail(
								new KitInvalid({ message: `no active member with the address ${address}` })
							);
						const [result] = yield* db.read([
							{
								text: `SELECT id FROM sys_user WHERE ${member_column(addressParts, '$1')}`,
								params: [member_value(addressParts)]
							}
						]);
						const known = result?.rows[0]?.['id'];
						// a newcomer (an invitation, or the workspace's signup) joins as a real sign-in does: the emailed or texted
						// code (the kit's fixed one) proves the address, and acceptance writes `sys_user` and wakes its listeners
						const id =
							typeof known === 'string'
								? known
								: yield* Effect.gen(function* () {
										yield* send_code(identityHost, address, KIT_IP);
										const session = yield* verify_code(identityHost, address, '123456', KIT_IP);
										yield* runs.tick;
										return session.user;
									}).pipe(Effect.mapError(invalid));
						const authority = yield* new Authorities(m, 'test').member(db, live.publish, id);
						if (authority === null)
							return yield* Effect.fail(
								new KitInvalid({ message: `no active member with the address ${address}` })
							);
						return authority;
					}),
				run_due: () =>
					Effect.gen(function* () {
						yield* quiet;
						const failedBefore = new Set((yield* failedRuns).map((run) => run.id));
						const at = Date.parse(now);
						for (const entry of yield* runs.crons) {
							if (cronsOff.has(entry.id)) continue;
							const cron = yield* Effect.orDie(
								Effect.fromResult(Cron.parse(entry.cron, entry.zone))
							);
							// the latest slot since the last step, once; slots skipped meanwhile are not replayed. `prev` is
							// strict at whole seconds (as the host's clock): one second past finds a slot at `at` itself
							const slot = Cron.prev(cron, at + 1000);
							if (slot.getTime() <= cronsThrough) continue;
							const key = `${entry.id} at ${slot.toISOString()}`;
							// a slot runs once, as on a host: a repeat would run and write nothing, without a word
							if (ranSlots.has(key))
								return yield* Effect.die(
									new KitInvalid({
										message: `run_due: ${key} already ran in this file, whose tests share one workspace: start this test's clock past it`
									})
								);
							if ((yield* runs.fire(entry.id, slot.toISOString())).ran) ranSlots.add(key);
						}
						cronsThrough = at;
						// chained work a run makes due at this instant runs in the same call: drain until nothing is due
						for (let pass = 1; ; pass++) {
							yield* runs.tick;
							yield* quiet;
							yield* throttle.settled;
							yield* channelTriage.settled;
							yield* envoys.settled;
							// due as a claim sees it: a run behind a running one (a crashed one included) waits for its lease
							const due = yield* runs.next;
							if (due === null || Date.parse(due) > Date.parse(now))
								return (yield* failedRuns).filter((run) => !failedBefore.has(run.id));
							if (pass === DRAIN_PASSES)
								return yield* Effect.die(
									new KitInvalid({
										message: `run_due: work is still due at ${now} after ${DRAIN_PASSES} passes (a run requeues itself at the current instant)`
									})
								);
						}
					}).pipe(
						// an engine fault is the kit's own defect; a run that failed is the test's failure
						Effect.orDie,
						Effect.flatMap((runs) =>
							runs.length === 0 ? Effect.void : Effect.fail(new RunsFailed({ runs }))
						),
						Effect.provide(hostContext)
					),
				quiet: (automation?: string) =>
					db
						.value(Schema.Boolean, {
							text: `SELECT (
								NOT EXISTS (SELECT 1 FROM fus_timer WHERE ($1::text IS NULL OR automation = $1))
								AND NOT EXISTS (SELECT 1 FROM sys_run WHERE state IN ('queued', 'running') AND ($1::text IS NULL OR automation = $1))
							) AS quiet`,
							params: [automation ?? null]
						})
						.pipe(Effect.provide(hostContext)),
				walk: (options, fn) =>
					Effect.gen(function* () {
						const startMs = /^\d{4}-\d{2}-\d{2}$/.test(options.from)
							? Date.parse(`${options.from}T23:59:59.000Z`)
							: Date.parse(options.from);
						for (let i = 0; i < options.days; i++) {
							const stepIso = new Date(startMs + i * 86_400_000).toISOString();
							now = stepIso;
							wakeDue();
							yield* kit.run_due();
							if (fn !== undefined) yield* fn(stepIso.slice(0, 10), i);
						}
					}).pipe(Effect.provide(hostContext)),
				crash: (runId) =>
					Effect.gen(function* () {
						crashState = { _tag: 'armed', runId };
						yield* runs.tick.pipe(
							Effect.catchCause((cause) =>
								crashState._tag === 'crashed' ? Effect.void : Effect.failCause(cause)
							)
						);
						if (readCrashState()._tag !== 'crashed')
							return yield* Effect.fail(
								new KitInvalid({
									message: `run ${runId} did not run in this wake (one queued behind a running or crashed run waits for its lease)`
								})
							);
					}).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								crashState = { _tag: 'idle' };
							})
						),
						Effect.provide(hostContext)
					),
				settled: () =>
					Effect.andThen(
						quiet,
						Effect.andThen(
							throttle.settled,
							Effect.andThen(
								channelTriage.settled,
								Effect.andThen(envoys.settled, Effect.andThen(agents.settled, host.settled))
							)
						)
					).pipe(Effect.provide(hostContext)),
				receive: (instance, messages, opts = {}) =>
					Effect.gen(function* () {
						const logged = fakes.logs.length;
						yield* integration.receive(instance, {
							kind: 'messages',
							messages: Array.isArray(messages) ? messages : [messages],
							...opts
						});
						// the engine logs and acknowledges what does not decode (a link's bug); a test's input never is one
						const malformed = fakes.logs
							.slice(logged)
							.filter((row) => row.event === 'conversation.malformed');
						if (malformed.length > 0)
							return yield* new KitInvalid({
								message: `receive: ${malformed.length} message(s) did not decode as inbound messages (${malformed
									.map((row) => JSON.stringify(row.attributes))
									.join('; ')}); a delivery report or other driver event goes through event()`
							});
						yield* runs.tick;
						yield* envoys.settled;
						yield* channelTriage.decided;
						yield* throttle.decided;
					}).pipe(Effect.provide(hostContext)),
				event: (instance, event) =>
					Effect.gen(function* () {
						yield* integration.receive(instance, event);
						yield* runs.tick;
						yield* envoys.settled;
						yield* channelTriage.decided;
						yield* throttle.decided;
					}).pipe(Effect.provide(hostContext)),
				handle,
				session: (id) =>
					mint(identityHost, id).pipe(
						Effect.map(
							(session) =>
								`${cookie_names(secure, new URL(public_url).pathname).session}=${session.token}`
						),
						Effect.mapError(invalid)
					)
			};
			count.reset();
			return Context.add(hostContext, TestEngine, kit);
		})
	);
