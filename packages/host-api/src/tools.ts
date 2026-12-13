// What a host adds to a release's agent: host tools (Studio authoring, the browser, search), host skills, the
// author's working source and the workspace events it hears.
import { Schema } from 'effect';
import type { Actor, AgentMark } from './authority.ts';
import type { Downloaded, HttpResponse } from './facilities.ts';
import type { Json } from '@norbital-ai/store';

/**
 * What a host tool is to the shell's Studio surfaces, declared so a release never keys behaviour on a host's tool names:
 * - `preview`: its result's `preview` is a preview it built; the panel may show that origin.
 * - `view`: a look at a rendered page; the images it attaches are shown to the person too, and its result's `url` is a
 *   preview the panel may show.
 * - `logs`: its result is `{ records: StudioLogLine[] }`, listed in full on the step.
 * - `merge` / `rollback`: a confirmed switch-over; its input is `{ summary, commit }`, its card says what changes.
 * A Studio result's caption facts (`environment`, `release`, `commit`, `message`, `branch`, `url`, `viewport`,
 * `capturedAt`) are read at its top level.
 */
export const STUDIO_ROLES = ['preview', 'view', 'logs', 'merge', 'rollback'] as const;
/** One of `STUDIO_ROLES`. */
export type StudioRole = (typeof STUDIO_ROLES)[number];
/**
 * Native tool behavior, declared by its owner and carried with its stored step:
 * - `pure`: it changes nothing, so a call a closed generation left unfinished is simply made again.
 * - `source_edit`: its input is a source edit, `{ path, content }`, `{ path, oldString, newString }` or `{ patchText }`;
 *   the panel shows its diff, which never enters the model's context.
 * - `progress_check`: a check a turn stops on when it stays red. While red it answers `failing` and `rounds`, its runs
 *   in a row with the same failures; `{ error }` when it could not run; anything else is clean.
 */
export const ToolBehavior = Schema.Struct({
	pure: Schema.optionalKey(Schema.Literal(true)),
	progress_check: Schema.optionalKey(Schema.Literal(true)),
	diagnostics: Schema.optionalKey(Schema.Literal(true)),
	data: Schema.optionalKey(Schema.Literal(true)),
	downloads: Schema.optionalKey(Schema.Literal(true)),
	source_edit: Schema.optionalKey(Schema.Literal(true))
});
export type ToolBehavior = typeof ToolBehavior.Type;
/**
 * How one call reads in the panel, in the person's words: its `icon` (`lucide:<name>`), what it did (`verb`) and to what
 * (`target`, possibly empty), and what it is `doing` while it runs. The shell translates the words it knows.
 */
export const ToolView = Schema.Struct({
	icon: Schema.String,
	verb: Schema.String,
	target: Schema.String,
	doing: Schema.optionalKey(Schema.String)
});
export type ToolView = typeof ToolView.Type;
/** What a host tool learns of its call: the person (a Studio draft is theirs), the conversation (its attachments), the key. */
export type HostToolContext = {
	actor: Actor;
	conversation: string;
	/** The agent's mark when this turn runs as one: a browser page opened for it is the agent's. */
	agent?: AgentMark;
	turn: string;
	call_id: string;
	/** The agent's job id for this call (its `[job <id> …]` lines); absent outside a turn (an automation's inference). */
	job?: string;
	/** The person's latest message, when the turn has one (a search host ranks by it). */
	question?: string;
	/** An image the model sees on its next step (a screenshot). */
	attach(file: { mime: string; bytes: Uint8Array }): void;
	/** A file the host stored (a download), recorded as the person's and offered on the step; the model sees only its reference. */
	keep?(file: Downloaded): void;
	/** The conversation files the call named in `files`, by name, for a `files` tool. */
	files?: readonly (readonly [name: string, bytes: Uint8Array])[];
	/** The signer enforces instance selection before sending and identifies the grant in its response. */
	readonly scoped_requests?: true;
	/**
	 * One request through an active connection of `integration` (the actor's own, or a workspace connection
	 * granted by `http.lend` or administration). With several, the caller must select an eligible `instance`.
	 * The answer identifies the signing instance so a later request can require the same grant. `path` under
	 * its definition's base URL, refused outside its `allow`, signed host-side and fetched under the public-network policy
	 * (redirects followed, a cross-origin hop unsigned; the body at most `max_bytes`). `undefined` when nothing is
	 * connected. The tool never holds the credential.
	 */
	request?(
		integration: string,
		request: {
			readonly method: string;
			readonly path: string;
			readonly max_bytes: number;
			readonly instance?: string;
			/** Required to reuse a snapshot after pairing. A changed epoch invalidates it. */
			readonly epoch?: string | null;
			readonly accept?: string;
		},
		signal: AbortSignal
	): Promise<(HttpResponse & { readonly instance: string; readonly epoch: string | null }) | undefined>;
};
/**
 * A host capability (`capabilities.tools`): offered to staff members in the app only; `read_only` ones also while planning.
 * An administrator holds every one, another member those their policies grant, and every staff member a read-only
 * `source` tool (it reads the workspace's own source, never a secret or a host file).
 */
