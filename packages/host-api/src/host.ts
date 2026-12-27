import type { Json } from '@norbital-ai/store';
// What a host hands a release and gets back: the ports of one serving generation (`HostPorts`), a branch it prepares
// or administers (`BranchPorts`), an environment's integration links (`LinkHost`), and the full `HostApi` a release answers.
// Promise + AbortSignal throughout; an answer the host interprets rejects with an encoded `HostApiFailure`.
import { Schema } from 'effect';
import type { FounderAnswer, MintedSession, ReleaseFacts } from './answers.ts';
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
import type { Release, Signal } from './ports.ts';
import type { SkillsPort } from './skills.ts';
import type { StudioPort } from './studio.ts';
import type { TypingPort } from './typing.ts';
import type { SupportedHostApiVersion } from './version.ts';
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
	/** Localize a rename in the viewer's language. The deadline is UTC epoch milliseconds. */
	readonly rename?: {
		readonly from: string;
		readonly to: string;
		readonly url: string;
		readonly expiresAt: number;
	};
	readonly text: string;
	readonly tone?: 'info' | 'warning';
	readonly link?: {
		readonly href: string;
		readonly action?: string;
	};
};
/** The shell's host parts; `studio`, `organization.write` and `skills` may reject with an encoded `HostFailure`. */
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
	/** The skills the workspace installed. A host that keeps none sets none, and Settings has no Skills tab. */
	readonly skills?: SkillsPort;
	/** The host's apex origin (sign-in hand-off, the workspace switcher). */
	readonly apex?: string;
	/** Optional host SSO entry URL for email sign-in so one platform login carries across workspaces. */
	readonly sso?: string;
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
	/**
	 * Where a person signs in to sites by hand and chooses those the agent may read as them (`BrowserPort.sign_ins`); "My
	 * connections" links there for who may use the browser. A host without one sets none.
	 */
	readonly browser_sign_ins?: string;
	/**
	 * The shell's Feedback dialog: `send` takes what a person wrote, `sent` answers what that person sent before and
	 * what became of each. Without a host override Fuselage stores feedback in the workspace Bulletin.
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
	/** Optional administrator authority for a host-started system task (every tenant DB write and setting change still pauses for human admin confirmation). */
	admin: Schema.optionalKey(Schema.Boolean),
	/** Optional host-managed USD spending caps for this task (overrides workspace defaults when supplied). */
	limits: Schema.optionalKey(
		Schema.Struct({
			monthly: Schema.NullOr(Schema.Number),
			task: Schema.NullOr(Schema.Number)
		})
	)
});
export type TaskStart = typeof TaskStart.Type;
/** How a task ended: `completed` with its last words, `question` when they ask its starter, `confirm` when paused awaiting human approval, `error` or `cancelled`. */
export type TaskEnd = {
	readonly run: string;
	readonly conversation: string;
	readonly state: 'completed' | 'question' | 'confirm' | 'error' | 'cancelled';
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
	/**
	 * Host skills merged into `skill` on in-app staff turns and system agents' tasks: the platform authoring skill, the
	 * person's own skills and the workspace's installed ones (`SkillsPort`).
	 */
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
	/**
	 * How many agent turns this generation is running, each time that count changes. A turn works on after the request
	 * that started it has answered, so a host that closes an idle generation keeps this one open while any runs.
	 */
	readonly turns?: (running: number) => void;
};
/**
 * One serving generation of an environment: the host's `facilities` and what it serves around them. A service the host
 * does not offer takes `off`.
 */
