// What a `run_js` script of Norbius's has: `ctx`, the client a page has (`ScriptCtx`), and beside it the tools a page has no
// use for (`CodeModeTools`): settings, stored files, conversation and memory, and the workspace's own ledgers.
import type { AuditEvent, AuditQuery, ConvertTarget, GeoHit, LogMaker, PaperSize } from '@norbital-ai/host-api';
import type { PageFuselage } from '../page/page-fuselage.ts';
import type { Actor } from './access/actor.ts';
import type { Act, LayerRequest, RootRequest } from './ctx.ts';
import type { OutputName, ReadableName, ReadPath, RootOf } from './names.ts';
import type { FileRef, Id, Json, Point } from './values.ts';

/**
 * `ctx` in a script: the page's own client (`PageFuselage`), less what only a mounted page or a browser's session has. It
 * writes as an automation does (`Act`: no write goes on in the background), and its `actor` is of the `Kind` it runs as.
 */
export type ScriptCtx<Kind extends Actor['kind'] = Actor['kind']> = Pick<
	PageFuselage,
	'query' | 'history' | 'run' | 'sync_control' | 'approvals' | 'clock' | 'policies'
> & { readonly act: Act; readonly actor: Extract<Actor, { readonly kind: Kind }> };

// ── ledgers (`tools.runs`, `tools.logs`, `tools.audit`) ──

type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
/** What every ledger takes beside its own filters: ISO instants, the size of a page and the `next` the last one answered. */
type LedgerPage = {
	readonly since?: string | undefined;
	readonly until?: string | undefined;
	readonly limit?: number | undefined;
	readonly after?: string | undefined;
};

/** What `tools.runs` is asked. */
export type RunsLedgerRequest = LedgerPage & {
	readonly id?: string | undefined;
	/** Its name, or the start of several with a `*` after it (`close_*`). */
	readonly automation?: string | undefined;
	readonly status?: RunStatus | undefined;
	readonly cause?: string | undefined;
};

/** One run. */
export type RunLedgerRow = {
	readonly id: string;
	readonly automation: string;
	readonly status: RunStatus;
	readonly cause: string;
	readonly due: string;
	readonly alive_at: string | null;
	readonly finished: string | null;
	readonly attempt_count: number;
	readonly error: Json | null;
	readonly progress: Json;
	/** These four of the one run asked for by `id`. */
	readonly input?: Json;
	readonly result?: Json;
	readonly attempts?: readonly Json[];
	readonly logs?: string | readonly Json[];
};

/** What `tools.logs` is asked. */
export type LogsLedgerRequest = LedgerPage & {
	/** This severity or worse. */
	readonly level?: 'info' | 'warn' | 'error' | undefined;
	/** Words of the line. */
	readonly text?: string | undefined;
	/** Who or what made the line. */
	readonly by?: LogMaker | undefined;
	/** The person behind it: who acted, whom the assistant served, who started the run, whose own account it is (a `sys_user` id). */
	readonly person?: string | undefined;
	readonly automation?: string | undefined;
	/** A `sys_envoy` id. */
	readonly envoy?: string | undefined;
	/** One connection's lines, by its `sys_integration` id or its name: what it read, sent and failed at, and who changed it. */
	readonly connection?: string | undefined;
	readonly run?: string | undefined;
	readonly conversation?: string | undefined;
};

/** One line of the log. */
export type LogLedgerRow = {
	readonly id: string;
	readonly at: string;
	readonly level: 'info' | 'warn' | 'error';
	readonly event: string;
	/** Who or what made the line, and the person, automation, envoy and connection behind it, as they are asked for. */
	readonly by: LogMaker | null;
	readonly person: string | null;
	readonly automation: string | null;
	readonly envoy: string | null;
	readonly connection: string | null;
	readonly run: string | null;
	readonly conversation: string | null;
	readonly invocation: string | null;
	readonly attributes: { readonly [key: string]: Json };
};

/** What `tools.audit` is asked: `model` and `record` are what an event was done to. */
export type AuditLedgerRequest = LedgerPage &
	Pick<AuditQuery, 'text' | 'category' | 'action' | 'status' | 'model' | 'record' | 'run' | 'actor_id'> & {
		readonly id?: string;
	};

