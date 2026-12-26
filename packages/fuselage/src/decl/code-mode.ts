// What a `run_js` script of Norbius's has: `ctx`, the client a page has (`ScriptCtx`), and beside it the assistant's own tools,
// which no page or automation has a use for (`CodeModeTools`): stored files read, pictures, conversation and memory.
import type { PageFuselage } from '../page/page-fuselage.ts';
import type { Actor } from './access/actor.ts';
import type { QueryRead, Writer } from './ctx.ts';
import type { QueryName, ReadableName } from './names.ts';
import type { Call, DocumentOptions, DocumentSource, Geo } from './runtime/facilities.ts';
import type { Given } from './fields.ts';
import type { FileRef, Id, Json } from './values.ts';
import type { WorkspaceClient } from './workspace-client.ts';

/**
 * `ctx` in a script: the page's own client (`PageFuselage`, `WorkspaceClient`), less what only a mounted page or a browser's
 * session has, and an automation's `geo` and `convert.document`. It writes as an automation does (`Writer`: no write goes on
 * in the background), and its `actor` is of the `Kind` it runs as.
 */
export type ScriptCtx<Kind extends Actor['kind'] = Actor['kind']> = Pick<
	PageFuselage,
	'query' | 'history' | 'run' | 'sync_control' | 'approvals' | 'clock' | 'policies'
> &
	WorkspaceClient &
	Writer & {
		readonly actor: Extract<Actor, { readonly kind: Kind }>;
		readonly geo: Geo;
		readonly convert: {
			/** The document is the person's own file, so it takes no `for`. */
			document: Call<[source: DocumentSource, options: DocumentOptions], FileRef>;
		};
	};

// ── the parts of what a call takes ──

/**
 * What `ctx.query.<C>` takes for the query `N`, as `describe_workspace` shows it: an order, an omission and a grouping take
 * the fields listed under `where`, which the compiler would spell out again for each.
 */
export type CodeModeQueryShown<C extends ReadableName, N extends QueryName<C> = QueryName<C>> = Omit<
	QueryRead<C, N>,
	'order_by' | 'aggregate' | 'omit'
> & {
	readonly order_by?: "a field, { <field>: 'asc' | 'desc' }, { <link>: { <its field>: 'desc' } }, or a list of these";
	readonly omit?: "a list of what this read does without: '<field>', '<joined relation>' or '<joined relation>.<its field>'";
	readonly aggregate?: {
		readonly count?: true;
		readonly sum?: readonly Summed<C, N>[];
		readonly avg?: readonly Summed<C, N>[];
		readonly min?: 'a list of fields';
		readonly max?: 'a list of fields';
		readonly by?: 'a field, <link>.<its field>, { day | week | month | quarter | year: <date field> }, or a list of these';
	};
};
/** The model's own numbers a read sums; those of a link are `<link>.<its field>`. */
type Summed<C, N> = QueryRead<C, N> extends { readonly aggregate?: infer A }
	? NonNullable<A> extends { readonly sum?: readonly (infer F)[] }
		? Exclude<F, `${string}.${string}` | 'revision'>
		: never
	: never;

// ── native tools ──

/** Stored file metadata returned by `tools.ffmpeg` and `tools.download`. */
export type CodeModeFileRef = {
	readonly id: Id<'sys_file'>;
	readonly name: string;
	readonly mime: string;
	readonly size: number;
};

/** One file version entry returned by `tools.read_file({ name })`. */
export type CodeModeFileVersion = {
	readonly id: Id<'sys_file'>;
	readonly size: number;
	readonly sha256: string;
	readonly created_at: string;
};

/** Input for reading a stored file, archive entry, PDF/image or reference by id via `tools.read_file`. */
export type CodeModeReadFileById = {
	readonly id: Given<Id<'sys_file'>>;
	readonly path?: string;
	readonly offset?: number;
	readonly limit?: number;
	readonly find?: string;
	readonly image?: number;
	readonly page?: number;
	readonly password?: string;
};

/** Result of reading a file by id via `tools.read_file`. */
export type CodeModeReadFileAnswer =
	| string
	| {
			readonly attached?: string;
			readonly image?: string;
			readonly reading?: string;
			readonly job?: string;
			readonly note?: string;
			readonly id?: string;
			readonly name?: string;
			readonly mime?: string;
			readonly size?: number;
			readonly text?: string;
			readonly pages?: number;
			readonly page?: number;
			readonly lines?: readonly string[];
			readonly about?: readonly string[];
			readonly sheets?: readonly {
				readonly name: string;
				readonly rows: number;
				readonly columns: readonly string[];
				readonly sample?: readonly Json[];
			}[];
			readonly entries?: readonly string[];
	  };

/** Input for `tools.ffmpeg`: its command line's arguments, a file's id after each `-i`. */
export type CodeModeFfmpegInput = {
	readonly args: readonly string[];
	/** Also keeps the pictures it writes as the person's files. */
	readonly save?: boolean;
};

/** Result of `tools.ffmpeg`. */
export type CodeModeFfmpegResult = {
	/** What it saved: sound and video, and pictures where `save` asked for them. */
	readonly files: readonly CodeModeFileRef[];
	/** The pictures now in view. */
	readonly shown?: string;
	/** What ffmpeg said of its inputs, where it wrote nothing. */
	readonly log?: string;
};

