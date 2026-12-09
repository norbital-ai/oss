import type { Json } from '@norbital-ai/store';
// What a host hands a release and gets back: the ports of one serving generation (`HostPorts`), a branch it prepares
// or administers (`BranchPorts`), an environment's integration links (`LinkHost`), and the full `HostApi` a release answers.
// Promise + AbortSignal throughout; an answer the host interprets rejects with an encoded `HostApiFailure`.
import { Schema } from 'effect';
import type { MintedSession, FounderAnswer } from './answers.ts';
import type { AuditPort } from './audit.ts';
import type { Authority, AgentMark } from './authority.ts';
import type { HostTenantDb } from './db.ts';
import type { BrowserPort } from './browser.ts';
import type {
	BundlerPort,
	ConvertPort,
	DeadlinesPort,
	Facilities,
	FilesPort,
	GeocoderPort,
	KeysPort,
	McpPort,
	RenderPort,
	TcpPort,
	WebReadPort
} from './facilities.ts';
import type { GuestIsolatesPort } from './guest.ts';
import type { ImagesPort } from './media.ts';
import type {
	InstanceAdmin,
	LinksPort,
	OAuthClient,
	OAuthVendor,
	Provider
} from './integrations.ts';
import type { MigrationImpact } from './migration-impact.ts';
import type { Off } from './off.ts';
import type { HostApiCore, Release, Signal } from './ports.ts';
import type { StudioPort } from './studio.ts';
import type {
	HostSkill,
	HostTool,
	NoteLink,
	SearchAnswer,
	SearchRequest,
	WorkspaceFault,
	WorkspaceNote,
	WorkspacePort
} from './tools.ts';

// ── what the host hands over ──
/** A host banner above every page; `link` is its one optional action link. */
export type ShellNotice = {
	readonly text: string;
	readonly tone?: 'info' | 'warning';
	readonly link?: {
		readonly href: string;
		readonly action?: string;
	};
};
/** Another workspace the caller belongs to, for the shell's switcher. */
export type WorkspaceLink = { handle: string; name: string; href: string };
/** The shell's host parts; `studio` and `organization.write` may reject with an encoded `HostFailure`. */
export type ShellPorts = {
	/** Read on every request: the host may rename or rebrand the workspace while it serves. */
	readonly workspace: () => {
		readonly name: string;
		readonly handle: string;
		readonly icons?: readonly {
			readonly src: string;
			readonly sizes: string;
			readonly type: string;
		}[];
	};
	readonly push?: { readonly public_key: string };
	readonly studio?: StudioPort;
	/** The agent panel is offered. */
	readonly ai?: boolean;
	/** The environment badge's name (`production` shows none). */
	readonly environment?: string;
	readonly notice?: (auth: Authority) => Promise<ShellNotice | null>;
	readonly organization?: {
		write(auth: Authority, branding: { logo: string | null }): Promise<void>;
	};
	/** The host's apex origin (sign-in hand-off, the workspace switcher). */
	readonly apex?: string;
	/** Set when this shell serves a preview environment: the live workspace's address (top-level preview loads redirect there). */
	readonly live?: string;
	/**
	 * Where an administrator repairs this workspace when it will not open (the host's recovery Foundry). A host with no
	 * recovery of its own (a self-hosted server) sets none; the failure card then offers only a retry.
	 */
	readonly recovery?: string;
	/**
	 * Where an administrator sees this workspace's usage, cost, payment card and invoices (the host's billing page);
	 * Settings embeds it. A host that bills nothing sets none.
	 */
	readonly billing?: string;
	readonly workspaces?: (auth: Authority) => Promise<readonly WorkspaceLink[]>;
	/**
	 * The shell's Feedback dialog: `send` takes what a person wrote, `sent` answers what that person sent before and
	 * what became of each. A host that takes no feedback sets none and the shell offers no dialog.
	 */
	readonly feedback?: {
		readonly send: (auth: Authority, feedback: Feedback) => Promise<void>;
		readonly sent: (auth: Authority) => Promise<readonly SentFeedback[]>;
	};
	/** Page views as the shell saw them, in order; a host that keeps no usage sets none and the shell sends nothing. */
	readonly usage?: (auth: Authority, views: readonly PageView[]) => Promise<void>;
};
/** What a host tool list is for: one agent conversation, or one automation run's inference. */
export type ToolSubject =
	| { readonly conversation: string }
	| { readonly run: string };
