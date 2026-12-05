// Workspace Studio's port: the host that owns source, builds and releases answers it, and a release's shell serves it.
// A host that passes no port serves no Studio. The agent's authoring tools over it are the host's.
import { Cause, Effect, Queue, Schema, SchemaTransformation, Stream } from 'effect';
import type { Authority } from './authority.ts';
import { Diagnostic, type CheckDiagnostic } from './diagnostic.ts';
import { MigrationImpact } from './migration-impact.ts';
import type { Json } from '@norbital-ai/store';

const testCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** A fixed test job's parsed results, tied to the exact source it executed. */
export const StudioTestRun = Schema.Struct({
	id: Schema.String,
	commit: Schema.String,
	state: Schema.Literals(['running', 'passed', 'failed', 'empty']),
	started_at: Schema.String,
	finished_at: Schema.optionalKey(Schema.String),
	summary: Schema.optionalKey(
		Schema.Struct({
			files: testCount,
			total: testCount,
			passed: testCount,
			failed: testCount,
			skipped: testCount,
			duration_ms: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
		})
	),
	files: Schema.Array(
		Schema.Struct({
			path: Schema.String,
			state: Schema.Literals(['passed', 'failed', 'skipped']),
			error: Schema.optionalKey(Schema.String),
			tests: Schema.Array(
				Schema.Struct({
					name: Schema.String,
					state: Schema.Literals(['passed', 'failed', 'skipped']),
					duration_ms: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
					error: Schema.optionalKey(Schema.String)
				})
			)
		})
	),
	error: Schema.optionalKey(Schema.String),
	truncated: Schema.optionalKey(Schema.Literal(true))
});
export type StudioTestRun = typeof StudioTestRun.Type;

/**
 * The parts of a build's manifest Studio reads: each declaration by name (its source path follows from it), an app's
 * shell and pages, and the workspace's secrets.
 */