export type HostPorts = {
	readonly facilities: Facilities;
	/**
	 * This environment's line of data, which every message and sync it queues is stamped with. A database copied out of
	 * the environment (a fork, a restore) starts on another epoch, so what it carries over still queued is never sent.
	 */
	readonly epoch: string;
	/**
	 * `<tenant>/<environment>`, one environment's across its cutovers: the deadlines scope, the log key, and where an
	 * operator's change on the environment's branch is heard (`BranchPorts.scope`).
	 */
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
	/** The host's unified TypeScript 7 typing service for Code Mode script checks and pre-code SDK type inspection; `off` disables it. */
	readonly typing: TypingPort | Off;
	readonly convert: ConvertPort | Off;
	/** The host's headless browser printing a record's print route (`ctx.convert.record`); `off`, that call is unavailable. */
	readonly render: RenderPort | Off;
	readonly geocoder: GeocoderPort | Off;
	readonly web: WebReadPort | Off;
	readonly browser: BrowserPort | Off;
	/** The environment's live integration links. */
	readonly links: LinksPort | Off;
	readonly shell: ShellPorts;
	readonly agent: AgentPorts;
	/**
	 * The memory gate: each run of a wake waits for this promise before it starts, and a host short of memory resolves it
	 * later. A run that waits holds nothing yet; if the generation closes first, it goes back to the queue with no loss
	 * counted. Work that answers a person never waits here. Absent: every run starts at once.
	 */
	readonly units?: { next(): Promise<void> };
	/** Told each live delta a committed write captured, for a host whose other nodes serve the environment too. */
	readonly on_delta?: (captured: readonly Json[]) => void;
};
/**
 * A branch the host works on outside any serving generation: the lifecycle prepares one (provision, reset, probe,
 * restore), and an operator changes a live one's integration instances. No guest code runs.
 */