/**
 * A system agent's task: an agent conversation no person attends, acting as the system under `policies`. `run` names
 * it to its starter (the automation run, or the host's own id for the work).
 */
export const TaskStart = Schema.Struct({
	run: Schema.String,
	/** The conversation's title: three to five words. */
	description: Schema.String,
	prompt: Schema.String,
	/** Optional steering key: steers an active task worker for this key in place instead of spawning a parallel worker. */
	key: Schema.optionalKey(Schema.NonEmptyString),
	/** Stored file references the task's first message carries (a feedback's, as the shell sent them). */
	files: Schema.optionalKey(Schema.Array(Schema.Json)),
	/** Optional policies granted to a host-started system task (empty array = source only, no workspace records). */
	policies: Schema.optionalKey(Schema.Array(Schema.String)),
	/** Optional host-managed USD spending caps for this task (overrides workspace defaults when supplied). */
	limits: Schema.optionalKey(
		Schema.Struct({
			monthly: Schema.NullOr(Schema.Number),
			task: Schema.NullOr(Schema.Number)
		})
	)
});
export type TaskStart = typeof TaskStart.Type;
/** How a task ended: `completed` with its last words, `question` when they ask its starter, `error` or `cancelled`. */
export type TaskEnd = {
	readonly run: string;
	readonly conversation: string;
	readonly state: 'completed' | 'question' | 'error' | 'cancelled';
	readonly text: string;
};
/** What a person sent from the shell's Feedback dialog: their words, the files they attached and the page they were on. */
export type Feedback = {
	readonly text: string;
	/** Stored file references of what they attached, as an agent message carries them. */
	readonly files: readonly Json[];
	readonly route: string;
};
/** Something a person sent before, as its sender sees it: their words, where it stands and the last word on it. */
export const SentFeedback = Schema.Struct({
	id: Schema.String,
	text: Schema.String,
	at: Schema.String,
	/** `received`: nobody works on it yet; `working`: being worked on; `done`: live has the fix; `closed`: dismissed; `platform`: passed to the platform. */
	status: Schema.Literals(['received', 'working', 'done', 'closed', 'platform']),
	/** The assistant's last report on it or an administrator's last reply, whichever is later. */
	reply: Schema.NullOr(
		Schema.Struct({
			by: Schema.Literals(['assistant', 'administrator']),
			text: Schema.String,
			at: Schema.String
		})
	)
});
export type SentFeedback = typeof SentFeedback.Type;
/** One page a person had open: its route pattern (no record id, no query) and how long it stayed open. */
export type PageView = {
	readonly route: string;
	readonly dwell_ms: number;
};
/** One static diagnostic returned by a Code Mode script linter. */
export type CodeModeLintDiagnostic = {
	readonly code: string;
	readonly severity: 'error' | 'warning';
	readonly line: number;
	readonly column: number;
	readonly message: string;
};
/** Options for linting a Code Mode script against a workspace's generated SDK declarations. */
export type CodeModeLintOptions = {
	readonly sdkDts: string;
	readonly http: boolean;
	readonly allowMultiMutation?: boolean;
	readonly inputNames?: readonly string[];
};
/** Result of linting and transpiling a Code Mode script. */
export type CodeModeLintResult =
	| {
			readonly ok: true;
			readonly js: string;
			readonly warnings: readonly CodeModeLintDiagnostic[];
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly CodeModeLintDiagnostic[];
	  };
