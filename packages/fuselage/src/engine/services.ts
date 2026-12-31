// Native engine service contracts: `Context.Service` keys carry decoded activation values and area Shapes.
// Area modules implement these contracts as Layers; `engine/host.ts` composes the engine service graph.
// Effectful operations preserve their typed failure channels. Resources belong to the scope of the acquiring
// Layer or host, and interiors receive decoded values rather than unvalidated boundary data.
//
// Cross-area contracts live here; implementation helpers stay with their owners.
import { Context } from 'effect';
import type { Effect, Option, PubSub, Scope, Stream } from 'effect';
import type { Json } from '../decl/values.ts';
import type { LogsRead } from '../decl/workspace-client.ts';
import type { FacilityMember } from '../decl/runtime/facility-members.ts';
import type {
	AiModel,
	CronEntry,
	CronFired,
	DecisionRequest,
	DecisionResult,
	DeliveryReport,
	DriverEvent,
	FacilityFailure,
	Fenced,
	GuestProgram,
	ImportStart,
	OutboundReference,
	PortFailure,
	ReconcilePage,
	SendReceipt,
	SendRefused,
	TaskStart,
	Unavailable
} from '@norbital-ai/host-api';
import type { ActEdits, Frame } from '../protocol/schema.ts';
import type { HandleKind } from '../decl/runtime/integration.ts';
import type { ApprovalFilter, ReadIR } from '../protocol/reads.ts';
import type { RecordPermissions } from '../protocol/record-contracts.ts';
import { LIMITS } from './contracts.ts';
import type { FacilityFiles } from './facilities.ts';
import type {
	Authority,
	Bindings,
	Captured,
	CrossAnswer,
	Invocation,
	NativeWriteConflict,
	Outcome,
	Reader,
	RowData,
	GuestOutcome,
	GuestPart
} from './contracts.ts';
import type { EngineError, IdentityRefusal } from './errors.ts';
import type { FuselageError } from '../protocol/errors.ts';
import type { EngineManifest } from './manifest.ts';
import type { Transport } from './ports.ts';
import type { Holder } from './access/authority.ts';
import type { Charged } from './access/rate.ts';
import type { ModelFile } from './agent/ai.ts';
import type { As, ConversationRow, MessageRow } from './agent/schema.ts';
import type { AgentHostConfig } from './agent/config.ts';
import type { GuideAnswer, GuideRequest } from './agent/guide.ts';
import type { ApprovalView, DecideInput, Decision } from './approvals/approvals.ts';
import type { RunView } from './runs/rows.ts';
import type { Commit, RateCharge } from './write/commit.ts';
import type { Chain, ReadGuards } from './write/sql.ts';
import type { Verb } from './write/act.ts';

/** The Shape a service key carries (class-style or function-style). */
export type ShapeOf<K> = K extends Context.Key<infer _I, infer S> ? S : never;

// ── manifest and guest limits ──
/** The decoded manifest of this activation (`decode_manifest`). */
export class Manifest extends Context.Service<Manifest, EngineManifest>()('fuselage/Manifest') {}

/** The guest walls the engine holds (guest crossings read them; tests override them); CPU is the host's. */
export type GuestLimitsShape = {
	readonly memory_mib: number;
	readonly crossings: {
		readonly sync: number;
		readonly syncRead: number;
		readonly write: number;
		readonly automation: number;
	};
	readonly read_bytes: number;
	readonly crossing_bytes: number;
	readonly args_bytes: number;
	readonly change_set_bytes: number;
};
export const GuestLimits = Context.Reference<GuestLimitsShape>('fuselage/GuestLimits', {
	defaultValue: () => ({
		memory_mib: LIMITS.guestMemoryMiB,
		crossings: LIMITS.crossings,
		read_bytes: LIMITS.readBytes,
		crossing_bytes: LIMITS.crossingBytes,
		args_bytes: LIMITS.argsBytes,
		change_set_bytes: LIMITS.changeSetBytes
	})
});

// ── activation: values the host binds for one generation ──
type ActivationShape = {
	readonly scope: string;
	readonly epoch: string;
	readonly release: string;
	readonly public_url: string;
	readonly guest: Option.Option<GuestProgram>;
	/** A preview of the workspace (`ShellPorts.live`), whose people are the workspace's own. */
	readonly preview?: true;
};
export class Activation extends Context.Service<Activation, ActivationShape>()(
	'fuselage/Activation'
) {}
/** What the host gives the workspace's agents, and hears from the workspace (`AgentPorts`). */
export const AgentHost = Context.Reference<AgentHostConfig>('fuselage/AgentHost', {
	defaultValue: () => ({})
});

// ── reads ──
export type ReadsShape = {
	/** One batch = one crossing and one pipelined round trip; answers in order. */
	readonly run: (
		batch: readonly ReadIR[],
		reader: Reader,
		bindings: Bindings,
		/** Host-selected origin for internal declared-query admission; defaults to Client. */
		from?: Entry
	) => Effect.Effect<readonly Json[], EngineError>;
};
export class Reads extends Context.Service<Reads, ReadsShape>()('fuselage/Reads') {}