export const StudioManifest = Schema.Struct({
	workspace: Schema.Struct({ secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
	models: Schema.Record(Schema.String, Schema.Unknown),
	apps: Schema.Record(
		Schema.String,
		Schema.Struct({
			shell: Schema.optionalKey(Schema.String),
			pages: Schema.Record(Schema.String, Schema.Unknown)
		})
	),
	policies: Schema.Record(Schema.String, Schema.Unknown),
	automations: Schema.Record(Schema.String, Schema.Unknown)
});
export type StudioManifest = typeof StudioManifest.Type;
/** A changed file and what its diff needs: `added` may carry head `text`, `deleted` may carry base `baseline`, and `modified` may carry both, each cut at the host's one-file text bound. */
export const StudioFileChange = Schema.Union([
	Schema.Struct({
		path: Schema.String,
		change: Schema.Literal('added'),
		text: Schema.optionalKey(Schema.String)
	}),
	Schema.Struct({
		path: Schema.String,
		change: Schema.Literal('deleted'),
		baseline: Schema.optionalKey(Schema.String)
	}),
	Schema.Struct({
		path: Schema.String,
		change: Schema.Literal('modified'),
		text: Schema.optionalKey(Schema.String),
		baseline: Schema.optionalKey(Schema.String)
	})
]);
export type StudioFileChange = typeof StudioFileChange.Type;
/**
 * One file of a commit (`StudioPort.file`): its text, or `binary` (not UTF-8 text) with its size. A text past the host's
 * one-file bound is cut there, and `truncated` says so: `limit` the bound, `bytes` the whole file (the editor is then
 * read-only, so a save never writes the cut text back).
 */
export const StudioFile = Schema.Union([
	Schema.Struct({
		text: Schema.String,
		truncated: Schema.optionalKey(Schema.Struct({ limit: Schema.Number, bytes: Schema.Number }))
	}),
	Schema.Struct({ binary: Schema.Literal(true), bytes: Schema.Number })
]);
export type StudioFile = typeof StudioFile.Type;
/** One build log line: when, its level and its text. */
export type StudioLogLine = { at: string; level: 'info' | 'warn' | 'error'; message: string };
/** One diagnostic of the last build (`fuselage build --json`'s `errors`); `severity` defaults to `error`. */
export type StudioDiagnostic = CheckDiagnostic & { severity?: 'error' | 'warn' };
/** How a Version was created: an ordinary deploy/merge, a rollback to an earlier `commit`, or the undo snapshot taken before a rollback. */
export const StudioReleaseOrigin = Schema.Union([
	Schema.Struct({ kind: Schema.Literal('release') }),
	Schema.Struct({ kind: Schema.Literal('rollback'), commit: Schema.String }),
	Schema.Struct({ kind: Schema.Literal('undo') })
]);
export type StudioReleaseOrigin = typeof StudioReleaseOrigin.Type;
/**
 * Whether live can roll back to this Version:
 * - `restorable`: rolling back keeps data up to `checkpoint` with no schema loss.
 * - `discards`: its schema differs from live's, so rolling back keeps `checkpoint` and discards writes after `since`.
 * - `replaced`: its data point belonged to a database a reset has since replaced, so it can no longer be restored.
 * - `unavailable`: no restorable data checkpoint exists for this Version.
 */
export const StudioReleaseRestore = Schema.Union([
	Schema.Struct({ state: Schema.Literal('restorable'), checkpoint: Schema.String }),
	Schema.Struct({ state: Schema.Literal('discards'), checkpoint: Schema.String, since: Schema.String }),
	Schema.Struct({ state: Schema.Literal('replaced') }),
	Schema.Struct({ state: Schema.Literal('unavailable') })
]);
export type StudioReleaseRestore = typeof StudioReleaseRestore.Type;
/**
 * A Version: every merge or rollback live ran, newest first, restorable. `rollback` deploys one again as a new
 * Version, source and data together.
 */
export const StudioRelease = Schema.Struct({
	commit: Schema.String,
	at: Schema.String,
	message: Schema.String,
	current: Schema.Boolean,
	origin: StudioReleaseOrigin,
	restore: StudioReleaseRestore
});
export type StudioRelease = typeof StudioRelease.Type;
/** A build of a commit, newest first: `deployed` once a Version ran it, `live` while live serves it. */
export type StudioBuild = {
	commit: string;
	at: string;
	status: 'built' | 'failed';
	message: string;
	deployed: boolean;
	live: boolean;
	lines: number;
	diagnostics: number;
};
/** A tenant environment the host routes (`live`, a change's preview, …): `release` is the artifact it serves, `''` when unrouted. */
export type StudioEnvironment = { name: string; release: string; url: string | null };
const previewBase = {
	commit: Schema.String,
	artifact: Schema.String,
	stale: Schema.Boolean,
	destructive: Schema.optionalKey(Schema.Array(Schema.String)),
	impact: Schema.optionalKey(MigrationImpact)
};
/**
 * A change's preview: its own copy-on-write fork of live's data, taken when the change was opened, serving the
 * build of `commit` (`stale` once the head moved past it, while the newer head builds). `active` carries its live `url`;
 * `shelved` has no active fork (idle for two hours; opening the change again re-forks live and reuses the build).
 * `destructive`: the schema steps merging that build applies (a merge must accept them); `impact`: what applying its
 * migrations did on the fork (each step's rows, the duration: the merge's expected downtime).
 */
export const StudioPreview = Schema.Union([
	Schema.Struct({ status: Schema.Literal('active'), url: Schema.String, ...previewBase }),
	Schema.Struct({ status: Schema.Literal('shelved'), ...previewBase })
]);
export type StudioPreview = typeof StudioPreview.Type;
/**
 * A change's background merge status:
 * - `scheduled`: waits until `run_at`.
 * - `queued`: waits its turn (ordered by `at`).
 * - `running`: actively merging `head`.
 * - `failed`: the merge attempt failed with `error`.
 * - `bounced`: a queued/running merge bounced back to Editing on rebase conflict or replayed-tree check failure.
 */
export const StudioMergeStatus = Schema.Union([
	Schema.Struct({
		state: Schema.Literal('scheduled'),
		at: Schema.String,
		head: Schema.String,
		run_at: Schema.String
	}),
	Schema.Struct({ state: Schema.Literal('queued'), at: Schema.String, head: Schema.String }),
	Schema.Struct({ state: Schema.Literal('running'), at: Schema.String, head: Schema.String }),
	Schema.Struct({
		state: Schema.Literal('failed'),
		at: Schema.String,
		head: Schema.String,
		error: Schema.String
	}),
	Schema.Struct({
		state: Schema.Literal('bounced'),
		kind: Schema.Literals(['conflict', 'check_failed']),
		message: Schema.String
	})
]);
export type StudioMergeStatus = typeof StudioMergeStatus.Type;
// fuselage-check:allow flat-optional-bag -- public StudioChangeSet wire ABI with independently optional draft, merge, and diagnostic metadata across open and merged states
/**
 * A Change: a named set of edits on `branch`, from live, with its own preview. `base` is where it left live (the
 * diff's other side) and `behind` how many live commits it lacks (a merge takes them in). `merge` is a merge running in
 * the background, scheduled, failed, or bounced back to Editing; a clean merge moves live and records a Version.
 */
export type StudioChangeSet = {
	id: string;
	title: string;
	state: 'open' | 'merged';
	opened_by: string;
	/** Current active draft owner (admin or agent id); transferred atomically on Bulletin Takeover. */
	active_owner?: string;
	contributors: readonly string[];
	branch: string;
	base: string;
	head: string;
	/** What it holds beyond live: each commit's message, oldest first. */
	commits: readonly string[];
	/** The same commits with their ids; a merged one keeps them. */
	history?: readonly { commit: string; message: string }[];
	/** What a merge changed, against `base`. */
	files?: readonly { path: string; change: 'added' | 'modified' | 'deleted' }[];
	behind: number;
	preview: StudioPreview | null;
	merge?: StudioMergeStatus;
	log: readonly StudioLogLine[];
	created_at: string;
	updated_at: string;
	/** Its head's last build's diagnosis. */
	diagnostics?: readonly StudioDiagnostic[];
};
/** Who is driving a change's preview: Norbius (with its conversation) or the person. */
export type PreviewControl = {
	holder: 'norbius' | 'person';
	conversation?: string;
	at?: string;
};
/**
 * The last run of this exact source's migrations on the author's own database: what each step did, or what refused,
 * and each check as it read before and after. Live is never one of these: only a merge migrates live.
 */
export type StudioMigration = {
	state: 'passed' | 'failed';
	error?: string;
	impact?: MigrationImpact;
	checks?: readonly { sql: string; before: Json; after: Json }[];
};
/** A workspace's Studio state as the host reports it: commit, working tree, checks, tests, manifest, log, preview and releases. */
export type StudioState = {
	commit: string;
	/** The commit holding the viewer's uncommitted edits; `files`, `changes` and `conflicts` read it. Absent: none. */
	working?: string;
	/** The last diagnosis of this exact source; none run, absent. */
	diagnosis?: 'passed' | 'failed';
	/** The working tree's git tree: what a check and a test run are kept by. Absent on a monitoring read. */
	tree?: string;
	/** The latest test job for this exact tree; absent when it has not been tested. */
	tests?: StudioTestRun;
	migration?: StudioMigration;
	/** The head commit's description (its message's first line). */
	message?: string;
	/** The live workspace's IANA timezone. */
	zone?: string;
	/** Every path of the tree with its size; never its content, so a read stays the same size as a file grows. */
	files: { readonly [path: string]: { bytes: number } };
	changes: readonly StudioFileChange[];
	manifest: StudioManifest | null;
	log: readonly StudioLogLine[];
	/** The viewer's change's preview URL (`null`: no change open, or its preview is shelved). */
	preview: string | null;
	releases: readonly StudioRelease[];
	environments?: readonly StudioEnvironment[];
	change?: string;
	branch?: string;
	preview_of?: StudioPreview;
	/** The open change's preview control; absent: nobody claimed it. */
	preview_control?: PreviewControl;
	base?: string;
	behind?: number;
	conflicts?: ReadonlyArray<{ path: string; kind: 'content' | 'binary' | 'edit/delete' | 'migration' }>;
	/** Why a migration among `conflicts` stopped, in plain words. */
	conflict_notes?: readonly string[];
	change_sets?: readonly StudioChangeSet[];
	/** The viewer's change's last build's diagnosis (empty: it built clean; absent: not built, or the host reports none). */
	diagnostics?: readonly StudioDiagnostic[];
	/** The retained builds, newest first; each build's summary, status and counts. */
	builds?: readonly StudioBuild[];
	/** The viewer's own held requests: what the agent asked to change on live, awaiting their `approval.decide`. */
	approvals?: readonly StudioApproval[];
	/** The workspace's pinned `@norbital-ai/fuselage` version beside the host's latest known release. */
	runtime?: { readonly current: string | null; readonly latest: string };
};
const nonempty = Schema.NonEmptyString;
/** Room for a whole change set in a sentence or two. */
export const MERGE_SUMMARY = 500;
const truncated = (max: number) =>
	nonempty.pipe(
		Schema.decodeTo(
			Schema.String,
			SchemaTransformation.transform({
				decode: (s: string) => s.slice(0, max),
				encode: (s: string) => s
			})
		)
	);
const safePath = Schema.NonEmptyString.check(
	Schema.makeFilter((p: string) => !p.startsWith('/') && !p.split(/[/\\]/).includes('..'))
);
/**
 * `change.open` works on an existing change (`id`): a person has one active change at a time, and their first edit starts
 * it, a branch from live and a copy-on-write fork of live's data as its preview. `draft` writes one path of
 * the viewer's working tree (the whole `content`, an `old_string` replacement, a move `to` another path or a `remove`)
 * and moves no head; with none open, it opens a change. `commit` makes the working tree the change's next
 * commit, in any state. `save` commits edits to the viewer's change over
 * `expected` (a stale head is refused; with none open, the save opens one named by its message), `null` deletes a
 * file. `preview` is the build: it builds the head and serves it, and a merge requires the preview of the head it
 * promotes and an empty working tree; a migration the build generates, and a `squash` of the change's history into a
 * verified baseline, land in the working tree. `change.merge` merges a change into live in the background: git's 3-way merge (conflicts land in the change as
 * marked files, live untouched), a build of the merged tree with its checks, then the cutover; `accept` names the
 * destructive schema steps it may apply (any other refuses it); `at` schedules it for that instant instead, and
 * `change.unschedule` drops the schedule. Its cutover is the tenant's only downtime: requests answer maintenance and
 * in-flight work is cancelled until the new release serves. `change.rebase` replays the viewer's commits on top of live,
 * and a merge needs that: merged migrations stay as they are and the viewer's are set on top, and what stops lands as
 * marked files with `conflict_notes`. `change.revert` drops a commit and those after it, source only: data rolls back on live alone.
 * `rollback` brings a Version back, source and data together, recording the state it leaves as an Undo Version first;
 * a schema change refuses it unless `discard_data_since` names the instant whose later writes it discards. It is neither
 * the operator's database restore nor a record's restore. `approval.decide` approves (it runs as the viewer) or rejects
 * one of the viewer's held requests (`StudioState.approvals`). Every op is decoded at the shell boundary.
 */
export const StudioOp = Schema.Union([
	Schema.Struct({
		op: Schema.Literal('save'),
		expected: Schema.String,
		/** What the save does, in the author's words: its commit message (absent: the host's `suggest_message`). */
		message: Schema.optionalKey(truncated(200)),
		files: Schema.Record(Schema.String, Schema.NullOr(Schema.String)).check(
			Schema.makeFilter((files) => Object.keys(files).every(Schema.is(safePath)))
		)
	}),
	Schema.Struct({ op: Schema.Literal('draft'), path: safePath, content: Schema.String }),
	Schema.Struct({
		op: Schema.Literal('draft'),
		path: safePath,
		old_string: nonempty,
		new_string: Schema.String,
		replace_all: Schema.optionalKey(Schema.Boolean)
	}),
	Schema.Struct({
		op: Schema.Literal('draft'),
		path: safePath,
		edits: Schema.Array(
			Schema.Struct({
				old_string: nonempty,
				new_string: Schema.String,
				replace_all: Schema.optionalKey(Schema.Boolean)
			})
		).check(Schema.isMinLength(1))
	}),
	/** One patch over the working tree, in OpenCode's patch language: its paths are checked as it applies. */
	Schema.Struct({ op: Schema.Literal('draft'), patch_text: nonempty }),
	Schema.Struct({ op: Schema.Literal('draft'), path: safePath, to: safePath }),
	Schema.Struct({ op: Schema.Literal('draft'), path: safePath, remove: Schema.Literal(true) }),
	Schema.Struct({ op: Schema.Literal('commit'), message: truncated(200) }),
	/** A diagnosis of the working tree, kept by its exact source: a merge reads it and never runs it. */
	Schema.Struct({ op: Schema.Literal('diagnose') }),
	/** The tests of the working tree, kept the same way. */
	Schema.Struct({ op: Schema.Literal('test') }),
	/** The next migration for the working tree's schema, written into that working tree. */
	Schema.Struct({ op: Schema.Literal('generate') }),
	Schema.Struct({
		op: Schema.Literal('migrate'),
		checks: Schema.optionalKey(Schema.Array(nonempty))
	}),
	Schema.Struct({
		op: Schema.Literal('preview'),
		/** The explicit change; absent uses the viewer's selected change. */
		id: Schema.optionalKey(nonempty),
		/** Also squash the migration history's schema prefix into a baseline named this (`fuselage build --squash`). */
		squash: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,40}$/))),
		/** Also run its migrations on a fresh copy of live, whose rows `impact` then reports: the fork can be older. */
		fresh: Schema.optionalKey(Schema.Literal(true)),
		/** Rebuild even when the preview already serves this head (a host package changed under it). */
		force: Schema.optionalKey(Schema.Boolean)
	}),
	Schema.Struct({ op: Schema.Literal('preview.claim'), id: nonempty }),
	Schema.Struct({ op: Schema.Literal('preview.release'), id: nonempty }),
	Schema.Struct({
		op: Schema.Literal('package.install'),
		name: nonempty,
		version: nonempty
	}),
	Schema.Struct({ op: Schema.Literal('change.open'), id: nonempty }),
	Schema.Struct({ op: Schema.Literal('change.rename'), id: nonempty, title: truncated(200) }),
	Schema.Struct({
		op: Schema.Literal('change.merge'),
		id: nonempty,
		accept: Schema.optionalKey(Schema.Array(nonempty)),
		/** An instant to merge at instead of now: the tenant is down only for the cutover, at that time. */
		at: Schema.optionalKey(nonempty),
		/** What the whole change set does, across its commits: required of a merge, and the Version's name. */
		summary: Schema.optionalKey(truncated(MERGE_SUMMARY))
	}),
	Schema.Struct({ op: Schema.Literal('change.unschedule'), id: nonempty }),
	Schema.Struct({ op: Schema.Literal('change.discard'), id: nonempty }),
	Schema.Struct({ op: Schema.Literal('change.rebase') }),
	Schema.Struct({
		op: Schema.Literal('change.revert'),
		commit: nonempty,
		discard: Schema.optionalKey(Schema.Boolean)
	}),
	Schema.Struct({ op: Schema.Literal('change.revert'), discard: Schema.Literal(true) }),
	Schema.Struct({
		op: Schema.Literal('rollback'),
		commit: nonempty,
		discard_data_since: Schema.optionalKey(nonempty),
		/** Why, for the person approving it. */
		summary: Schema.optionalKey(truncated(200))
	}),
	Schema.Struct({
		op: Schema.Literal('approval.decide'),
		id: nonempty,
		kind: Schema.Literals(['approved', 'rejected'])
	})
]);
export type StudioOp = typeof StudioOp.Type;
/**
 * A live-changing op (a merge, a rollback) the agent asked for, held for its requestor: it runs as them once they
 * approve it. `head`: the change's head it was asked on (a moved one refuses the approval); `destructive`: the schema
 * steps approving a merge accepts.
 */