/** TypeScript + AST static linter for Code Mode scripts (sync or async across cell boundaries). */
export type CodeModeLinter = (
	code: string,
	options: CodeModeLintOptions
) => CodeModeLintResult | Promise<CodeModeLintResult>;
/** The agent's host parts; the release's own source (`workspace_grep`) and attachments are the release's. */
export type AgentPorts = {
	/** The person's current working source (the default for source tools); none where they author nothing. */
	readonly draft?: (a: Authority) => Promise<WorkspacePort | undefined>;
	/** ripgrep over this author's working tree (`workspace_grep`). */
	readonly search?: (a: Authority, request: SearchRequest) => Promise<SearchAnswer | undefined>;
	/**
	 * Host tools (Foundry authoring, browser, personal skills): a fixed list, or the actor's catalogue per turn.
	 * `subject` is what the tools work for: an agent conversation, or an automation run's inference.
	 */
	readonly host_tools?:
		| readonly HostTool[]
		| ((a: Authority, subject: ToolSubject) => Promise<readonly HostTool[]>);
	/** A system agent's task ended (`ActiveWorkspace.task`, `ctx.ai.sys_2.task`): told once, whatever ended it. */
	readonly task_ended?: (end: TaskEnd) => Promise<void>;
	/** Host skills merged into `skill` on in-app staff turns: the platform authoring skill, the person's own skills. */
	readonly skills?: (a: Authority) => Promise<{ readonly [name: string]: HostSkill }>;
	/** Reject pending host tool approvals from the previous turn; return only IDs actually rejected. */
	readonly on_turn_start?: (conversation: string) => Promise<readonly string[]>;
	/**
	 * Workspace events after `since` (ISO), oldest first: an in-app conversation whose person hears one is told it once,
	 * at its next step. The release's wake also delivers each to the bell of whoever its `to` names.
	 */
	readonly events?: (since: string) => Promise<readonly WorkspaceNote[]>;
	/**
	 * Something in the workspace failed, told each time it does. Answers where the host follows it up, which the
	 * administrators' notice of it opens; `null`: it does not.
	 */
	readonly fault?: (fault: WorkspaceFault) => Promise<NoteLink | null>;
	/** Host-provided TypeScript + AST static linter for Code Mode scripts (sync or async across cell boundaries). */
	readonly codeModeLinter?: CodeModeLinter;
	/**
	 * How many agent turns this generation is running, each time that count changes. A turn works on after the request
	 * that started it has answered, so a host that closes an idle generation keeps this one open while any runs.
	 */
	readonly turns?: (running: number) => void;
};
/**
 * One serving generation of an environment: the host's `facilities` and what it serves around them. Every member is
 * required; one the host may leave out takes `off`.
 */
export type HostPorts = {
	readonly facilities: Facilities;
	/** This environment's epoch (a fork's rows are never sent). */
	readonly epoch?: string;
	/** `<tenant>/<environment>`: the deadlines scope and the log key. */
	readonly scope: string;
	readonly release: Release;
	/** The workspace's public URL with its path prefix (`https://host/acme`), no trailing slash. */
	readonly public_url: string;
	/** The host's own guest runner: isolates it makes, meters and ends for guest code (bodies, page loaders, `run_js`). */
	readonly guests: GuestIsolatesPort;
	readonly deadlines: DeadlinesPort;
	readonly images: ImagesPort;
	/** The confined bundler for the agent's file runs; `off`, `run_js` runs inline code only. */
	readonly bundler: BundlerPort | Off;
	readonly convert: ConvertPort | Off;
	/** The host's headless browser printing a record's print route (`ctx.convert.record`); `off`, that call is unavailable. */
	readonly render: RenderPort | Off;
	readonly geocoder: GeocoderPort | Off;
	readonly web: WebReadPort | Off;
	readonly browser: BrowserPort | Off;
	readonly mcp: McpPort | Off;
	/** The environment's live integration links. */
	readonly links: LinksPort | Off;
	readonly shell: ShellPorts;
	readonly agent: AgentPorts;
	/** The kernel's meter: as each run of a wake starts, the run begins the next unit, with a CPU budget of its own. */
	readonly units?: { next(): Promise<void> };
	/**
	 * Why the previous generation ended, when the kernel stopped it past a unit's CPU budget: the runs it left `running`
	 * fail `cpu_budget` with this message instead of rerunning (they would only overrun again).
	 */
	readonly overran?: string;
	/** Optional host callback invoked when committed writes capture live deltas, for cross-node live fan-out. */
	readonly on_delta?: (captured: readonly Json[]) => void;
};
/**
 * A branch the host works on outside any serving generation: the lifecycle prepares one (provision, reset, probe,
 * restore), and an operator changes a live one's integration instances. No guest code runs.
 */