// ── writes ──
/** The commit an act planned, before its statement runs (a batch recorder or proposal replay takes it). */
export type PlannedCommit = {
	readonly commit: Omit<Commit, 'key' | 'digest' | 'issuedAt' | 'rate'>;
	readonly lock?:
		| {
				readonly tables?: readonly string[];
				readonly mode?: 'SHARE ROW EXCLUSIVE';
				readonly advisory?: readonly string[];
		  }
		| undefined;
	/** Records the caller observed at an older revision, and the fields updates have moved since (`moved`). */
	readonly moved?: readonly {
		readonly model: string;
		readonly id: string;
		readonly fields: readonly string[];
	}[];
	/** The tables the act's callbacks read (`ctx.query`): a moved record of one is read, whichever fields. */
	readonly reads?: readonly string[];
	/** Verified email changes persisted by `sys_user.update` to mail once the commit succeeds. */
	readonly emailChanges?: readonly {
		readonly userId: string;
		readonly email: string;
		readonly tokenSecret: string;
	}[];
};
/**
 * A remote sync's read page: one act on the sync's own model, judged by no grant. The input is `verb: 'upsert'`,
 * `on_conflict: 'update'`, rows `{ id, ...fields }`: every row names its id (the id map's record, or one minted
 * replay-stably for a new remote record), and an id with no stored row is CREATED with that id (this mode only). The
 * model's `create.transform` / `update.transform` run on the split; lock constraints refuse incoming changes as they do local writes.
 */
export type SyncPage = {
	/** `'<model>.sync.<sync>'`. */
	readonly sync: string;
	/** The `sys_integration` instance the page was read for. */
	readonly instance: string;
	/** The fields this page writes (the fields `read` returned); a row may write no other field. */
	readonly fields: readonly string[];
	/** Stored rows this page deletes (`$deleted`, or a closed snapshot's unseen rows). */
	readonly deletes: readonly string[];
	/** Pieces after `allp` (`Commit.pieces`): the cursor compare-and-set, `sys_sync_row` id map and `$version` stamps, inbox marks. */
	readonly pieces: (chain: Chain, rows: string) => void;
};
/** Where a planned act goes: every act is planned into a batch's `sink`; `pending` rows are readable as refs. */
export type ActMode = {
	readonly sink: (planned: PlannedCommit) => void;
	readonly pending: ReadonlyMap<string, RowData>;
	/** The model whose approved write carries these rows (its `on_approved`, planned by the approving decision): written straight to storage. */
	readonly carriedBy?: string;
	readonly sync?: SyncPage;
};
/** One generated verb as the planner takes it; `Callables.acts` commits what it plans. */
export type ActRequest = {
	readonly model: string;
	readonly verb: Verb;
	readonly input: Json;
	readonly mode: ActMode;
	/** The client-minted key: replays of the act's guest code draw from it. */
	readonly key: string;
	readonly authority: Authority;
	readonly bindings: Bindings;
	readonly invocationId: string;
	/** The revision the caller last read of each row its input names. */
	readonly observed?: { readonly [id: string]: number } | undefined;
	/** Required on `upsert`. */
	readonly on_conflict?: NativeWriteConflict | undefined;
	/** A per-record restore (`history.restore`): the record's revision is recorded as restored from `revision`. */
	readonly restored?: { readonly id: string; readonly revision: number } | undefined;
	/** Native automation read intent; never supplied by authored callable input. */
	readonly readGuards?: ReadGuards | undefined;
};
/** `v`: the live lane sequence the act replies with. */
export type ActResult = {
	/** Only a fresh commit whose native read guards actually ran may consume its capture generation. */
	readonly readGuardsConsumed?: true;
	readonly outcome: Outcome;
	readonly captured: readonly Captured[];
	readonly v: number;
};

// ── callables ──
/** A callable name decoded once (`parse_callable`): a generated verb or an automation. */
export type ParsedCallable =
	| { readonly _tag: 'Verb'; readonly model: string; readonly verb: Verb }
	| { readonly _tag: 'Automation'; readonly automation: string };
/** `Server` is a write or `ctx.query` from server code; everything else (`/act`, `/q`, the page client, HTTP, agent) is `Client`. */
export type Entry = 'Client' | 'Server';
export type CallerContext = {
	readonly authority: Authority;
	readonly bindings: Bindings;
	readonly invocationId: string;
	readonly from: Entry;
	readonly observed?: { readonly [id: string]: number } | undefined;
	/** Native automation read intent, outside the guest ABI. */
	readonly readGuards?: ReadGuards | undefined;
};
/** Generated verbs over several models committed as one act. */
export type ActsRequest = CallerContext & {
	readonly name: string;
	readonly outputs?: readonly string[] | undefined;
	readonly retry?: boolean | undefined;
	readonly rate?: readonly import('./write/commit.ts').RateCharge[] | undefined;
	/** A per-record restore: the one act's record is recorded as restored from `revision`. */
	readonly restored?: ActRequest['restored'];
	/** The one act is a remote sync's read page, under the sync's admin authority (outside any run) throughout. */
	readonly sync?: SyncPage | undefined;
	readonly acts: readonly {
		readonly model: string;
		readonly verb: Verb;
		readonly input: Json;
		readonly observed?: Readonly<Record<string, number>> | undefined;
		readonly on_conflict?: NativeWriteConflict | undefined;
	}[];
	readonly key: string;
	readonly issuedAt: string;
};
/** The acts as JSON: an absent `observed` or `on_conflict` is left out, as JSON leaves out an undefined member. */
export const acts_json = (acts: ActsRequest['acts']) =>
	acts.map(({ observed, on_conflict, ...act }) => ({
		...act,
		...(observed === undefined ? {} : { observed }),
		...(on_conflict === undefined ? {} : { on_conflict })
	}));