export type StudioApproval = {
	id: string;
	op: StudioOp;
	requestor: string;
	conversation: string;
	at: string;
	head?: string;
	destructive?: readonly string[];
};
/** An authoring phase: diagnose (the build's checks) → copy (the preview's data) → preview → merge. */
export const STUDIO_PHASES = ['diagnose', 'copy', 'preview', 'merge'] as const;
/** One of `STUDIO_PHASES`. */
export type StudioPhase = (typeof STUDIO_PHASES)[number];
/** Where an authoring phase stands. */
export type PhaseState = 'running' | 'done' | 'failed';
/** A pushed authoring frame: a build log line, a head moved (someone else saved), a change changed, a phase or task moved. */
export type StudioFrame =
	| { kind: 'tests'; commit: string }
	| { kind: 'log'; line: StudioLogLine }
	| { kind: 'source'; commit: string }
	| { kind: 'change'; id: string }
	| { kind: 'phase'; phase: StudioPhase; state: PhaseState }
	| { kind: 'host'; topic: string; id?: string };
const LogLine: Schema.Decoder<StudioLogLine> = Schema.Struct({
	at: Schema.String,
	level: Schema.Literals(['info', 'warn', 'error']),
	message: Schema.String
});
export const StudioFrame: Schema.Decoder<StudioFrame> = Schema.Union([
	Schema.Struct({ kind: Schema.Literal('log'), line: LogLine }),
	Schema.Struct({ kind: Schema.Literal('source'), commit: Schema.String }),
	Schema.Struct({ kind: Schema.Literal('change'), id: Schema.String }),
	Schema.Struct({ kind: Schema.Literal('tests'), commit: Schema.String }),
	Schema.Struct({
		kind: Schema.Literal('phase'),
		phase: Schema.Literals(STUDIO_PHASES),
		state: Schema.Literals(['running', 'done', 'failed'])
	}),
	Schema.Struct({
		kind: Schema.Literal('host'),
		topic: Schema.String,
		id: Schema.optionalKey(Schema.String)
	})
]);
/** Studio's event stream ended: an undecodable event or a dropped connection. */
export class StudioStreamFailed extends Schema.TaggedError<StudioStreamFailed>()('StudioStreamFailed', {
	message: Schema.String
}) {}
/**
 * Studio's server-sent frames at `url` (the shell's `/__fuselage/shell/studio/events` under the workspace or a host's
 * endpoint) as a stream; the event source closes with the stream. On each open, including automatic reconnects,
 * `onOpen` can refresh a snapshot to cover frames missed while disconnected. An invalid frame fails the stream.
 */