/** One audited event: `model` and `record` are what it was done to. */
export type AuditLedgerRow = Pick<
	AuditEvent,
	'id' | 'operation_id' | 'at' | 'category' | 'action' | 'status' | 'actor' | 'run' | 'approval' | 'transaction' | 'invocation'
> & {
	readonly model: string | null;
	readonly record: string | null;
	readonly revision: number | null;
	/** Of the one event asked for by `id`. */
	readonly payload?: Json;
};

// ── the parts of what a call takes ──

/** What `ctx.query` takes at `P`, a model or a relation path below one, all options at once: the types a request is checked by. */
type CodeModeQueryNode<P extends string> = RootOf<P> extends infer C extends ReadableName
	? Held<C> extends infer O
		? P extends C
			? RootRequest<C, O>
			: P extends ReadPath<C, O>
				? LayerRequest<C, P, O>
				: never
		: never
	: never;
/** The output a read that names none is answered by, or where none is `default` those held. */
type Held<C> = 'default' extends OutputName<C> ? 'default' : OutputName<C>;
/**
 * `CodeModeQueryNode` as `describe_workspace` shows it: an order and a grouping take the fields listed under `fields`, which
 * the compiler would spell out again for each.
 */
export type CodeModeQueryShown<P extends string> = CodeModeQueryNode<P> extends infer Node
	? [Node] extends [never]
		? never
		: Omit<Node, 'order_by' | 'aggregate'> & {
				readonly order_by?: P extends `${string}.${string}`
					? "a field, { <field>: 'asc' | 'desc' }, or a list of these"
					: "a field, { <field>: 'asc' | 'desc' }, { <link>: { <its field>: 'desc' } }, or a list of these";
				readonly aggregate?: {
					readonly count?: true;
					readonly sum?: readonly Summed<Node>[];
					readonly avg?: readonly Summed<Node>[];
					readonly min?: 'a list of fields';
					readonly max?: 'a list of fields';
					readonly by?: P extends `${string}.${string}`
						? 'a field, or a list of these'
						: 'a field, <link>.<its field>, { day | week | month | quarter | year: <date field> }, or a list of these';
				};
			}
	: never;
/** The model's own numbers a read node sums; those of a link are `<link>.<its field>`. */
type Summed<Node> = Node extends { readonly aggregate?: infer A }
	? NonNullable<A> extends { readonly sum?: readonly (infer F)[] }
		? Exclude<F, `${string}.${string}` | 'revision'>
		: never
	: never;

// ── native tools ──

/** Input for personal notification preferences via `tools.settings`. */
export type CodeModeNotificationSettingsOp = {
	readonly op: 'notifications';
	readonly input: {
		readonly channel?: 'email' | 'sms';
		readonly approvals?: boolean;
		readonly alerts?: boolean;
	};
};

/** Input for administrator workspace settings via `tools.settings`. */
export type CodeModeAdminSettingsOp =
	| {
			readonly op: 'inviteMany';
			readonly input: {
				readonly invitations: readonly {
					readonly email?: string;
					readonly phone?: string;
					readonly team?: Id<'sys_team'> | null;
					readonly external?: boolean;
				}[];
			};
	  }
	| {
			readonly op: 'revokeInvitation' | 'resendInvitation';
			readonly input: { readonly id: string };
	  }
	| {
			readonly op: 'setSignup';
			readonly input: { readonly open: boolean };
	  }
	| {
			readonly op: 'set_agent';
			readonly input: {
				readonly system1?: string;
				readonly system2?: string;
				readonly strong?: string;
				readonly models?: readonly string[];
				readonly system?: { readonly automations?: boolean };
			};
	  }
	| {
			readonly op: 'set_retention';
			readonly input: {
				readonly every_days?: number;
				readonly hour?: number;
				readonly notifications_days?: number;
				readonly runs_days?: number;
			};
	  }
	| {
			readonly op: 'set_access';
			readonly input: {
				readonly invitation_days?: number;
				readonly session_days?: number;
			};
	  };