export type StartRequest = {
	readonly automation: string;
	/** One run per entry, queued together in one statement: a bulk start is one request, not one per record. */
	readonly runs: readonly { readonly id: string; readonly input: Json }[];
	readonly authority: Authority;
	readonly bindings: Bindings;
	/** Norbius started it in this conversation for `authority`'s member (recorded on the run's trigger). */
	readonly agent?: { readonly conversation: string };
	/** Explicit administrator override to run a turned-off `mode: 'job'` automation once. */
	readonly allow_disabled?: boolean | undefined;
};
/** Native manual sync control, separate from authored automation starts and schedules. */
export type SyncControlRequest = Omit<StartRequest, 'automation' | 'runs'> & {
	readonly model: string;
	readonly sync: string;
	readonly id: string;
	readonly input: Json;
};
export type AutomationRequest = {
	readonly automation: string;
	readonly input: Json;
	readonly authority: Authority;
	readonly bindings: Bindings;
	readonly agent?: { readonly conversation: string };
};
/** `error`: the cause behind an `unknown` outcome (a guest throw or budget). */
export type CallResult = {
	readonly readGuardsConsumed?: true;
	readonly outcome: Outcome;
	readonly captured: readonly Captured[];
	readonly v: number;
	readonly error?: FuselageError | undefined;
};
export type CallablesShape = {
	readonly acts: (request: ActsRequest) => Effect.Effect<CallResult, EngineError>;
	readonly start: (request: StartRequest) => Effect.Effect<Outcome, EngineError>;
	readonly sync_control: (request: SyncControlRequest) => Effect.Effect<Outcome, EngineError>;
	readonly admitAutomation: (
		request: Omit<AutomationRequest, 'input'> & {
			readonly inputs: readonly Json[];
			readonly allow_disabled?: boolean | undefined;
		}
	) => Effect.Effect<readonly Json[] | Extract<Outcome, { kind: 'refused' }>, EngineError>;
};
export class Callables extends Context.Service<Callables, CallablesShape>()('fuselage/Callables') {}

/** Execution metadata shared by request calls and durable attempts; it is never a fabricated ledger row. */
export type AutomationExecution = {
	readonly id: string;
	readonly automation: string;
	readonly input: Json;
	readonly cause: string;
	readonly depth: number;
	readonly attempts: number;
	readonly starter: Holder | null;
	readonly trigger?: import('./contracts.ts').RunTrigger | null;
	/** Who made a `mode: 'call'` run: it keeps no run row to name them. */
	readonly caller?: Authority;
	/** Persisted progress (`sys_run.progress`), including `$scan` for resumed batched scans. */
	readonly progress?: Json;
};
export type ScheduleIntent =
	| {
			readonly kind: 'cancel';
			readonly automation: string;
			readonly key: string;
			readonly version: string | null;
	  }
	| StagedSchedule;
export type StagedSchedule = {
	readonly kind: 'schedule';
	readonly automation: string;
	readonly input: Json;
	readonly at: number;
	readonly key: string | undefined;
	readonly conflict: 'replace' | 'earliest' | 'keep';
	readonly grainSeconds: number;
	readonly depth: number;
	readonly actor: string;
	readonly starter: Json;
	readonly trigger: import('./contracts.ts').RunTrigger;
	readonly self: boolean;
};
export type AutomationJob = {
	readonly ids: readonly string[];
	readonly record: Effect.Effect<boolean, EngineError>;
	readonly halt: import('effect').Deferred.Deferred<void>;
	readonly stopped: () => boolean;
	readonly stop: () => void;
	readonly dues: number[];
	readonly warnings: string[];
	/** Staged `ctx.schedule` mutations, flushed atomically with `succeeded` settlement. */
	readonly schedules: ScheduleIntent[];
	scheduleReads?: ReadGuards;
	/**
	 * Durable attempt suspension: `Continued` set by `scan.checkpoint` when a 2-arg `ctx.query.<model>(read, onBatch)` yields a continuation slice.
	 */
	suspension?: { readonly _tag: 'Continued' };
};
export type AutomationsShape = {
	readonly park: Effect.Effect<void>;
	readonly call: (request: AutomationRequest) => Effect.Effect<Outcome, EngineError>;
	readonly invoke: (
		execution: AutomationExecution,
		holder: Holder,
		input: Json,
		job?: AutomationJob
	) => Effect.Effect<GuestOutcome, EngineError>;
};
export class Automations extends Context.Service<Automations, AutomationsShape>()(
	'fuselage/Automations'
) {}

// ── approvals ──
/** Whether the caller may read each referenced record, in order, all in one read (the approval view's reader). */
export type Readable = (
	refs: readonly (readonly [model: string, id: string])[]
) => Effect.Effect<readonly boolean[], EngineError>;
export type ApprovalsShape = {
	/**
	 * One decision on a request (`fuselage.approvals.decide`): `approve`, `reject` or `request_changes` (a reason required for
	 * the last two); a superseder's `approve` supersedes (reason required). `resubmit` is never decided here: it is the
	 * requester's save (`ApprovalHook.resubmit`).
	 */
	readonly decide: (input: DecideInput) => Effect.Effect<Decision, EngineError>;
	readonly view: (
		request_id: string,
		authority: Authority,
		readable: Readable
	) => Effect.Effect<Option.Option<ApprovalView>, EngineError>;
	readonly list: (
		filter: ApprovalFilter,
		authority: Authority,
		readable: Readable
	) => Effect.Effect<readonly ApprovalView[], EngineError>;
};
export class Approvals extends Context.Service<Approvals, ApprovalsShape>()('fuselage/Approvals') {}

// ── decisions ──
/** Who initiated a `sys_1` decision call: conversation `triage`, workspace `author` code (`ctx.ai.sys_1.decide`) or the `assistant`'s look-up. */
export type DecisionUse = 'triage' | 'author' | 'assistant';
export type DecisionsShape = {
	/** One `sys_1` call: one `decision.made` event. */
	readonly decide: (
		use: DecisionUse,
		request: DecisionRequest
	) => Effect.Effect<DecisionResult, FacilityFailure | Unavailable>;
};
export class Decisions extends Context.Service<Decisions, DecisionsShape>()('fuselage/Decisions') {}