export const studio_events = (url: string, onOpen?: () => void) =>
	Stream.callback<StudioFrame, StudioStreamFailed>((queue) =>
		Effect.acquireRelease(
			Effect.try({
				try: () => new EventSource(url, { withCredentials: true }),
				catch: () => new StudioStreamFailed({ message: 'Studio events could not be opened.' })
			}),
			(source) => Effect.sync(() => source.close())
		).pipe(
			Effect.tap((source) =>
				Effect.sync(() => {
					if (onOpen !== undefined) source.onopen = onOpen;
					source.onmessage = (event: MessageEvent<unknown>) => {
						const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(StudioFrame))(event.data);
						if (decoded._tag === 'Success') Queue.offerUnsafe(queue, decoded.success);
						else
							Queue.failCauseUnsafe(
								queue,
								Cause.fail(new StudioStreamFailed({ message: 'Studio returned an invalid event.' }))
							);
					};
				})
			)
		)
	);
/** A host-declared surface mounted into the workspace shell's System navigation (served by the host's Studio bundle). */
export const HostSurface = Schema.Struct({
	key: Schema.NonEmptyString,
	label: Schema.NonEmptyString,
	icon: Schema.NonEmptyString,
	/** Top-level URL segment under the workspace (e.g. `improvements`, `studio`). */
	segment: Schema.NonEmptyString
});
export type HostSurface = typeof HostSurface.Type;
/** An authenticated host-extension request forwarded by the shell at `/__fuselage/shell/studio/ext/*`. */
export type StudioExtRequest = {
	readonly method: string;
	readonly path: string;
	readonly query: string;
	readonly body?: unknown;
};
/** JSON response returned by `StudioPort.handle`. */
export type StudioExtResponse = {
	readonly status: number;
	readonly body: unknown;
};
/** Called for a staff member (`inspect` requires an administrator); the host decides what each may do, a refusal rejects with an encoded `HostFailure`. */
export type StudioPort = {
	state(auth: Authority): Promise<StudioState>;
	run(auth: Authority, op: StudioOp): Promise<StudioState>;
	/** One file at a commit (`StudioState.commit`, or a change's base); `null`: no such file there. */
	file(auth: Authority, commit: string, path: string): Promise<StudioFile | null>;
	/** This workspace's frames as they happen, never another's; answers the unsubscribe. Absent → no live stream. */
	watch?(auth: Authority, send: (frame: StudioFrame) => void): () => void;
	/** Curated operational diagnostics shared between Command Center and the host's operator console. */
	inspect(auth: Authority, input: StudioInspectInput): Promise<StudioInspection>;
	/** Where this host serves Studio's browser bundle, under the workspace; `null`: it has none to serve. */
	bundle?(): Promise<string | null>;
	/** Host-declared sidebar surfaces served by `bundle`; absent defaults to Workspace Studio at `/studio`. */
	surfaces?(auth: Authority): Promise<readonly HostSurface[]>;
	/** Host-private HTTP handler for `/__fuselage/shell/studio/ext/*` (authenticated as `auth`). */
	handle?(auth: Authority, request: StudioExtRequest): Promise<StudioExtResponse>;
};