/** Input for `tools.settings`, narrowed to the actor's settings scope (`'own'` or `'workspace'`). */
export type CodeModeSettingsInput<Level extends 'none' | 'own' | 'workspace'> = Level extends 'workspace'
	? CodeModeNotificationSettingsOp | CodeModeAdminSettingsOp
	: Level extends 'own'
		? CodeModeNotificationSettingsOp
		: never;

/** Result of `tools.settings`. */
export type CodeModeSettingsResult =
	| { readonly channel: 'email' | 'sms'; readonly approvals: boolean; readonly alerts: boolean }
	| {
			readonly kind: 'committed';
			readonly records?: readonly { readonly model: 'sys_invitation'; readonly id: string }[];
			readonly output: Json;
	  };

/** Stored file metadata returned by `tools.convert`, `tools.ffmpeg` and `tools.download`. */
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
	readonly id: Id<'sys_file'>;
	readonly path?: string;
	readonly offset?: number;
	readonly limit?: number;
	readonly text?: string;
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

/** Input for `tools.convert`: markdown to any target, or a stored Office file to PDF. `page` and `landscape` are a PDF's. */
export type CodeModeConvertInput =
	| {
			readonly name: string;
			readonly markdown: string;
			readonly id?: never;
			readonly to: 'pdf';
			readonly page?: PaperSize;
			readonly landscape?: boolean;
	  }
	| {
			readonly name: string;
			readonly markdown: string;
			readonly id?: never;
			readonly to: Exclude<ConvertTarget, 'pdf'>;
	  }
	| {
			readonly id: Id<'sys_file'>;
			readonly markdown?: never;
			readonly to: 'pdf';
			/** Default the file's own name, as a PDF. */
			readonly name?: string;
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

/** Input for `tools.geocode`. */
export type CodeModeGeocodeInput =
	| { readonly query: string; readonly reverse?: never }
	| { readonly reverse: { readonly lat: number; readonly lng: number }; readonly query?: never };

/** Result entry of `tools.geocode`. */
export type CodeModeGeocodeHit = {
	readonly label: GeoHit['label'];
	readonly address?: GeoHit['address'];
	readonly location: Point;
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

/** What a `run_js` script's `input` holds beside the value it was given, whose own type its check adds. */
export type CodeModeScriptInput<HasFiles extends boolean = true> = HasFiles extends true
	? { readonly files: readonly CodeModeInputFile[] }
	: {};

// ── `tools` ──

type NativeCodeModeTools<Settings extends 'none' | 'own' | 'workspace'> = {
	readonly runs: (
		input?: RunsLedgerRequest
	) => Promise<{ readonly rows: readonly RunLedgerRow[]; readonly total: number; readonly next: string | null }>;
	readonly logs: (
		input?: LogsLedgerRequest
	) => Promise<{ readonly rows: readonly LogLedgerRow[]; readonly next: string | null }>;
	readonly audit: (
		input?: AuditLedgerRequest
	) => Promise<{ readonly rows: readonly AuditLedgerRow[]; readonly next: string | null }>;
	readonly settings: (input: CodeModeSettingsInput<Settings>) => Promise<CodeModeSettingsResult>;
	readonly read_file: {
		(input: { readonly name: string }): Promise<{ readonly versions: readonly CodeModeFileVersion[] }>;
		(input: CodeModeReadFileById): Promise<CodeModeReadFileAnswer>;
	};
	readonly read_output: (input: { readonly call: string }) => Promise<string>;
	readonly convert: (
		input: CodeModeConvertInput
	) => Promise<{ readonly files: readonly CodeModeFileRef[] }>;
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
	readonly geocode: (input: CodeModeGeocodeInput) => Promise<readonly CodeModeGeocodeHit[]>;
};

/** `tools` in a script: those of the native tools this step holds (`Held`), and what a host or an MCP server adds. */
export type CodeModeTools<
	Settings extends 'none' | 'own' | 'workspace',
	Held extends string,
	Extra extends { readonly [name: string]: (...args: never[]) => Promise<Json> } = {}
> = Pick<NativeCodeModeTools<Settings>, Held & keyof NativeCodeModeTools<Settings>> & Extra;