// ── identity ──
/** A resolved session. */
export type Authenticated = {
	readonly user: string;
	readonly session: string;
	readonly impersonatedBy: string | null;
	/** Minted for the agent's browser: the conversation it acts in (`Authority.agent`). */
	readonly agent: NonNullable<Authority['agent']> | null;
	readonly expiresAt: number;
};
export type IdentityShape = {
	/** A session token (cached, `Cache.make`); no live session fails `IdentityRefusal`. */
	readonly authenticate: (token: string) => Effect.Effect<Authenticated, IdentityRefusal>;
	/** Compiled once per `key` = (actor, affiliation revision, source release). */
	readonly authority: (
		holder: Holder,
		key?: string | undefined
	) => Effect.Effect<Authority, FuselageError>;
};
export class Identity extends Context.Service<Identity, IdentityShape>()('fuselage/Identity') {}
/** The host's transactional identity operations, shared by shell forms and confirmed agent actions. */
export class HostIdentity extends Context.Service<
	HostIdentity,
	import('./identity/session.ts').IdentityHost
>()('fuselage/HostIdentity') {}

// ── live ──
/** Judges a view's rows (`WireRead.permissions`): their ids by root, as `authority` may act on them now. */
export type RowJudge = {
	readonly judge: (
		rows: { readonly [root: string]: readonly string[] },
		authority: Authority,
		/** Run before each statement: judging gives way to the reads in flight. */
		give_way: Effect.Effect<void>
	) => Effect.Effect<RecordPermissions, EngineError>;
	/** The parent the rows are edited through: its change judges every row again. */
	readonly parent?: { readonly model: string; readonly id: string } | undefined;
};
/** One registered view: its read (re-answered when a commit touches what it read). */
export type LiveView = {
	readonly read: ReadIR;
	readonly known?: string;
	readonly since_v?: number;
	readonly epoch?: string;
	/** The rows' permissions, judged once their frame is sent: no read ever waits on them. */
	readonly permissions?: RowJudge;
};
export type LiveShape = {
	/** Routes one commit's RETURNING set through the commit lane; synchronous (`Queue.offerUnsafe`); answers the lane `v`. */
	readonly publish: (captured: readonly Captured[]) => number;
	/**
	 * A commit may have landed whose RETURNING set never arrived: nothing names what it changed, so the answer cache is
	 * dropped and every connection ends, to open again and read its views anew.
	 */
	readonly lost: Effect.Effect<void>;
	/** Monotonic counter incremented whenever `sys_user`, `sys_team`, or a declared membership model changes. */
	readonly identityEpoch: () => number;
	/** Applies remote-node captured changes to local snapshot cache and subscribers without firing local delta broadcast hooks. */
	readonly ingestDelta: (captured: readonly Captured[]) => Effect.Effect<void>;
	/** The lane sequence of the last commit. */
	readonly v: Effect.Effect<number>;
	/** The lane sequence of the last commit that wrote `model` (an instance's own status aside); 0 while this generation has seen none. */
	readonly written: (model: string) => number;
	/** One connection's frames; its first is `hello` (the connection id). Ending the stream (its scope) disconnects. */
	readonly connect: (authority: Authority) => Stream.Stream<Frame>;
	/** Registers a view and sends its first answer; a refusal fails and leaves the stream as it was. */
	readonly register: (
		conn: string,
		view: string,
		read: LiveView
	) => Effect.Effect<void, EngineError>;
	readonly drop: (conn: string, view: string) => Effect.Effect<void>;
	/** An authority change re-answers the connection's views. */
	readonly authorize: (conn: string, authority: Authority) => Effect.Effect<void, EngineError>;
	readonly authorityOf: (conn: string) => Effect.Effect<Option.Option<Authority>>;
	/** A generation change closes every connection with `{ release }`. */
	readonly close: (release: string) => Effect.Effect<void>;
	/**
	 * Tells an actor's own connections the lane's position once every commit published so far is routed: what a page
	 * waits for after its write. Nothing on screen may show what it wrote, and an automation it called writes as itself.
	 */
	readonly reached: (authority: Authority) => Effect.Effect<void>;
	/** Every published commit has been routed. */
	readonly settled: Effect.Effect<void>;
	readonly sweep: Effect.Effect<{
		readonly conservative: number;
		readonly views: readonly string[];
	}>;
	readonly retained: Effect.Effect<number>;
};
export class Live extends Context.Service<Live, LiveShape>()('fuselage/Live') {}

// ── runs, run handlers, deadlines, wake ──
export type RetrySpec = { readonly attempts: number; readonly backoff: string };
/** A platform run's handler (`fuselage.embed`, a sync's read, …), run as the workspace's own work. */
export type RunHandler = (
	input: Json,
	run: {
		readonly id: string;
		readonly starter: Holder | null;
		readonly cause?: string;
		readonly attempts?: number;
	}
) => Effect.Effect<Json, EngineError>;
/** When a platform cron with nothing to do at `now` next has something; `undefined`: its slot runs. */
export type RunRest = (now: number) => Effect.Effect<number | undefined, EngineError>;
type RunRestOf = (name: string, now: number) => Effect.Effect<number | undefined, EngineError>;
export type RunHandlersShape = {
	/** Areas register their platform runs once, at layer build. */
	readonly register: (
		handlers: { readonly [name: string]: RunHandler },
		retries?: { readonly [name: string]: RetrySpec } | undefined,
		rests?: { readonly [name: string]: RunRest } | undefined,
		/**
		 * Handlers safe to enter twice for one slot (a sync read: its pages commit by compare-and-set). Their fired slot
		 * writes its `sys_run` row only once the handler wrote or failed, so a quiet slot leaves the database asleep.
		 */
		idempotent?: readonly string[] | undefined
	) => Effect.Effect<void>;
	readonly handler: (name: string) => Effect.Effect<Option.Option<RunHandler>>;
	/** Whether `name` registered as idempotent: its fired slot is claimed by its first write, not before. */
	readonly idempotent: (name: string) => boolean;
	readonly resting: RunRestOf;
	readonly retry: (name: string) => Effect.Effect<Option.Option<RetrySpec>>;
	/** The queue's own `stop`, named once at layer build, and stopping a run by it (`ctx.runs.stop`). */
	readonly stops: (stop: RunsShape['stop']) => Effect.Effect<void>;
	readonly stop: RunsShape['stop'];
};
/** The bottom service that breaks the runs ↔ areas cycle. */
export class RunHandlers extends Context.Service<RunHandlers, RunHandlersShape>()(
	'fuselage/RunHandlers'
) {}