const boundedText = Schema.String.check(Schema.isMaxLength(200));
/** The administrator's monitoring scope. No source paths, code or mutation is accepted here. */
export const StudioInspectInput = Schema.Struct({
	range: Schema.Literals(['24h', '7d', '30d']),
	/** The pane the reader is looking at: when supplied, the host may scope reads to that pane; omitted reads the full snapshot. */
	view: Schema.optionalKey(
		Schema.Literals(['bundle', 'telemetry', 'logs', 'users', 'activity'])
	),
	build: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
	run: Schema.optionalKey(Schema.NullOr(boundedText)),
	level: Schema.optionalKey(Schema.NullOr(Schema.Literals(['info', 'warn', 'error']))),
	text: Schema.optionalKey(Schema.NullOr(boundedText))
});
export type StudioInspectInput = typeof StudioInspectInput.Type;

const number = Schema.Number.check(Schema.isFinite());
const count = number.check(Schema.isGreaterThanOrEqualTo(0));
const line = Schema.Struct({
	at: Schema.String,
	level: Schema.Literals(['info', 'warn', 'error']),
	message: Schema.String
});
const diagnostic = Schema.Struct({
	...Diagnostic.fields,
	severity: Schema.optionalKey(Schema.Literals(['error', 'warn']))
});
const build = Schema.Struct({
	commit: Schema.String,
	at: Schema.String,
	status: Schema.Literals(['built', 'failed']),
	message: Schema.String,
	deployed: Schema.Boolean,
	live: Schema.Boolean,
	lines: count,
	diagnostics: count
});
const change = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	state: Schema.Literals(['open', 'merged']),
	head: Schema.String,
	created_at: Schema.String,
	updated_at: Schema.String,
	behind: Schema.optionalKey(count),
	merge: Schema.optionalKey(StudioMergeStatus),
	preview: Schema.NullOr(StudioPreview)
});
const chart = Schema.Struct({
	title: Schema.String,
	description: Schema.optionalKey(Schema.String),
	group: Schema.optionalKey(Schema.String),
	aggregation: Schema.optionalKey(Schema.Literals(['peak', 'sum', 'latest'])),
	unit: Schema.String,
	lines: Schema.Array(
		Schema.Struct({
			label: Schema.String,
			bound: Schema.Boolean,
			points: Schema.Array(Schema.Struct({ at: number, value: Schema.NullOr(number) }))
		})
	),
	utilization: Schema.NullOr(number)
});
const asset = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	bytes: Schema.NullOr(count)
});
const log = Schema.Struct({
	id: Schema.String,
	at: Schema.String,
	severity: Schema.Literals(['info', 'warn', 'error']),
	event: Schema.String,
	invocation: Schema.String,
	run: Schema.NullOr(Schema.String),
	conversation: Schema.NullOr(Schema.String),
	turn: Schema.NullOr(Schema.String),
	attributes: Schema.Json
});
const message = Schema.NullOr(Schema.String);
/** Curated host diagnostics shared by Workspace Studio and the host's operator console; never source, manifests or credentials. */
export const StudioInspection = Schema.Struct({
	/** Proven administrator capability is independent of whether member activity could be measured. */
	can_inspect: Schema.Boolean,
	as_of: Schema.String,
	usage: Schema.Array(chart),
	members: Schema.NullOr(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				email: Schema.NullOr(Schema.String),
				active: Schema.Boolean,
				last_seen: Schema.NullOr(Schema.String)
			})
		)
	),
	studio: Schema.NullOr(
		Schema.Struct({
			commit: Schema.String,
			message: Schema.String,
			builds: Schema.Array(build),
			releases: Schema.Array(StudioRelease),
			environments: Schema.Array(
				Schema.Struct({
					name: Schema.String,
					release: Schema.String,
					url: Schema.NullOr(Schema.String)
				})
			),
			changes: Schema.Array(change),
			log: Schema.Array(line),
			diagnostics: Schema.Array(diagnostic),
			build: Schema.NullOr(
				Schema.Struct({ build, log: Schema.Array(line), diagnostics: Schema.Array(diagnostic) })
			)
		})
	),
	logs: Schema.NullOr(Schema.Array(log)),
	bundles: Schema.NullOr(
		Schema.Struct({
			commit: Schema.NullOr(Schema.String),
			live: Schema.Boolean,
			name: Schema.String,
			digest: Schema.String,
			content_address: message,
			contract: Schema.String,
			schema: Schema.String,
			asset_count: Schema.NullOr(count),
			assets: Schema.Array(asset),
			truncated: Schema.Boolean,
			total_bytes: Schema.NullOr(count)
		})
	),
	cache: Schema.NullOr(
		Schema.Struct({
			budget_bytes: count,
			host_bytes: count,
			host_entries: count,
			release_bytes: count,
			release_entries: count,
			assets: Schema.Array(
				Schema.Struct({
					path: Schema.String,
					sha256: Schema.String,
					cached_bytes: count,
					variants: Schema.Array(
						Schema.Struct({ encoding: Schema.Literals(['identity', 'br', 'gzip']), bytes: count })
					)
				})
			)
		})
	),
	errors: Schema.NullOr(
		Schema.Struct({
			access: message,
			studio: message,
			logs: message,
			bundles: message,
			cache: message,
			build: message
		})
	),
	health: Schema.optionalKey(
		Schema.Struct({
			artifact_bytes: Schema.NullOr(count),
			file_count: Schema.NullOr(count),
			packages: Schema.Array(
				Schema.Struct({
					name: Schema.String,
					version: Schema.String,
					source: Schema.Literals(['artifact', 'runtime'])
				})
			),
			errors: Schema.Array(Schema.String),
			cleanup: Schema.Array(
				Schema.Struct({
					change_id: Schema.String,
					title: Schema.String,
					state: Schema.Literals(['open', 'merged']),
					environment: Schema.String,
					status: Schema.Literals(['active', 'shelved', 'cleared', 'leftover', 'unknown']),
					reason: Schema.String
				})
			)
		})
	),
	filters: Schema.Struct({
		level: Schema.NullOr(Schema.Literals(['info', 'warn', 'error'])),
		text: Schema.String,
		run: Schema.String,
		build: Schema.NullOr(Schema.String)
	}),
	/**
	 * How the workspace was used over the range: the distinct `people` who opened a page, each page route's use
	 * (`dwell_ms`: how long it stayed open on average, `null` unmeasured) and the agent turns of each access point
	 * (`audience`: `staff`, `member`, `channel` or `system`; `cost` in USD). `null`: the host does not serve this view,
	 * or it was not the one asked for.
	 */
	activity: Schema.NullOr(
		Schema.Struct({
			people: count,
			pages: Schema.Array(
				Schema.Struct({
					route: Schema.String,
					views: count,
					people: count,
					dwell_ms: Schema.NullOr(count)
				})
			),
			turns: Schema.Array(
				Schema.Struct({
					audience: Schema.String,
					turns: count,
					failed: count,
					steps: count,
					tool_errors: count,
					cost: count
				})
			)
		})
	)
});
export type StudioInspection = typeof StudioInspection.Type;