export type BranchPorts = {
	readonly release: Release;
	readonly database: HostTenantDb;
	/** `<tenant>/<environment>`: scopes branch live publications to this environment's serving generations. */
	readonly scope?: string;
	/** The environment's durable host store; founder bootstrap, which mutates identity, refuses without it. */
	readonly audit?: AuditPort;
	/** As `LinkHost.keys`: credential restore seals through it, and refuses without it. */
	readonly keys?: KeysPort;
};
/** An integration instance's row, as its sealed credentials open with it. */
export type InstanceRow = {
	readonly integration: string;
	readonly owner: string | null;
	readonly active: boolean;
	readonly configuration: Json;
	readonly import_start: Json | null;
};
/** An environment's sealed integration credentials, under each instance's epoch; a failure is encoded. */
export type HostCredentials = {
	open(instance: string): Promise<{
		epoch: string;
		row: InstanceRow;
		values: ReadonlyMap<string, Json>;
	}>;
	read(instance: string): Promise<{
		epoch: string | null;
		row: InstanceRow;
		values: ReadonlyMap<string, Json>;
	}>;
	write(
		instance: string,
		epoch: string | null,
		changes: ReadonlyMap<string, Json | null>,
		rotate?: boolean
	): Promise<string | null>;
};
/** An environment's integration links: they outlive idle generations and re-enter the current one. */
export type LinkHost = {
	readonly release: Release;
	readonly database: HostTenantDb;
	/** As `Facilities.keys`: the sealed credentials open through it. */
	readonly keys: KeysPort;
	/** As `HostPorts.public_url`: every webhook URL and the default OAuth callback are under it. */
	readonly public_url: string;
	/**
	 * Optional host-shared OAuth callback (`<platformOrigin>/hooks/oauth/callback`) for multi-tenant hosts
	 * whose workspaces live on dynamic subdomains. Embeds `tenant` in OAuth `state` so one registered URI serves all workspaces.
	 */
	readonly oauth_callback?: { readonly url: string; readonly tenant: string };
	readonly providers: readonly Provider[];
	/** The host's OAuth clients (Google), signing in every definition that names none of its own. */
	readonly oauth?: Partial<Record<OAuthVendor, OAuthClient>>;
	/** Runs `work` on the scope's current generation, outside compute admission (a link's ingest). */
	enter<T>(work: (workspace: ActiveWorkspace) => Promise<T>): Promise<T>;
	/** As `enter`, admitted under the compute envelope (a guest body: a custom conversation's webhook, a test send). */
	admit<T>(work: (workspace: ActiveWorkspace) => Promise<T>): Promise<T>;
	/** Wraps the sealed credentials the links write through, so credential I/O can survive a retirement. */
	credentials?(sealed: HostCredentials): HostCredentials;
	/** The providers' network: a cell has no `fetch` of its own. */
	readonly fetch: typeof fetch;
	/** The providers' TCP/TLS (IMAP, SMTP), as `Facilities.ports.outbound.tcp`. */
	readonly tcp: TcpPort;
	log?(line: string): void;
};

// ── what the host gets ──
/** One cron the manifest declares: an automation's (`id` its name) or a remote sync's periodic read. */
export type CronEntry = { readonly id: string; readonly cron: string; readonly zone: string };
/**
 * `ran: false`: a repeat of `(id, slot)`, a run that only read and wrote nothing, or a resting cron. `until`: the cron
 * rests, and while the workspace is not in use the host need not fire it before this instant.
 */