export type RunsShape = {
	/**
	 * A generation's recovery, run as it activates, once the one before it has closed: the runs that one left `running`
	 * rerun (up to 3 lost leases), and every reply it was writing goes on at once; then `settle`. Answers the
	 * conversations whose turn failed for good. A database that last served another environment than `scope` (a Studio
	 * preview's copy of live) holds that one's work: its runs in flight stop here, never rerun, and its conversations
	 * stop, so a run or note that reaches one starts no turn here; only a person's own post there does.
	 */
	readonly boot: (scope?: string) => Effect.Effect<readonly string[], EngineError>;
	/** One wake: claim every due run, run them, settle with the next due time. */
	readonly tick: Effect.Effect<void, EngineError>;
	/** A due notification for an existing wake; false leaves it for the host's next wake. */
	readonly pulse: Effect.Effect<boolean>;
	/** A planned close: no run starts from now on; answers once the running automations ended. */
	readonly park: Effect.Effect<void>;
	readonly view: (
		authority: Authority,
		id: string
	) => Effect.Effect<Option.Option<RunView>, EngineError>;
	/** Stops a queued or running run for a viewer who reads it in full. */
	readonly stop: (
		authority: Authority,
		id: string
	) => Effect.Effect<Option.Option<RunView>, EngineError>;
	/**
	 * When a claim next has work: the earliest queued run or armed timer whose automation has room, or the
	 * earliest running lease to run out (a crashed run's reclaim). `null`: nothing will be due.
	 */
	readonly next: Effect.Effect<string | null, EngineError>;
	/** Every cron the manifest declares (automations' and remote syncs' periodic reads); the host's clock computes their slots. */
	readonly crons: Effect.Effect<readonly CronEntry[]>;
	/** Runs cron `id` for `slot` (an ISO minute), keyed by `(id, slot)`; the run writes its `sys_run` row only with its first effect. */
	readonly fire: (id: string, slot: string) => Effect.Effect<CronFired, EngineError>;
};
export class Runs extends Context.Service<Runs, RunsShape>()('fuselage/Runs') {}

/** This activation's deadline scope: one next-due instant held by the host. */
export type DeadlinesShape = {
	readonly announce: (notLaterThan: string) => Effect.Effect<void>;
	readonly settle: (nextDue: string | null) => Effect.Effect<void>;
};
export class Deadlines extends Context.Service<Deadlines, DeadlinesShape>()('fuselage/Deadlines') {}

/** The bottom service every area wakes the queue through: the host's deadline and the open tick's nudge. */
export type WakeShape = {
	readonly at: (at: string) => Effect.Effect<void>;
	readonly settle: (at: string | null) => Effect.Effect<void>;
};
export class Wake extends Context.Service<Wake, WakeShape>()('fuselage/Wake') {}
/**
 * The ids of runs that reached an end (succeeded, failed, stopped), published as each end is written: what an agent's run
 * job waits on instead of polling the ledger.
 */
export class RunEnds extends Context.Service<RunEnds, PubSub.PubSub<readonly string[]>>()(
	'fuselage/RunEnds'
) {}

// ── conversations, envoys, turns ──
export type ConversationsShape = {
	/** Inbound messages and delivery reports an instance's link hands over. */
	readonly receive: (
		instance: string,
		event: Exclude<DriverEvent, { kind: 'invalidate' }>,
		expectedImportStart?: ImportStart | null
	) => Effect.Effect<void, EngineError>;
	/** The threads a reconcile walks (`Link.reconcile`), newest first, and the instant it asks each one from. */
	readonly recent: (
		instance: string
	) => Effect.Effect<{ readonly since: string; readonly threads: readonly string[] }, EngineError>;
	/** Makes one thread's stored rows match the platform's view; a view that differs in nothing writes nothing. */
	readonly repair: (
		instance: string,
		thread: string,
		since: string,
		page: ReconcilePage,
		expectedImportStart?: ImportStart | null
	) => Effect.Effect<void, EngineError>;
	/** `ctx.send(to, message)`: answers the queued message's id. */
	readonly send: (
		to: string,
		message: Json,
		options: { readonly kind?: 'dm' | 'group' | undefined; readonly id?: string | undefined }
	) => Effect.Effect<string, EngineError>;
	readonly handlers: { readonly [name: string]: RunHandler };
};
export class Conversations extends Context.Service<Conversations, ConversationsShape>()(
	'fuselage/Conversations'
) {}