const optional = Schema.optionalKey(Schema.String),
	strings = Schema.Array(Schema.String),
	nullableText = Schema.NullOr(Schema.String);
const entries = Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String, href: optional }));
/**
 * Projected manifest state for the browser: `unbuilt` before a build, `stale` when a declaration's source file is no
 * longer in the workbench (failing the projection closed so the pane never links into missing files), or `ready` with
 * each section's entries.
 */
export const StudioManifestView = Schema.Union([
	Schema.Struct({ status: Schema.Literal('unbuilt') }),
	Schema.Struct({ status: Schema.Literal('stale') }),
	Schema.Struct({
		status: Schema.Literal('ready'),
		sections: Schema.Struct({
			models: entries,
			apps: entries,
			kiosks: entries,
			policies: entries,
			automations: entries,
			secrets: entries
		})
	})
]);
export type StudioManifestView = typeof StudioManifestView.Type;
/**
 * What the browser gets: the state with the manifest projected to `StudioManifestView`.
 */
export type StudioView = Omit<StudioState, 'manifest'> & {
	readonly manifest: StudioManifestView;
};
/** Projects a `StudioState` into the browser's `StudioView`, listing each section's declarations by source path. */
export function studio_view({ manifest: m, ...rest }: StudioState): StudioView {
	if (m === null) return { ...rest, manifest: { status: 'unbuilt' } };
	const at = (o: object, path: (name: string) => string) =>
		Object.keys(o)
			.sort()
			.map((name) => ({ name, path: path(name) }));
	const apps = (kiosk: boolean) =>
		at(m.apps, (n) => `src/app/${n}/+app.ts`)
			.filter(({ name }) => (m.apps[name]?.shell === 'kiosk') === kiosk)
			.map((e) => ({ ...e, href: `/${kiosk ? 'kiosk' : 'app'}/${e.name}` }));
	const sections = {
		models: at(m.models, (n) => `src/data/model/${n}/+model.ts`),
		apps: apps(false),
		kiosks: apps(true),
		policies: at(m.policies, (n) => `src/access_control/policy/+${n}.policy.ts`),
		automations: at(m.automations, (n) => `src/automation/+${n}.automation.ts`),
		secrets: at(m.workspace.secrets ?? {}, () => 'src/+secrets.ts')
	};
	const stale = Object.values(sections).some((es) => es.some((e) => !(e.path in rest.files)));
	return stale
		? { ...rest, manifest: { status: 'stale' } }
		: { ...rest, manifest: { status: 'ready', sections } };
}
/** `StudioView` as the browser decodes it from the shell's Studio routes. */
export const StudioView: Schema.Decoder<StudioView> = Schema.Struct({
	commit: Schema.String,
	working: optional,
	tree: optional,
	diagnosis: Schema.optionalKey(Schema.Literals(['passed', 'failed'])),
	tests: Schema.optionalKey(StudioTestRun),
	migration: Schema.optionalKey(
		Schema.Struct({
			state: Schema.Literals(['passed', 'failed']),
			error: optional,
			impact: Schema.optionalKey(MigrationImpact),
			checks: Schema.optionalKey(
				Schema.Array(Schema.Struct({ sql: Schema.String, before: Schema.Json, after: Schema.Json }))
			)
		})
	),
	message: optional,
	zone: optional,
	files: Schema.Record(Schema.String, Schema.Struct({ bytes: Schema.Number })),
	changes: Schema.Array(StudioFileChange),
	log: Schema.Array(LogLine),
	preview: nullableText,
	releases: Schema.Array(StudioRelease),
	environments: Schema.optionalKey(
		Schema.Array(Schema.Struct({ name: Schema.String, release: Schema.String, url: nullableText }))
	),
	change: optional,
	branch: optional,
	preview_of: Schema.optionalKey(StudioPreview),
	preview_control: Schema.optionalKey(
		Schema.Struct({
			holder: Schema.Literals(['norbius', 'person']),
			conversation: optional,
			at: optional
		})
	),
	base: optional,
	behind: Schema.optionalKey(Schema.Number),
	conflicts: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				path: Schema.String,
				kind: Schema.Literals(['content', 'binary', 'edit/delete', 'migration'])
			})
		)
	),
	conflict_notes: Schema.optionalKey(strings),
	change_sets: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				title: Schema.String,
				state: Schema.Literals(['open', 'merged']),
				opened_by: Schema.String,
				active_owner: optional,
				contributors: strings,
				branch: Schema.String,
				base: Schema.String,
				head: Schema.String,
				commits: strings,
				files: Schema.optionalKey(
					Schema.Array(
						Schema.Struct({
							path: Schema.String,
							change: Schema.Literals(['added', 'modified', 'deleted'])
						})
					)
				),
				history: Schema.optionalKey(
					Schema.Array(Schema.Struct({ commit: Schema.String, message: Schema.String }))
				),
				behind: Schema.Number,
				preview: Schema.NullOr(StudioPreview),
				merge: Schema.optionalKey(StudioMergeStatus),
				log: Schema.Array(LogLine),
				created_at: Schema.String,
				updated_at: Schema.String,
				diagnostics: Schema.optionalKey(Schema.Array(diagnostic))
			})
		)
	),
	diagnostics: Schema.optionalKey(Schema.Array(diagnostic)),
	builds: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				commit: Schema.String,
				at: Schema.String,
				status: Schema.Literals(['built', 'failed']),
				message: Schema.String,
				deployed: Schema.Boolean,
				live: Schema.Boolean,
				lines: Schema.Number,
				diagnostics: Schema.Number
			})
		)
	),
	approvals: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				op: StudioOp,
				requestor: Schema.String,
				conversation: Schema.String,
				at: Schema.String,
				head: optional,
				destructive: Schema.optionalKey(strings)
			})
		)
	),
	runtime: Schema.optionalKey(
		Schema.Struct({
			current: nullableText,
			latest: Schema.String
		})
	),
	manifest: StudioManifestView
});