/** Result of `tools.history`. */
export type CodeModeHistoryResult = {
	readonly hits: readonly {
		readonly conversation: string;
		readonly seq: number;
		readonly role: 'user' | 'assistant';
		readonly author: string | null;
		readonly text: string;
		readonly at: string;
	}[];
};

/** Whose note `tools.memory` names: the person's alone, or the workspace's (administrators change it). */
export type CodeModeMemoryTitle = { readonly scope: 'personal' | 'workspace'; readonly title: string };

/** A range of dates (`YYYY-MM-DD`, the whole day in the workspace's zone) or instants, both ends included. */
export type CodeModeMemoryRange = { readonly from?: string; readonly to?: string };
/** Input of a `tools.memory` lookup: a question by words and meaning, and when the notes were saved or last changed. */
export type CodeModeMemoryLookup = {
	readonly search?: string;
	readonly created?: CodeModeMemoryRange;
	readonly updated?: CodeModeMemoryRange;
};
/**
 * Answer of a `tools.memory` lookup: the notes found, best first and current ones before those no longer in use (with
 * their `status` and what superseded them); with a question and nothing found, the titles there are.
 */
export type CodeModeMemoryHits = {
	readonly notes: readonly (CodeModeMemoryTitle & {
		readonly text: string;
		readonly at: string;
		readonly created: string;
		readonly status?: 'superseded' | 'obsolete';
		readonly superseded_by?: string;
	})[];
	readonly titles?: readonly string[];
};

/** Input for `tools.read_messages`. */
export type CodeModeReadMessagesInput = {
	readonly conversation?: string;
	readonly integration?: string;
	readonly sender?: string;
	readonly query?: string;
	readonly before?: number;
	readonly limit?: number;
};

/** One message entry returned by `tools.read_messages`. */
export type CodeModeMessageItem = {
	readonly id: string;
	readonly seq: number | null;
	readonly conversation?: string | null;
	readonly integration?: string | null;
	readonly direction?: string | null;
	readonly from: string | null;
	readonly sender: string | null;
	readonly message: string | null;
	readonly subject?: string;
	readonly status: string | null;
	readonly sent: string | null;
	readonly created: string | null;
	readonly text: string | null;
	readonly files: readonly FileRef[];
	readonly addressed: boolean;
};

/** Result of `tools.read_messages`. */
export type CodeModeMessagesResult = {
	readonly messages: readonly CodeModeMessageItem[];
};

// ── http & script `input` ──

/** HTTP request shape for `http(...)` inside a `run_js` script when HTTP access is granted. */
export type CodeModeHttpRequest = {
	readonly url: string;
	readonly method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	readonly headers?: { readonly [name: string]: string };
	readonly body?: string;
};

/** HTTP response shape returned by `http(...)` inside a `run_js` script. */
export type CodeModeHttpResponse = {
	readonly status: number;
	readonly headers: { readonly [name: string]: string };
	readonly text: string;
};

/** One conversation attachment entry in `input.files` inside a `run_js` script. */
export type CodeModeInputFile = {
	readonly id: Id<'sys_file'>;
	readonly name: string;
	readonly type: string;
	readonly size: number;
	readonly bytes: Uint8Array;
};

/** What a `run_js` script's `input` holds beside the value it was given, whose own type its check adds: the files the call names, one or more. */
export type CodeModeScriptInput<HasFiles extends boolean = true> = HasFiles extends true
	? { readonly files: readonly [CodeModeInputFile, ...CodeModeInputFile[]] }
	: {};

// ── `tools` ──

type NativeCodeModeTools = {
	readonly read_file: {
		(input: { readonly name: string }): Promise<{ readonly versions: readonly CodeModeFileVersion[] }>;
		(input: CodeModeReadFileById): Promise<CodeModeReadFileAnswer>;
	};
	readonly read_output: (input: { readonly call: string }) => Promise<string>;
	readonly ffmpeg: (input: CodeModeFfmpegInput) => Promise<CodeModeFfmpegResult>;
	readonly download: (input: { readonly url: string }) => Promise<{
		readonly saved: string;
		readonly mime: string;
		readonly bytes: number;
		readonly file: CodeModeFileRef;
	}>;
	readonly history: (input: {
		readonly query: string;
		readonly scope?: 'this' | 'mine';
		readonly limit?: number;
	}) => Promise<CodeModeHistoryResult>;
	readonly memory: {
		(input: CodeModeMemoryLookup): Promise<CodeModeMemoryHits>;
		(input: {
			readonly save: readonly (CodeModeMemoryTitle & { readonly text: string })[];
		}): Promise<{ readonly saved: number }>;
		(input: { readonly forget: readonly CodeModeMemoryTitle[] }): Promise<{ readonly forgotten: number }>;
	};
	readonly read_messages: (input?: CodeModeReadMessagesInput) => Promise<CodeModeMessagesResult>;
};

/** `tools` in a script: those of the native tools this step holds (`Held`), and what a host or an MCP server adds. */
export type CodeModeTools<
	Held extends string,
	Extra extends { readonly [name: string]: (...args: never[]) => Promise<Json> } = {}
> = Pick<NativeCodeModeTools, Held & keyof NativeCodeModeTools> & Extra;