export type EnvoyBatchRow = {
	readonly id: string;
	readonly sender: string;
	readonly sender_name: string | null;
	readonly text: string;
	readonly invocation: string;
	readonly subject: string | null;
	/** The sender's handle can be believed: a platform's own account, or mail its receiving server vouched for. */
	readonly proven: boolean;
	/** Whether the row explicitly addressed the envoy (DM, email, mention/reply, named, or group='all'). */
	readonly addressed: boolean;
};
export type EnvoyBatch = {
	readonly conversation: string;
	readonly instance: string;
	readonly thread: string;
	readonly group: boolean;
	readonly email: boolean;
	readonly handle: HandleKind | null;
	readonly envoy: string;
	readonly spec: import('./envoys/spec.ts').EnvoySpec;
	readonly rows: readonly EnvoyBatchRow[];
};
export type EnvoyOutcome = 'queued' | 'ambient' | 'unregistered' | 'rate_limited';
export type EnvoysShape = {
	/** Admits a triaged batch of live inbound messages into an envoy conversation (audience + rate limits + queuing). */
	readonly admitMessages: (
		batch: EnvoyBatch
	) => Effect.Effect<
		{ readonly queued: boolean; readonly outcomes: readonly EnvoyOutcome[] },
		EngineError
	>;
	readonly drain: (
		conversation: string
	) => Effect.Effect<{ readonly ran: boolean; readonly sent: number }, EngineError>;
	/** Starts a background drain for `conversation`, tracked in `settled`. */
	readonly kick: (conversation: string) => Effect.Effect<void>;
	/** Every envoy turn started via `kick` has finished and shipped its replies (`FiberSet.awaitEmpty`). */
	readonly settled: Effect.Effect<void>;
};
export class Envoys extends Context.Service<Envoys, EnvoysShape>()('fuselage/Envoys') {}

export type ChannelTriageShape = {
	/** Releases a held channel burst immediately without waiting for its timer. */
	readonly release: (conversation: string) => Effect.Effect<void, EngineError>;
	/** Every in-flight channel triage decision has finished. */
	readonly decided: Effect.Effect<void>;
	/** Every channel triage decision and the envoy turns it dispatched have finished. */
	readonly settled: Effect.Effect<void>;
	readonly handlers: { readonly [name: string]: RunHandler };
	readonly retries: { readonly [name: string]: RetrySpec };
};
export class ChannelTriage extends Context.Service<ChannelTriage, ChannelTriageShape>()(
	'fuselage/ChannelTriage'
) {}

/** Who runs a conversation's turn: the in-app agent, or the envoy on its instance. */
export type TurnVia = 'Agent' | 'Envoy';
/** The bottom service that breaks triage ↔ envoys ↔ agents. */
export type TurnsShape = {
	readonly drain: (
		conversation: string,
		via: TurnVia
	) => Effect.Effect<{ readonly ran: boolean }, EngineError>;
	/** Releases a conversation held by triage. */
	readonly release: (conversation: string) => Effect.Effect<void, EngineError>;
	/** `Agents.task`, for the runs below it (`ctx.ai.sys_2.task`). */
	readonly task: (task: SystemTask) => Effect.Effect<string, EngineError>;
};
/** A task as the engine starts it: automation-started (`ctx.ai.sys_2.task`) or host-started (`host: true`, `ActiveWorkspace.task`). */
export type SystemTask = TaskStart & {
	readonly host?: true | undefined;
	/** The run that starts it is a visitor's work (`visitorsWork`), and so is the task. */
	readonly visitor?: true | undefined;
};
export class Turns extends Context.Service<Turns, TurnsShape>()('fuselage/Turns') {}