export type BranchPorts = {
	readonly release: Release;
	readonly database: HostTenantDb;
	/**
	 * Who hears an operator's change to its integration instances: the open pages of the generations serving this
	 * `HostPorts.scope`. A branch no environment serves (a candidate, a trial) names a scope of its own, so nobody does.
	 */
	readonly scope: string;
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
	/** The host's OAuth clients (Google, GitHub), signing in every definition that names none of its own. */
	readonly oauth?: Partial<Record<OAuthVendor, OAuthClient>>;
	/** Runs `work` on the scope's current generation, outside compute admission (a link's ingest). */
	enter<T>(work: (workspace: ActiveWorkspace) => Promise<T>): Promise<T>;
	/** As `enter`, admitted under the compute envelope (a guest body: a custom conversation's webhook, a test send). */
	admit<T>(work: (workspace: ActiveWorkspace) => Promise<T>): Promise<T>;
	/** Wraps the sealed credentials the links write through, so a host hears what is paired. */
	credentials?(sealed: HostCredentials): HostCredentials;
	/** The providers' network. */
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
/** A release activated for one workspace. */
export type ActiveWorkspace = {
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
	stopTask(conversation: string, options: Signal): Promise<void>;
	/** Ingests live deltas captured on another node and fans them out to this generation's local subscribers. */
	ingest_delta(captured: readonly Json[]): Promise<void>;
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
/** A file a seed pack carries: its path in the pack, digest, size and media type. */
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
/** A branch of a workspace database the host prepared. */
export type WorkspaceBranch = {
	readonly schema: {
		/**
		 * Engine tables, then the release's verified migration files (checksummed, one transaction each under the
		 * `fuselage:schema` advisory lock, ledger and receipt committed with the file; a destructive step runs only where
		 * its SQL accepts it). Refuses a schema that drifted from the verified lock, even when every applied checksum
		 * matches, and one with no migration ledger: an existing schema is never adopted. Answers what it did: each
		 * pending step's rows and the whole duration, measured on this branch.
		 */
		migrate(options: Signal): Promise<MigrationImpact>;
	};
	/** Earliest due instant in `sys_run` / `fus_timer` on this branch (for hosts persisting deadlines across cutover/seed/restore). */
	next_due(options: Signal): Promise<string | null>;
	readonly packs: {
		/**
		 * A seed pack by name, its assets into `files` when given, ready to load in steps: one the release carries
		 * (`base`), or rows the host holds only in memory and serves through the `ArtifactPort` as a pack of its own name
		 * (`../seed/<pack>/…`).
		 */
		load(
			pack: string,
			options: Signal & { readonly at: string; readonly files?: FilesPort }
		): Promise<PackLoad>;
		/**
		 * The branch's teams, members, integration instances and workspace rows as a pack holds them, a page at a time
		 * from `cursor` (`null`: the start) until `next` is `null`. A file is the asset `assets/<sha256>/<name>`; its bytes stay the host's.
		 */
		capture(cursor: PackCursor | null, options: Signal): Promise<PackCapture>;
		/** Rows per captured model: equal after a `load` of the whole capture. */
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
/** A workspace's integration links: their port, sealed credentials, hooks and the open count the host reads to idle them. */
export type WorkspaceLinks = {
	/** Relayed, not interpreted: hand it to `activate` as `links`; its failures are the release's own. */
	readonly port: LinksPort;
	/**
	 * This release takes up a line its host kept (`Link.resumed`): the host may close these links while the lines stay
	 * connected. Without it, closed links are lines hung up.
	 */
	readonly resumes?: true;
	/** Reopens every active, paired instance this host's providers serve. */
	resume(options: Signal): Promise<void>;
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
/**
 * HOST_API v6, the contract a release built on this package answers: the boundary a host drives it through, Promise +
 * AbortSignal calls with Schema JSON answers, so hosts and releases on different module graphs interoperate.
 * v6 takes no `HostPorts.mcp`: an MCP server is a connection, reached through `HostPorts.links` like any other.
 */
export type HostApiV6 = {
	readonly version: 6;
	/** The artifact contract this release implements. */
	readonly contract: string;
	readonly cookies: { readonly session: string; readonly preview: string };
	/** The session cookie's site attributes. */
	cookie_site(secure: boolean): string;
	/** Refuses an artifact this release did not build or whose files do not match their digests. */
	verify(release: Release, options: Signal): Promise<void>;
	/** What the release says about itself, decoded by its own Fuselage (`ReleaseFacts`). */
	describe(release: Release, options: Signal): Promise<ReleaseFacts>;
	/** The client page's content security policy for `path`: `frame-ancestors` and `img-src`. */
	frame_policy(release: Release, path: string, options: Signal): Promise<string>;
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
	/**
	 * Serves the release over a migrated database. Refuses a bundle whose recorded needs name a facility left `off`, and
	 * one whose schema is not the database's, on the generation's first statement.
	 */
	activate(ports: HostPorts, options: Signal): Promise<ActiveWorkspace>;
	branch(ports: BranchPorts, options: Signal): Promise<WorkspaceBranch>;
	links(host: LinkHost, options: Signal): Promise<WorkspaceLinks>;
};

// ── the earlier versions a host still serves, as each differs from the one after it ──
/** The MCP port a release before v6 takes. No workspace declared a server, so a host hands every such release `off`. */
type McpOff = { readonly mcp: Off };
/**
 * HOST_API v5: `HostPorts.typing` unifies Code Mode linting, pre-code SDK type inspection, workspace LSP and diagnosis
 * on the host's single TypeScript 7 service, and the release still takes an MCP port for servers its source declares.
 */
export type HostApiV5 = Omit<HostApiV6, 'version' | 'activate'> & {
	readonly version: 5;
	activate(ports: HostPorts & McpOff, options: Signal): Promise<ActiveWorkspace>;
};
/** HOST_API v4: checks scripts internally and takes no `HostPorts.typing`. */
export type HostApiV4 = Omit<HostApiV5, 'version' | 'activate'> & {
	readonly version: 4;
	activate(ports: Omit<HostPorts, 'typing'> & McpOff, options: Signal): Promise<ActiveWorkspace>;
};
/** A release's own script linter, opaque to its host. */
export type CodeModeLinter = (code: string, options: object) => unknown;
/**
 * HOST_API v3. The release checks its agent's scripts only with the linter it lends its host, handed back as an agent
 * port; it tells every `WorkspaceNote` to every staff member and no failure to `AgentPorts.fault`; and an operator's
 * change on a branch is heard by the generations on the epoch in the branch's database.
 */
export type HostApiV3 = Omit<HostApiV4, 'version' | 'activate' | 'branch'> & {
	readonly version: 3;
	readonly guest_execution: 'source';
	readonly codeModeLinter?: CodeModeLinter;
	activate(
		ports: Omit<HostPorts, 'agent' | 'typing'> &
			McpOff & {
				readonly agent: AgentPorts & { readonly codeModeLinter?: CodeModeLinter };
			},
		options: Signal
	): Promise<ActiveWorkspace>;
	branch(ports: Omit<BranchPorts, 'scope'>, options: Signal): Promise<WorkspaceBranch>;
};
/** HOST_API v2: v3's, from an earlier release. */
export type HostApiV2 = Omit<HostApiV3, 'version'> & { readonly version: 2 };
/** A release as a host drives it: the current contract, whichever version it speaks (an earlier one past its adapter). */
export type HostApi = Omit<HostApiV6, 'version'> & { readonly version: SupportedHostApiVersion };