export type HostTool = {
	/**
	 * Its provider-visible name and identity: 1 to 64 of `A-Z a-z 0-9 _ -`, held by no native tool and no other host,
	 * browser or MCP tool. A name that is not is offered by no list (the release logs why); it never replaces another.
	 */
	name: string;
	description: string;
	input: Json;
	/**
	 * Where the agent calls it, the one place it lives: `direct`, a tool call of the model's own turn (a step of its own,
	 * or an answer for the model to read: source, types, instructions), or `script`, a `tools.*` method inside `run_js`
	 * (data to batch, filter and join).
	 */
	readonly caller: 'direct' | 'script';
	/** Its answer's JSON Schema: a script tool's call is typed by it in the Code Mode API, so its shape is never guessed. */
	readonly output?: Json;
	/** Declared once here; the release does not infer behavior from the operation's name. */
	readonly behavior: ToolBehavior;
	/** How a call reads in the panel; without it the panel names the tool and its `query`, `url`, `name`, `id` or `text`. */
	view?(input: Json): ToolView;
	read_only?: boolean;
	source?: true;
	/** Offered to every staff member in the app, whatever their policies name. */
	everyone?: true;
	studio?: StudioRole;
	/** A call's wall when it is past the usual host call's. */
	wall_ms?: number;
	/**
	 * The host carries the call on past its generation and reports its end itself (`ActiveWorkspace.notify` with the
	 * call's `job` as `id`): a generation closing under it writes no line for it, and holds no record of it.
	 */
	reports_end?: true;
	/** The call's `files: [{ id }]` are read for it, as `run_js`'s are. */
	files?: true;
	/** Whether this call waits for the person's confirmation card (it sends, submits or saves); an envoy is refused it. */
	confirm?(input: Json): boolean;

	call(input: Json, ctx: HostToolContext, signal: AbortSignal): Promise<Json>;
};
/** A host skill (the platform authoring skill, a person's own): its text, digest, its tree's listing and each file's bytes by path. */
export type HostSkill = {
	readonly text: string;
	readonly digest: string;
	readonly files: readonly string[];
	read(path: string): Promise<Uint8Array>;
};
/** A `workspace_grep` as the host's ripgrep answers it, its hits in path order. */
export type SearchRequest = {
	readonly pattern: string;
	readonly path?: string;
	readonly include?: string;
	/** Only the files holding a match, one hit each. */
	readonly files?: boolean;
	readonly literal?: boolean;
	readonly case_sensitive?: boolean;
	/** Count all matching lines and files without returning excerpts. */
	readonly count?: boolean;
	readonly limit?: number;
};
/** A `workspace_grep` answer: its hits in path order and whether the limit cut them, or why it failed. */
export type SearchAnswer =
	| {
			readonly hits: readonly {
				readonly path: string;
				readonly line: number;
				readonly text: string;
			}[];
			readonly truncated: boolean;
		readonly counts?: { readonly lines: number; readonly files: number };
	  }
	| { readonly error: string };
/** A workspace's source files: the released tree, or an author's working tree. */
export type WorkspacePort = {
	files(): Promise<readonly string[]>;
	read(path: string): Promise<string | null>;
};
/** Who hears a workspace notice: every staff member, the administrators, or one member (a `sys_user` id). */
export type NoteAudience = 'everyone' | 'admins' | { readonly member: string };
/** A path of the workspace a notice opens, and what its link says. */
export type NoteLink = { readonly path: string; readonly label: string };
/**
 * What the host tells a workspace's people: a change merged, maintenance scheduled, a fix waiting to be merged. `at` is
 * ISO; a repeated `id` is one notice.
 */
export type WorkspaceNote = {
	readonly id: string;
	readonly at: string;
	readonly title: string;
	readonly body?: string | undefined;
	readonly to: NoteAudience;
	/** It waits on whoever hears it: beside the bell, it reaches each of them by their own email or SMS. */
	readonly alert?: true;
	readonly link?: NoteLink;
};
/** Something that failed in a workspace: a run of an automation, or a sync or connection. */
export type WorkspaceFault = {
	readonly kind: 'automation' | 'integration';
	/** The automation, sync or connection, as the workspace names it. */
	readonly name: string;
	/** The run that failed; `null` where none did. */
	readonly run: string | null;
	readonly error: string;
};
/**
 * A skill ("Running a file"): a folder of `SKILL.md`, its scripts and the pure-JavaScript packages it
 * vendors, at most `SKILL_BYTES`. Its `SKILL.md` text, the digest of its tree (sha256 hex of the sorted
 * `<path>\0<sha256 hex>` lines, `\n`-joined) and its file paths, sorted; the bytes are the artifact's `skills/<name>/`.
 */
export const SkillSchema = Schema.Struct({
	text: Schema.String,
	digest: Schema.String,
	files: Schema.Array(Schema.String)
});
/** Most bytes one skill's folder may hold (10 MiB). */
export const SKILL_BYTES = 10 * 1024 * 1024;
/** The skill's text in its tree (in a workspace's source, the folder's `+skill.md`). */
export const SKILL_FILE = 'SKILL.md';
/**
 * A repository reference ("Agents' files"): the host's `reference` tool keeps this index as the
 * person's output file, named `<repository>@<commit>`, and a file run reads its tree from it. Each text file is a blob
 * by its content address. A run reads the whole tree, so a reference over `treeBytes` runs no file.
 */
export const REFERENCE = {
	mime: 'application/vnd.norbital.reference+json',
	treeBytes: 32 * 1024 * 1024
} as const;
/** Schema of a repository reference file: repository, commit, tree digest and each file's path, blob key and size. */
export const ReferenceIndex = Schema.Struct({
	/** A private snapshot requires a successful, same-instance revision check on every use. */
	access: Schema.Union([
		Schema.Literal('public'),
		Schema.Struct({
			integration: Schema.NonEmptyString,
			instance: Schema.NonEmptyString,
			epoch: Schema.NullOr(Schema.NonEmptyString),
			path: Schema.NonEmptyString,
			accept: Schema.NonEmptyString
		})
	]),
	repository: Schema.String,
	commit: Schema.NullOr(Schema.String),
	/** `tree_digest` of the tree: the bundler's cache key. */
	digest: Schema.String,
	files: Schema.Array(
		Schema.Struct({ path: Schema.String, key: Schema.String, bytes: Schema.Number })
	)
});