// ── agents ──
/** One turn's drain: whether it ran, and the reply it settled. */
export type TurnResult = { readonly ran: boolean; readonly reply: MessageRow | null };
export type AgentsShape = {
	/** A planned close: every turn holds at its next step; answers once none is inside one. */
	readonly park: Effect.Effect<void>;
	/** Answers once every running agent turn fiber in this engine has finished. */
	readonly settled: Effect.Effect<void>;
	readonly start: (o: {
		/** Its id when the caller derives one (a task's, from its run); a fresh one otherwise. */
		readonly id?: string | undefined;
		readonly kind?: string | null | undefined;
		readonly owner?: string | null | undefined;
		readonly envoy?: string | null | undefined;
		readonly integration?: string | null | undefined;
		readonly thread?: string | null | undefined;
		readonly parent?: string | null | undefined;
		readonly title?: string | null | undefined;
		readonly model?: string | undefined;
	}) => Effect.Effect<string, EngineError>;
	readonly post: (o: {
		readonly conversation: string;
		readonly as: As;
		readonly text: string;
		readonly question?: string | undefined;
		readonly author?: string | null | undefined;
		readonly files?: readonly Json[] | undefined;
		readonly mode?: 'agent' | 'plan' | 'compact' | undefined;
		readonly supersedes?: string | undefined;
		readonly tz?: string | undefined;
		/** The limits this message was counted against, saved with it. */
		readonly charged?: Charged | undefined;
	}) => Effect.Effect<MessageRow, EngineError>;
	/** Runs the conversation once its running turn (if any) ends, so input that landed as it finished is not left queued. */
	readonly kick: (id: string) => Effect.Effect<void>;
	/** Each conversation whose turn no run will finish says so: `Runs.boot` released them. */
	readonly gaveUp: (conversations: readonly string[]) => Effect.Effect<void, EngineError>;
	/** The host's word (`ActiveWorkspace.notify`): a queued system note that wakes the conversation, once per `id`; `false` for a repeat. */
	readonly notify: (o: {
		readonly conversation: string;
		readonly text: string;
		readonly id: string;
		/** Whose turn it wakes (a decision's maker); none: the conversation's last sender. */
		readonly as?: As | undefined;
	}) => Effect.Effect<boolean, EngineError>;
	/**
	 * Starts a system agent's task (`ActiveWorkspace.task`, `ctx.ai.sys_2.task`): a conversation no person attends, acting
	 * as the system under `policies`. Once per `run`; answers the conversation. Refused at the system spending limit.
	 */
	readonly task: (task: SystemTask) => Effect.Effect<string, EngineError>;
	readonly drain: (conversation: string) => Effect.Effect<TurnResult, EngineError>;
	readonly conversation: (id: string) => Effect.Effect<ConversationRow, EngineError>;
	readonly transcript: (
		id: string,
		page?: { readonly before: number; readonly limit: number } | undefined
	) => Effect.Effect<readonly MessageRow[], EngineError>;
	/** The member's own panel uploads as stored `FileRef`s; a refused set fails with the reason. */
	readonly attachments: (
		member: string,
		refs: readonly Json[]
	) => Effect.Effect<readonly Json[], EngineError>;
	/** Stop interrupts the turn's fiber (the in-flight model call included). */
	readonly stop: (id: string) => Effect.Effect<void, EngineError>;
	/** A stopped conversation recalls its stopped objective, then drains. */
	readonly resume: (id: string) => Effect.Effect<TurnResult, EngineError>;
	readonly set_model: (id: string, model: string) => Effect.Effect<void, EngineError>;
	readonly set_notify: (
		id: string,
		member: string,
		notify: boolean
	) => Effect.Effect<
		| { readonly subscribed: false }
		/** The channels beyond their inbox the notice also reaches the member on, as people name them. */
		| { readonly subscribed: true; readonly channels: readonly string[] },
		EngineError
	>;
	/** Waiting input is edited in place; a consumed one is superseded by a new queued input. Answers the row that holds the text. */
	readonly revise: (
		messageId: string,
		text: string,
		by?: Authority | undefined,
		attachments?: readonly Json[] | undefined
	) => Effect.Effect<string, EngineError>;
	/** An independent snapshot before the chosen input, plus that input for the new composer. */
	readonly restart: (
		message: string,
		by: Authority
	) => Effect.Effect<
		{
			readonly conversation: string;
			readonly message: MessageRow;
		},
		EngineError
	>;
	readonly dequeue: (
		messageId: string,
		by?: Authority | undefined
	) => Effect.Effect<void, EngineError>;
	readonly reorder: (
		conversation: string,
		ids: readonly string[],
		by?: Authority | undefined
	) => Effect.Effect<void, EngineError>;
	readonly execute_plan: (id: string, as: As) => Effect.Effect<TurnResult, EngineError>;
	readonly discard_plan: (id: string) => Effect.Effect<void, EngineError>;
	/** Archives (or restores) an in-app conversation, by its owner: off the list, nothing else changes. */
	readonly archive: (
		id: string,
		archived: boolean,
		by: Authority
	) => Effect.Effect<void, EngineError>;
	/** Deletes an in-app conversation for good, by its owner, with its messages and sub-agents. */
	readonly remove: (id: string, by: Authority) => Effect.Effect<void, EngineError>;
	/** Multi-turn walkthrough planning using read-only workspace tools and deterministic schema output. */
	readonly guide: (request: GuideRequest) => Effect.Effect<GuideAnswer, EngineError>;
	readonly confirm: (
		messageId: string,
		approve: boolean,
		by: Authority,
		options?: { readonly session?: boolean; readonly edits?: ActEdits }
	) => Effect.Effect<TurnResult, EngineError>;
	/** System 2's listed models and default; `deciders` System 1's (empty when the host binds none). */
	readonly models: Effect.Effect<
		{
			readonly models: readonly AiModel[];
			readonly default: string;
			readonly deciders: { readonly models: readonly AiModel[]; readonly default: string };
		},
		EngineError
	>;
	readonly handlers: { readonly [name: string]: RunHandler };
};
export class Agents extends Context.Service<Agents, AgentsShape>()('fuselage/Agents') {}

// ── links ──
export type OutboundFile = {
	readonly id: string;
	readonly name: string;
	readonly mime: string;
	readonly bytes: Uint8Array;
	readonly url?: ((expiresInS: number) => Effect.Effect<string, PortFailure>) | undefined;
};
export type LinksShape = {
	/** Opens (or joins) the instance's held link (`RcMap`, `acquireRelease(open, close)`). */
	readonly open: (instance: string) => Effect.Effect<void, EngineError>;
	readonly close: (instance: string) => Effect.Effect<void>;
	/** A committed change of what the instance's link opened with (configuration, pause, delete): close, then reopen as the row is now. */
	readonly changed: (instance: string) => Effect.Effect<void>;
	readonly typing: (
		instance: string,
		to: string,
		on: boolean
	) => Effect.Effect<void, FacilityFailure | Unavailable>;
	/** A provider's refusal of the message is `SendRefused` (permanent or retried). */
	readonly send: (
		instance: string,
		message: Json,
		attachments: readonly OutboundFile[]
	) => Effect.Effect<SendReceipt, FacilityFailure | Unavailable | SendRefused | Fenced>;
	readonly request: (
		instance: string,
		operation: Json
	) => Effect.Effect<Json, FacilityFailure | Unavailable | Fenced>;
};
export class Links extends Context.Service<Links, LinksShape>()('fuselage/Links') {}

// ── outbound conversation messages ──
export type OutboundShape = {
	/** One delivery pass over the queued outbound rows. */
	readonly deliver: Effect.Effect<{ readonly sent: number; readonly failed: number }, EngineError>;
	/** The instance's link connected: what waits for it is due now. */
	readonly resume: (instance: string) => Effect.Effect<void, EngineError>;
	/** Durably correlate an in-flight send before the provider contacts its recipient. */
	readonly reference: (
		instance: string,
		reference: OutboundReference
	) => Effect.Effect<void, EngineError>;
	readonly delivered: (
		instance: string,
		provider_id: string,
		report: DeliveryReport
	) => Effect.Effect<void, EngineError>;
	/** Records the environment's epoch. */
	readonly activate: Effect.Effect<void, EngineError>;
	readonly handlers: { readonly [name: string]: RunHandler };
};
export class Outbound extends Context.Service<Outbound, OutboundShape>()('fuselage/Outbound') {}