/** What a save changes, in plain words, from its drafts (`null`: deleted) over the tree they change. */
export function suggest_message(
	drafts: { readonly [path: string]: unknown },
	files: { readonly [path: string]: unknown }
): string {
	const words = Object.entries(drafts).map(([path, text]) => {
		const segments = path.split('/'),
			file = segments.at(-1) ?? path,
			folder = segments.at(-2);
		const parts = file.replace(/^\+/, '').split('.');
		const name =
			parts.length > 2
				? `${parts[0]} ${parts[1]}`
				: file.startsWith('+') && folder !== undefined
					? `${folder} ${parts[0]}`
					: (parts[0] ?? path);
		return `${text === null ? 'Remove' : path in files ? 'Update' : 'Add'} ${name}`;
	});
	return words.length <= 2 ? words.join(', ') : `${words[0]} and ${words.length - 1} more files`;
}

// ── Unified Foundry / Review Desk / Norbius Action Matrix (RFC 2 Pillar 2) ──
/** The 5 active states of a Change plus terminal Discarded. */
export type StudioLifecycleState =
	| 'live'
	| 'editing'
	| 'committed'
	| 'verified'
	| 'merging'
	| 'discarded';
/** Actors operating on a Change across Foundry, Review Desk, Norbius, and Bulletin. */
export type StudioActorKind = 'admin' | 'member' | 'norbius' | 'bulletin_agent';
/** Normalized action verbs guarded by `canAct`. */
export type StudioAction =
	| 'edit'
	| 'commit'
	| 'diagnose'
	| 'test'
	| 'preview'
	| 'merge'
	| 'request_merge'
	| 'discard'
	| 'takeover'
	| 'rollback';