export type CronFired = { readonly ran: boolean; readonly until?: string };
/** A release activated for one workspace (HOST_API v1): `stopTask` and `ingest_delta` are optional. */
export type ActiveWorkspaceV1 = {
	/**
	 * The release's routes for this generation, the request as the workspace sees it (no host prefix): the shell host
	 * (`/__fuselage/session/*`, `/__fuselage/shell*`, the PWA manifest), files, the data protocol and `/hooks/<path>` automation
	 * webhooks; `null` when none is the release's. Event streams end when the generation closes.
	 */
	handle(request: Request, options: { readonly address: string }): Promise<Response | null>;
	/**
	 * Protected public-page loading and HTML rendering share one read-only guest invocation. A host routes public
	 * documents here before static client serving, passing the original request and keeping the returned cookies,
	 * status, cache and content-security headers; serving `index.html` for a public route bypasses rendering.
	 */
	render(
		request: Request,
		options: Signal & { readonly address: string }
	): Promise<Response | null>;
	/** One deadline wake: every due run of the environment, then `deadlines.settle`. */
	wake(options: Signal): Promise<void>;
	/** Signal work due during an existing wake without entering another compute envelope. */
	pulse(options: Signal): Promise<boolean>;
	/** Every cron the manifest declares; the host's clock computes their slots. */
	crons(): Promise<readonly CronEntry[]>;
	/** Runs cron `id` for `slot` (an ISO minute), once per `(id, slot)`; `ran: false` for a repeat or a run that wrote nothing. */
	fire(id: string, slot: string, options: Signal): Promise<CronFired>;
	/**
	 * A planned close: ordinary pages and requests go on; no new job or automation call starts. Active automations get `automations_ms` to end, while
	 * turns work on; then every turn holds at its next step. Answers once no step is running; the host then closes the
	 * generation and the next one takes the turns over. A host bounds the wait.
	 */
	park(options: Signal & { readonly automations_ms: number }): Promise<void>;
	/** Interrupts every guest invocation and in-flight crossing of this generation; the host then ends its pool. */
	close(): Promise<void>;
	/**
	 * The host's word to an agent conversation (the end of work it carried on for a turn, such as a host tool's job):
	 * one queued system note that wakes the conversation. `id` makes it once: a repeat of `(conversation, id)` adds
	 * nothing, across restarts, and answers `false`. A conversation that does not exist is refused.
	 */
	notify(note: { readonly conversation: string; readonly text: string; readonly id: string }, options: Signal): Promise<boolean>;
	/**
	 * Starts a system agent on `task` under the host-supplied `policies` and `limits`, and answers
	 * its conversation. Once per `run`: a repeat answers the same conversation and starts nothing. Refused at the
	 * spending limit. Its end is told through `AgentPorts.task_ended`.
	 */
	task(task: TaskStart, options: Signal): Promise<string>;
	/** Stops a running system task's conversation immediately. */
	stopTask?(conversation: string, options: Signal): Promise<void>;
	/** Ingests live deltas captured on another node and fans them out to this generation's local subscribers. */
	ingest_delta?(captured: readonly Json[]): Promise<void>;
	readonly identity: {
		/** The caller's authority from the request's session, or `null`. */
		authority(request: Request, options: Signal): Promise<Authority | null>;
		/** `session.mint` for an active member; `null` for none. `agent`: minted for the agent's browser (`Authority.agent`). */
		mint(
			user: string,
			options: Signal & { readonly agent?: AgentMark }
		): Promise<MintedSession | null>;
	};
};
/** A release activated for one workspace (HOST_API v2 to v4): `stopTask` and `ingest_delta` are required. */
export type ActiveWorkspaceV2 = Omit<ActiveWorkspaceV1, 'stopTask' | 'ingest_delta'> & {
	/** Stops a running system task's conversation immediately. */
	stopTask(conversation: string, options: Signal): Promise<void>;
	/** Ingests live deltas captured on another node and fans them out to this generation's local subscribers. */
	ingest_delta(captured: readonly Json[]): Promise<void>;
};
/** A release activated for one workspace across any supported HOST_API major version. */
export type ActiveWorkspace = ActiveWorkspaceV1;
/** A seed asset a restore reads: its path in the pack, digest, size and media type. */
export type SeedAsset = {
	readonly path: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly content_type: string;
};
/** Where a capture's next page starts: a model and the last id read of it (`null`: its first row). */
export const PackCursor = Schema.Struct({ model: Schema.String, after: Schema.NullOr(Schema.String) });
export type PackCursor = typeof PackCursor.Type;
/** One page of a capture: rows of one model as a pack holds them, the assets their files name, and the next page. */
export type PackCapture = {
	readonly model: string;
	readonly rows: readonly { readonly [field: string]: Json }[];
	readonly assets: readonly SeedAsset[];
	readonly next: PackCursor | null;
};
/** One pack-load step's answer: `more` to enter again, `loaded`, or `hadRows` (the branch had rows; nothing changed). */
export const PackStep = Schema.Literals(['more', 'loaded', 'hadRows']);
export type PackStep = typeof PackStep.Type;
/**
 * A pack load in bounded steps ("Limits and liveness"): the host enters `step` once per unit of work
 * until it answers other than `more`. Each step commits on its own, so a failed load leaves the steps before it: load
 * into a branch the host drops on failure.
 */