// ── guest crossings ──
/** Bytes of a crossing ride `bins`, referenced from `args` as `{ "$bin": n }`. */
type Bins = { readonly bins?: readonly Uint8Array[] | undefined };
/** One facility member's call; `lower()` decodes `args` per member. */
type FacilityArm<T extends string> = { readonly _tag: T; readonly args: readonly Json[] } & Bins;
export type FacilityCall = { [K in FacilityMember]: FacilityArm<K> }[FacilityMember];
/** A guest request to the host, decoded once at the crossing; calls issued before the microtask queue drains cross together. */
export type CrossCall =
	| {
			readonly _tag: 'read';
			readonly read: ReadIR;
	  }
	| {
			readonly _tag: 'act';
			readonly acts: ActsRequest['acts'];
			readonly outputs: readonly string[];
			readonly options: { readonly key?: string | undefined };
	  }
	| {
			readonly _tag: 'schedule';
			readonly automation: string;
			readonly input: Json;
			readonly at?:
				| string
				| {
						readonly day: string;
						readonly time?: string | undefined;
						readonly zone?: string | undefined;
				  }
				| undefined;
			readonly key?: string | undefined;
			readonly conflict?: 'replace' | 'earliest' | 'keep' | undefined;
			readonly grain?: string | undefined;
	  }
	| {
			readonly _tag: 'unschedule';
			readonly automation: string;
			readonly key: string;
	  }
	/** Attachments may carry the run's bytes (`TransientFile`), in `bins`. */
	| ({ readonly _tag: 'notify'; readonly notices: Json } & Bins)
	/** `ctx.send`: `to` is an automation's addressee, `null` in a sync body (its instance's conversation driver). */
	| ({ readonly _tag: 'send'; readonly to: string | null; readonly message: Json } & Bins)
	/** `ctx.request`: `to` is the automation's target, `null` in a sync or integration body (its instance). */
	| { readonly _tag: 'request'; readonly to: string | null; readonly operation: Json }
	/** `ctx.sync_control`: a remote sync's "Sync now". */
	| {
			readonly _tag: 'sync_control';
			readonly model: string;
			readonly sync: string;
			readonly input: Json;
	  }
	/** `ctx.logs.list`. */
	| { readonly _tag: 'logs.list'; readonly read: LogsRead }
	/** `ctx.progress` (automations only). */
	| { readonly _tag: 'progress'; readonly progress: Json }
	/** `scan.checkpoint`: durable checkpoint + chunk-scoped readGuard reset at each 2-arg `ctx.query.<model>(read, onBatch)` boundary. */
	| {
			readonly _tag: 'scan.checkpoint';
			readonly checkpoint?: Json | undefined;
			readonly more?: boolean | undefined;
	  }
	/** `file.emit`: streaming export row sink for `file.write({ context, emit }, ctx)`. */
	| {
			readonly _tag: 'file.emit';
			readonly rows: readonly Json[];
	  }
	| FacilityCall;
/** The host half of a crossing: answers in call order. Interrupting it ends the crossing (no signal). */
export type Bridge = {
	readonly cross: (calls: readonly CrossCall[]) => Effect.Effect<readonly CrossAnswer[]>;
};
export type GuestShape = {
	/** One fresh-isolate run of one body; a budget, a throw or a bad answer is a `failed` outcome, never a failure of this Effect. */
	readonly invoke: (invocation: Invocation, bridge: Bridge) => Effect.Effect<GuestOutcome>;
	/**
	 * Several bodies of one kind in one isolate run, so a wave crosses once: one outcome per part, in order. A budget
	 * (crossings and reads are the invocation's, shared) or an isolate failure fails every part.
	 */
	readonly invokeEach: (
		invocation: Omit<Invocation, 'target' | 'input'>,
		parts: readonly GuestPart[],
		bridge: Bridge
	) => Effect.Effect<readonly GuestOutcome[]>;
	/** Runs a host-selected source program through the same generation, isolate ownership and cumulative budgets. */
	readonly invokeProgram: (
		program: GuestProgram,
		invocation: Invocation,
		bridge: Bridge
	) => Effect.Effect<GuestOutcome>;
};
export class Guest extends Context.Service<Guest, GuestShape>()('fuselage/Guest') {}

/** Whose lines an invocation's events are when no run, turn or connection is at work. */
export type EventCaller = Pick<Authority, 'actor' | 'agent' | 'preview'>;
export type InvocationEvents = {
	readonly emit: (
		severity: 'info' | 'warn' | 'error',
		event: string,
		attributes: { readonly [key: string]: Json }
	) => Effect.Effect<void>;
};
export type TelemetryShape = {
	/** One invocation's events, each written to the host's runtime log as it happens. */
	readonly open: (invocation: string, caller: EventCaller) => InvocationEvents;
};
export class Telemetry extends Context.Service<Telemetry, TelemetryShape>()('fuselage/Telemetry') {}

// ── facilities (`engine/facilities.ts`, shared by every host) ──
export type FacilitiesShape = {
	/**
	 * One facility crossing by its `_tag`, through the host's ports; a failure is the answer, never a failure of this Effect.
	 * What it makes goes to `files` when given, else where its `for` says.
	 */
	readonly dispatch: (call: FacilityCall, files?: FacilityFiles) => Effect.Effect<CrossAnswer>;
	/** A stored file as the parts a model reads: an image or text itself, any other what Convert reads from it. */
	readonly modelFiles: (
		fileId: string
	) => Effect.Effect<readonly ModelFile[], FacilityFailure | Unavailable>;
};
export class Facilities extends Context.Service<Facilities, FacilitiesShape>()(
	'fuselage/Facilities'
) {}