/**
 * Discriminated state projection evaluated by `isPreChecked` and `canAct`.
 * Intentionally excludes preview-shelving and `behind` count so shelved previews or moved live never deadlock merge.
 */
export type StudioChangeGateView =
	| { readonly state: 'live' }
	| { readonly state: 'editing'; readonly has_conflicts: boolean }
	| {
			readonly state: 'committed';
			readonly diag_passed: boolean;
			readonly tests_passed: boolean;
			readonly has_conflicts: boolean;
	  }
	| { readonly state: 'verified' }
	| { readonly state: 'merging' }
	| { readonly state: 'discarded' };

/**
 * Pure pre-check predicate: true iff the view is in the `verified` state
 * (clean committed head that passed diagnose and tests with zero conflicts).
 */
export const isPreChecked = (
	view: StudioChangeGateView
): view is Extract<StudioChangeGateView, { readonly state: 'verified' }> => view.state === 'verified';

/**
 * Single authoritative action gate shared by Foundry UI, Review Desk, Norbius tools, and backend mutations.
 * Returns `{ allowed: true }` or `{ allowed: false; reason: string }`.
 */
export function canAct(
	actor: StudioActorKind,
	view: StudioChangeGateView,
	action: StudioAction
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
	const ok = { allowed: true as const };
	const deny = (reason: string) => ({ allowed: false as const, reason });
	if (actor === 'member') return deny('Only workspace administrators or authorized agents may modify source.');
	if (view.state === 'discarded') return deny('This change has been discarded.');
	switch (action) {
		case 'edit':
			return view.state === 'merging'
				? deny('Wait for the active merge to finish before editing.')
				: ok;
		case 'commit':
			return view.state === 'editing'
				? ok
				: deny('There are no uncommitted edits to commit.');
		case 'diagnose':
		case 'test':
			return view.state === 'merging'
				? deny('Checks cannot run while a merge is in progress.')
				: ok;
		case 'preview':
			return view.state === 'committed' || view.state === 'verified'
				? ok
				: deny('Commit edits before opening an on-demand preview.');
		case 'merge':
			if (actor !== 'admin')
				return deny('Only a workspace administrator may merge directly into live.');
			return isPreChecked(view)
				? ok
				: deny('Commit all working changes and pass diagnose and tests with zero conflicts before merging.');
		case 'request_merge':
			if (actor === 'bulletin_agent')
				return deny('Bulletin agents mark their card ready for Review Desk rather than requesting inline approval.');
			return isPreChecked(view)
				? ok
				: deny('Commit all working changes and pass diagnose and tests before requesting merge.');
		case 'discard':
			if (actor !== 'admin') return deny('Only an administrator may discard a change.');
			return view.state === 'editing' || view.state === 'committed' || view.state === 'verified'
				? ok
				: deny('Only open, non-merging changes may be discarded.');
		case 'takeover':
			if (actor !== 'admin') return deny('Only an administrator may take over an agent change.');
			return view.state === 'editing' || view.state === 'committed' || view.state === 'verified'
				? ok
				: deny('Only an open change can be taken over in Foundry.');
		case 'rollback':
			if (actor !== 'admin') return deny('Only an administrator may roll back live.');
			return view.state === 'live' ? ok : deny('Return to live before rolling back to an earlier release.');
	}
}