export type PackLoad = {
	step(options: Signal): Promise<PackStep>;
};
/** A branch of a workspace database the host prepared (HOST_API v1): `next_due` is optional. */
export type WorkspaceBranchV1 = {
	readonly schema: {
		/**
		 * Engine tables, then the release's schema plan (destructive steps only when accepted). Answers what it
		 * did: each pending step's rows and the whole duration, measured on this branch.
		 */
		migrate(
			options: Signal & { readonly accept?: true | readonly string[] }
		): Promise<MigrationImpact>;
	};
	/** Earliest due instant in `sys_run` / `fus_timer` on this branch (for hosts persisting deadlines across cutover/seed/restore). */
	next_due?(options: Signal): Promise<string | null>;
	readonly packs: {
		/**
		 * A seed pack by name (`base` from the release, or a host-streamed private seed pack such as `'__private'` served
		 * over `ArtifactPort` under `../seed/<pack>/`), its assets into `files` when given, ready to load in steps.
		 */
		load(
			pack: string,
			options: Signal & { readonly at: string; readonly files?: FilesPort }
		): Promise<PackLoad>;
		/**
		 * Rows `fuselage seed` sent, held only in memory, decoded here and loaded in steps like a pack; each of
		 * `assets` is read through `asset` into `files`.
		 */
		restore(
			rows: { readonly [model: string]: readonly { readonly [field: string]: Json }[] },
			options: Signal & {
				readonly at: string;
				readonly start: readonly string[];
				readonly assets: readonly SeedAsset[];
				readonly asset: (path: string, options: Signal) => Promise<Uint8Array>;
				readonly files: FilesPort;
			}
		): Promise<PackLoad>;
		/**
		 * The branch's teams, members, integration instances and workspace rows as `restore` takes them, a page at a
		 * time from `cursor` (`null`: the start) until `next` is `null`. A file is the asset `assets/<sha256>/<name>`; its bytes stay the host's.
		 */
		capture(cursor: PackCursor | null, options: Signal): Promise<PackCapture>;
		/** Rows per captured model: equal after a `restore` of the whole capture. */
		counts(options: Signal): Promise<{ readonly [model: string]: number }>;
	};
	readonly identity: {
		founder(address: string, options: Signal & { readonly at: string }): Promise<FounderAnswer>;
		capture(options: Signal): Promise<string>;
		restore(snapshot: string, options: Signal): Promise<void>;
	};
	/**
	 * Integration instances as the host's operator changes them, for a host whose links on this branch are stopped (it
	 * reopens them after). Each change bumps the row's `revision` and commits on its own; values never leave the release.
	 */
	readonly integrations: {
		/** A restored branch's session instances lose their credentials and read `unpaired`. */
		unpair_sessions(options: Signal): Promise<void>;
		/** One instance as an operator observes it; `not_found` for no such instance. */
		status(instance: string, options: Signal): Promise<InstanceAdmin>;
		/**
		 * Pauses or resumes an instance, fenced by the `revision` its status read: `conflict` when it moved.
		 * Credentials and envoy channel bindings stay intact.
		 */
		configure(
			instance: string,
			change: { readonly active: boolean; readonly revision: number },
			options: Signal
		): Promise<InstanceAdmin>;
		/**
		 * Replaces every sealed credential of an instance with `values` under a rotated epoch, fencing any earlier link.
		 * The instance is paused first, so a failed or interrupted restore leaves it paused; then it takes `active` and
		 * reads `unpaired` until its own link opens. `conflict` when another link moved its epoch meanwhile.
		 */
		restore(
			instance: string,
			values: { readonly [name: string]: Json },
			options: Signal & { readonly active: boolean }
		): Promise<void>;
	};
};
/** A branch of a workspace database the host prepared (HOST_API v2 to v4): `next_due` is required. */
export type WorkspaceBranchV2 = Omit<WorkspaceBranchV1, 'next_due'> & {
	/** Earliest due instant in `sys_run` / `fus_timer` on this branch (for hosts persisting deadlines across cutover/seed/restore). */
	next_due(options: Signal): Promise<string | null>;
};
/** A branch of a workspace database across any supported HOST_API major version. */
export type WorkspaceBranch = WorkspaceBranchV1;
/** A workspace's integration links: their port, sealed credentials, hooks and the open count the host reads to idle them. */
export type WorkspaceLinks = {
	/** Relayed, not interpreted: hand it to `activate` as `links`; its failures are the release's own. */
	readonly port: LinksPort;
	/** The sealed credentials the links write through, failures encoded (another owner's `LinkHost.credentials` may retry here). */
	readonly credentials: HostCredentials;
	/** Reopens every active, paired instance this host's providers serve. */
	resume(options: Signal): Promise<void>;
	/** How many links are open now: with none, the host may close these links until it needs them again. */
	open(): Promise<number>;
	/** Closes every link; status streams end. The host then ends its pool. */
	close(): Promise<void>;
	/** `/hooks/integration/<instance>…` and `/hooks/oauth/callback`, the request as the workspace sees it; `null` otherwise. */
	hook(request: Request): Promise<Response | null>;
	/**
	 * `/__fuselage/integrations/*` for a caller the current generation signs in (`LinkHost.enter`); `null` for another
	 * path.
	 */
	admin(request: Request): Promise<Response | null>;
};
/** A release's schema state, opaque to the host: it stores one and hands it back to `schema.destructive`. */
export const SchemaSlice = Schema.Json;
export type SchemaSlice = typeof SchemaSlice.Type;
/** A tree's `migrations/`: each file's text by its path in the tree (`migrations/0002_notes.sql`). */
const Migrations = Schema.Record(Schema.String, Schema.String);
/**
 * `schema.carry`'s input, each side a tree's `migrations/`: `base` where an author's line left live, `live` live's now,
 * and `line` each of the line's commits, oldest first.
 */
export const MigrationCarry = Schema.Struct({
	base: Migrations,
	live: Migrations,
	line: Schema.Array(Migrations)
});
export type MigrationCarry = typeof MigrationCarry.Type;
const carriedBase = {
	path: Schema.String,
	target: Schema.String,
	clashes: Schema.Array(Schema.String),
	snapshot: Schema.String,
	lock: Schema.String,
	at: Schema.Number
};
/**
 * One of the author's migrations set on top of live: `path` the author's, `target` its place after live's. Its file is
 * `text`, or, where the author edited what the generator wrote, the host's three-way merge of `merge.theirs` (the
 * author's file) from `merge.base` (what the generator wrote them) onto `merge.ours` (what it writes on live).
 * `clashes` say, in plain words, why it must stop for the author. `snapshot` and `lock` are the `migrations/` files after
 * it, and `at` the line's commit that brought it.
 */
export const CarriedMigration = Schema.Union([
	Schema.Struct({ ...carriedBase, text: Schema.String }),
	Schema.Struct({
		...carriedBase,
		merge: Schema.Struct({ base: Schema.String, ours: Schema.String, theirs: Schema.String })
	})
]);
export type CarriedMigration = typeof CarriedMigration.Type;
type HostApiBase = Omit<HostApiCore, 'version'> & {
	/** Whether a request may run a guest body, so the host admits only these under its compute envelope. */
	needs_guest(request: Request): Promise<boolean>;
	readonly schema: {
		/** The schema state the release plans from (what a successor's plan is diffed against). */
		slice(release: Release, options: Signal): Promise<SchemaSlice>;
		/** The destructive steps planning `release` over `applied` (another release's `slice`) would take. */
		destructive(
			applied: SchemaSlice,
			release: Release,
			options: Signal
		): Promise<readonly string[]>;
		/**
		 * An author's migrations set on top of live's, with this release's generator: a merged migration stays byte for
		 * byte, the author's are renumbered after it and written again from live's schema. Rejects when nothing can be
		 * written (an unreadable snapshot, a rename of something live dropped).
		 */
		carry(input: MigrationCarry, options: Signal): Promise<readonly CarriedMigration[]>;
	};
	links(host: LinkHost, options: Signal): Promise<WorkspaceLinks>;
};
/** HOST_API v1 wire contract (cell-based runtime): `stopTask`, `ingest_delta` and `next_due` are optional. */
export type HostApiV1 = HostApiBase & {
	readonly version: 1;
	readonly codeModeLinter?: undefined;
	/**
	 * Applies the artifact's verified migration files (checksummed, one transaction each under the `fuselage:schema`
	 * advisory lock, ledger and receipt committed with the file) and activates the release. Refuses a bundle whose
	 * recorded needs name a facility left `off`, live schema drift from the verified lock (even when every applied
	 * checksum matches), and a database with no migration ledger: an existing schema is never adopted.
	 */
	activate(ports: HostPorts, options: Signal): Promise<ActiveWorkspaceV1>;
	branch(ports: BranchPorts, options: Signal): Promise<WorkspaceBranchV1>;
};
/** HOST_API v2 wire contract (native ESM runtime): `stopTask`, `ingest_delta` and `next_due` are required, and `codeModeLinter` may be exposed directly on the contract. */
export type HostApiV2 = HostApiBase & {
	readonly version: 2;
	/** Optional release-provided Code Mode TypeScript + AST static linter so hosts never import package internals. */
	readonly codeModeLinter?: CodeModeLinter;
	/**
	 * Applies the artifact's verified migration files (checksummed, one transaction each under the `fuselage:schema`
	 * advisory lock, ledger and receipt committed with the file) and activates the release. Refuses a bundle whose
	 * recorded needs name a facility left `off`, live schema drift from the verified lock (even when every applied
	 * checksum matches), and a database with no migration ledger: an existing schema is never adopted.
	 */
	activate(ports: HostPorts, options: Signal): Promise<ActiveWorkspaceV2>;
	branch(ports: BranchPorts, options: Signal): Promise<WorkspaceBranchV2>;
};
/** HOST_API v3 wire contract: v2's, from a release that requires every host tool's `caller` (`HostTool.caller`). */
export type HostApiV3 = Omit<HostApiV2, 'version'> & { readonly version: 3 };
/**
 * HOST_API v4 wire contract: v3's, from a release that tells each `WorkspaceNote` only to whom its `to` names and each
 * failure to `AgentPorts.fault`. A release before it tells every note to every staff member.
 */
export type HostApiV4 = Omit<HostApiV3, 'version'> & { readonly version: 4 };
/**
 * The versioned boundary a host drives one release through: Promise + AbortSignal calls with Schema JSON answers,
 * so hosts and releases on different module graphs interoperate.
 */
export type HostApi = HostApiV1 | HostApiV2 | HostApiV3 | HostApiV4;
