// What server code may cause beyond its own write: runs, notices, and the automation-only I/O
// facilities. Each answers an Effect; a facility fails with `FacilityFailure` or `Unavailable` (`../errors.ts`).
import { Schema } from 'effect';
import type { Actor } from '../access/actor.ts';
import type { Eff, NoticeMsg } from '../ctx.ts';
import type { ReadFailed } from '../errors.ts';
import type { OutputOf } from '../body.ts';
import type {
	BrowserSnapshot,
	BrowserStep,
	ConvertSource,
	FacilityFailure,
	GeoHit,
	IngestOptions as HostIngestOptions,
	PreviewPdfOptions,
	Unavailable as UnavailableFailure,
	WebPage
} from '@norbital-ai/host-api';
import type { Checked, Exact, Given, InputKind, ValidInput, ValueOf } from '../fields.ts';
import type {
	AutomationName,
	ModelName,
	Columns,
	HostToolName,
	InstanceId,
	IntegrationName,
	Is,
	IsUnion,
	PolicyName
} from '../names.ts';
import type {
	brand,
	CheckGrain,
	FileRef,
	FileText,
	Grain,
	Id,
	Instant,
	Json,
	LocalTime,
	Point,
	RecordRef,
	RequestId,
	Size,
	TimeOfDay,
	Vector,
	Zone
} from '../values.ts';
import type { LogLine, LogsRead } from '../workspace-client.ts';
import type { ConversationOf, RequestOf, RequestResult, SendInput } from './integration.ts';
import type { AutomationInputOf } from './automation-input.ts';
import type {
	AiModelClass,
	AutomationSpecOf,
	DeclaredConvertTarget,
	EmbeddingModelName,
	IntegrationOf
} from './names.ts';

// ── runs ──
/**
 * Who or what triggered an automation run (`sys_run.trigger`, `ctx.trigger`). It never grants authority: every run
 * executes as the reserved system identity holding its automation's `policies`. A `person` started it by hand (Run now,
 * the `start` callable, an envoy), `agent` set when Norbius started it in that conversation for them; else the `system`
 * did: a `cron`, a model `effect` after `verb` on `records`, a `write` (the committed `changes` it listens to),
 * a `time` trigger on `model`'s `field` at `offset`, or a `schedule` from code (`key`, `at`, `by`). `visitor` is set when
 * someone not signed in caused the run (a public page or form, a public chat), however many runs lie between: it waits
 * behind everyone else's due runs.
 */
/** Which run, call invocation, or agent conversation triggered a downstream run. */
export type TriggerBy =
	| { readonly automation: string; readonly run: Id<'sys_run'> }
	| { readonly automation: string; readonly invocation: string }
	| { readonly conversation: string };
export type RunTrigger =
	| {
			readonly kind: 'person';
			readonly actor: Exclude<Actor, { kind: 'system' }>;
			readonly agent?: { readonly conversation: string };
			readonly visitor?: true;
	  }
	| CronTrigger
	| {
			readonly kind: 'system';
			readonly cause: 'effect';
			readonly model: ModelName;
			readonly verb: 'create' | 'update' | 'delete';
			readonly records: readonly string[];
			readonly visitor?: true;
			readonly by?: TriggerBy;
	  }
	| WriteTrigger
	| TimeTrigger
	| ScheduleTrigger;
/** A calendar cron run, with the zone and scheduled instant it fired for. */
export type CronTrigger = {
	readonly kind: 'system';
	readonly cause: 'cron';
	readonly zone: Zone;
	readonly at: Instant;
};
/**
 * One committed write a write trigger carries: `verb` on record `id` of `model`. A delete also carries `refs`, the
 * references to one model the row held (it is gone, so they can no longer be read).
 */
export type Written<
	M extends string = ModelName,
	V extends 'create' | 'update' | 'delete' = 'create' | 'update' | 'delete'
> = M extends unknown
	? {
			readonly model: M;
			readonly verb: V;
			readonly id: Id<M>;
			readonly refs?: Readonly<Record<string, string>>;
		}
	: never;
/**
 * The committed writes an automation listens to (`on: [{ model, verbs?, changed?, where?, enters? }]`): `changes` lists
 * each once, typed by the models and verbs its listeners declare; a `batch` window lists every model and verb it held.
 * A window of more than `LIMITS.triggerRecords` (2,000) changes sets `overflow` and lists none, so the run queries
 * current state directly.
 */
export type WriteTrigger<W = Written> = {
	readonly kind: 'system';
	readonly cause: 'write';
	readonly changes: readonly W[];
	readonly overflow?: true;
	readonly visitor?: true;
	readonly by?: TriggerBy;
};
/** A time trigger fired for `records` of `model` on `field` at `offset` (narrowed to declared literals). */
export type TimeTrigger<
	M extends string = ModelName,
	F extends string = string,
	O extends string = string
> = {
	readonly kind: 'system';
	readonly cause: 'time';
	readonly model: M;
	readonly field: F;
	readonly records: readonly Id<M>[];
	readonly offset: O;
	readonly at: Instant;
};
/** A run scheduled from code via `ctx.schedule` (or a seed pack's `start`). */
export type ScheduleTrigger = {
	readonly kind: 'system';
	readonly cause: 'schedule';
	readonly key: string | null;
	readonly at: Instant;
	readonly visitor?: true;
	readonly by?: TriggerBy;
};
/** The input declared by an automation. Sync controls are native operations, never authored starts. */
export type StartInput<A> = A extends AutomationName
	? AutomationSpecOf<A> extends { input: infer I }
		? AutomationInputOf<I, false>
		: { readonly [key: string]: never }
	: never;
/** The result declared by an automation. */
export type StartOutput<A> = A extends AutomationName ? OutputOf<AutomationSpecOf<A>> : never;
type JobName = {
	[A in AutomationName]: AutomationSpecOf<A> extends { mode: 'call' } ? never : A;
}[AutomationName];
/** Options for `ctx.schedule`: target instant (or local day/time/zone), deduplication key, conflict mode, and grain. */
export type ScheduleOptions<G extends string = Grain, T extends string = TimeOfDay> = {
	readonly at?: Instant | LocalTime<T>;
	/** May run up to this late so nearby timers share one wake of a sleeping database; exact when omitted. */
	readonly grain?: CheckGrain<G>;
} & (
	| { readonly key?: never; readonly conflict?: never }
	| { readonly key: string; readonly conflict?: 'replace' | 'earliest' | 'keep' }
);
/**
 * `ctx.schedule`: the one way server code schedules a run. Timers stage during the run and commit atomically on
 * success (dropped on failure or refusal); the run executes under its own automation's `policies`, never the caller's.
 * Due at once when `at` is omitted; `at` takes a branded `Instant` or `{ day: PlainDate, time?, zone? }`. With `key`,
 * the key is local to the target automation. `replace` replaces the whole request, `keep` preserves it, and
 * `earliest` keeps the request with the earliest effective deadline (first wins ties). A run's first schedule of its own
 * automation continues it and is never a chain level; started again more than 30 times a minute it is held back a minute
 * and administrators are told. Any other schedule starts a child one level deeper, at most 8 deep.
 * @example
 * yield* ctx.schedule('invoice_remind', { invoice: row.id }, {
 * 	at: row.due_at,
 * 	key: `invoice:${row.id}`,
 * 	conflict: 'earliest',
 * 	grain: '5min'
 * });
 */
export interface Schedule {
	<const A extends string, const G extends string = Grain, const T extends string = TimeOfDay>(
		automation: Is<A, JobName>,
		input: Given<StartInput<A>>,
		options?: ScheduleOptions<G, T>
	): Eff<void>;
}
/**
 * `ctx.unschedule`: stages cancellation of an unstarted schedule. `cancelled` reports a match at the time of the
 * request. A refusal, failure, intervening claim or replacement leaves the persisted schedule alone.
 * @example
 * yield* ctx.unschedule('invoice_remind', `invoice:${row.id}`);
 */
export interface Unschedule {
	<const A extends string>(
		automation: Is<A, JobName>,
		key: string
	): Eff<{ readonly cancelled: boolean }>;
}

// ── notices: one shape for `ctx.notify` ──
/**
 * Whom a notice goes to: a team's members, one member, or a policy's holders. A model effect's team or policy notice
 * never reaches the writer whose write ran it: no one is told about their own change. `{ user }` reaches whomever it
 * names, the writer included: name them to tell them on purpose. An automation's notices are its results and reach
 * everyone they name, the person who started it included.
 */
export type Recipient =
	{ team: Id<'sys_team'> } | { user: Id<'sys_user'> } | { policy: PolicyName };
/**
 * A file a notice carries: a stored file, bytes the run holds (`ctx.convert.record`'s answer, kept by the delivery until
 * sent), or a document converted at delivery (after the commit, retried with the delivery) from Markdown or HTML to a
 * target `+workspace.ts` declares under `convert.to`. Delivered to the in-app inbox and `via` channels (not
 * transactional notification emails).
 */
export type NoticeAttachment =
	FileRef | TransientFile | { document: ConvertSource; to: ConvertTarget; name: string };
type ConversationDefinition = {
	[D in IntegrationName]: [ConversationOf<D>] extends [never] ? never : D;
}[IntegrationName];
/**
 * Where a notice points: a record sheet (`{ model, id }`), a workspace path (`{ path: '/app/...' }`),
 * or an external `http(s)://` URL (`{ url }`). Optional `label` customizes the CTA text in the inbox and email;
 * WhatsApp, SMS, chat and plain-text email embed the resolved URL inline.
 */
export type NoticeLink = (RecordRef | { readonly path: string } | { readonly url: string }) & {
	readonly label?: NoticeMsg;
};
/**
 * One notice passed to `ctx.notify`.
 *
 * Every notice lands in each recipient's in-app inbox (`sys_notification`), live stream and web/APNs push
 * (`fuselage.push`). The call decides every other channel in `via`:
 *
 * - `'email'`: transactional email (`fuselage.mail`) through the host's configured `mail` port to each active member with a
 *   deliverable non-placeholder `sys_user.email` (a direct link to `link`, no attachments, zero workspace configuration).
 * - an active workspace-owned conversation integration (`sys_integration` with `owner: null`, including envoy-paired
 *   accounts such as WhatsApp). Each resolves the recipient's handle on `sys_user` (`whatsapp` → `phone`, `telegram` →
 *   `telegram`, `slack` → `slack`, `discord` → `discord`, `email` → `email`); members without that handle are skipped
 *   on that channel, and replies on an envoy-paired channel continue on that envoy thread. Channels without auto-handles (such as
 * `wechat`) or external/group recipients use `ctx.send`. Host transactional SMS is reserved for sign-in and invitation
 * codes, not `ctx.notify`; send SMS notifications via an SMS `chat` integration or an `http` integration.
 *
 * Code decides wording, grouping and which events notify, and each recipient reads the notice in their own language.
 * Approvers already hear of approvals, and administrators of a failed automation, model effect, sync or connection.
 * @example
 * { title: 'notifications.review_job.title', description: msg('notifications.review_job.description', { name }),
 *   to: [{ team: project.review_team }],
 *   link: { model: 'projects', id: project.id }, via: ['email', hotline.id],
 *   attachments: [{ document: { html }, to: 'pdf', name: 'Brief.pdf' }], once: `review:${project.id}` }
 */
export type Notice = {
	/** Notice heading (plain key or `msg(key, values)` in multi-language workspaces; string or `msg(...)` in single-language). */
	title: NoticeMsg;
	/** Optional notice body (plain key or `msg(key, values)` in multi-language workspaces), shown in inbox, push, email and `via` channels. */
	description?: NoticeMsg;
	/** Target recipients: `{ user }`, `{ team }`, `{ policy }`. A model effect's team or policy notice leaves out the writer (`Recipient`). */
	to: readonly Recipient[];
	/**
	 * The channels beyond the inbox and push: `'email'` (the host's transactional mail) and active workspace-owned
	 * conversation instances (the `id` of a `sys_integration` row read by its `integration`, `owner: null`) that send
	 * the notice to each staff recipient's matching `sys_user` handle.
	 */
	via?: readonly ('email' | InstanceId<ConversationDefinition>)[];
	/** Optional files or render-at-delivery documents attached to the inbox notice and `via` channel sends. */
	attachments?: readonly NoticeAttachment[];
	/** Target opened in the workspace or browser (record sheet, workspace path, or external URL). */
	link?: NoticeLink;
	/** Deduplication key (scoped per recipient for inbox/email/push), so retried business work does not repeat notices. */
	once?: string;
};
/**
 * `ctx.notify`: queues notices, delivered after the current write commits; a notice never delays or fails the write.
 * Automations notify under their declared `policies`; model effects notify as the writer, after a committed write.
 * A model effect's team or policy recipient leaves out the writer (`Recipient`).
 *
 * Inbox notices fan out to live views and push subscriptions (`fuselage.push`); `via: ['email']` adds transactional email
 * (`fuselage.mail`, the host's `mail` transport). `messages` returns the `sys_message` ids queued for any `via` conversation
 * instances (queue admission, as `ctx.send`'s).
 * @example
 * update: { effect: function* (changes, ctx) {
 * 	yield* ctx.notify(changes.map(({ after }) => ({
 * 		title: msg('notifications.project_moved.title', { project: after.name }), to: [{ team: after.review_team }],
 * 		link: { model: 'projects', id: after.id }, once: `project-moved:${after.id}` })));
 * } }
 */
export type Notify = (
	notice: Notice | readonly Notice[]
) => Eff<{ readonly messages: readonly Id<'sys_message'>[] }>;

// ── facility errors ──
/** What a facility call fails with. */
type Failure = FacilityFailure | UnavailableFailure;
export type Call<A extends unknown[], R> = {
	(...args: A): Eff<R, Failure>;
};
type Out<O> = O & Checked<InputKind, O, Exact<O, ValidInput<O>>>;

// ── browser: a run's own tab, closed when the run's scope ends ──
/**
 * `ctx.browser` (automations, model effects and Norbius's scripts; the host must provide the facility): the run's own browser tab. Use
 * `ctx.web.read` for page text that needs no interaction. It has no person's cookies: each automation has a browser of its own
 * (`BROWSER_RUN_PROFILE`), whose sign-ins are kept, sealed, from one run to the next; a run's tab closes when the run ends.
 * `navigate` opens an http(s) URL; `snapshot`, `act` and `evaluate` read and act on it; `close` closes it now.
 * `download` keeps the media file at a URL (an image, audio, video, a PDF, or a CAD model or drawing, at most 100 MiB,
 * judged by its bytes) as a stored file owned by `for`: it streams into the store, so no bytes reach the run, and it
 * uses the tab's sign-ins only where the site needs them. Fails `invalid` for anything else.
 */
export type Browser = {
	navigate: Call<[url: string, options?: { readonly find?: string }], BrowserSnapshot>;
	snapshot: Call<[options?: { readonly find?: string; readonly from?: number }], BrowserSnapshot>;
	act: Call<[steps: readonly BrowserStep[]], BrowserSnapshot>;
	evaluate: Call<[expression: string], Json>;
	download: Call<[url: string, options: { readonly for: FileOwner }], FileRef>;
	close: Call<[], void>;
};
/** A message whose attachments may also be bytes the run holds (`ctx.convert.record`'s answer). */
type Attaching<P> = P extends { attachments?: readonly FileRef[] }
	? Omit<P, 'attachments'> & { attachments?: readonly (FileRef | TransientFile)[] }
	: P;
/** Those of `D` that carry no conversation. */
type Silent<D> = D extends unknown ? ([ConversationOf<D>] extends [never] ? D : never) : never;
type SendPayload<N> = [Silent<IntegrationOf<N>>] extends [never]
	? IsUnion<ConversationOf<IntegrationOf<N>>> extends true
		? 'error: send names connections of one kind, chat or email'
		: Attaching<SendInput<IntegrationOf<N>>>
	: 'error: this integration carries no conversation; send goes through a conversation instance';
/**
 * `ctx.send` (automations and model effects; a sync `write` sends through its own instance): queues a message through
 * one conversation instance (the outbox delivers it after the run's write commits); a target that may be a chat or a
 * mailbox is a type error, and a member's personal instance refuses at run time. The returned `sys_message` id is queue admission, not
 * provider acceptance: keep it on the business record. An unpaired account keeps the message queued without spending
 * attempts, and pairing releases the queue, after a host restart too; order holds per account and conversation. Read
 * the message's status and `sent_at` under an explicit query grant before recording delivery or a Sent timestamp. A
 * provider timeout leaves the send `uncertain`; it is repeated only where the provider dedupes (`idempotent_sends`), and
 * a retried run may repeat its committed sends. A confirmed send joins the conversation, so a reply continues it. The
 * payload is `SendInput<'<integration>'>` of the instance's definition.
 * @example
 * const { rows: [desk] } = yield* ctx.query.sys_integration({ name: 'default', where: { integration: { eq: 'whatsapp' }, state: { eq: 'connected' } } });
 * if (desk !== undefined) yield* ctx.send(desk.id, { to: manager_phone, text: summary });
 */
export type Send = <const N extends string>(
	to: Is<N, InstanceId>,
	payload: SendPayload<N>
) => Eff<Id<'sys_message'>>;
type RequestPayload<N, O> =
	IsUnion<N> extends true
		? 'error: request names one connection'
		: [RequestOf<IntegrationOf<N>, O>] extends [never]
			? 'error: this integration takes no request'
			: RequestOf<IntegrationOf<N>, O>;
/**
 * `ctx.request` (automations, model effects and Norbius's scripts; a remote sync or pairing test requests through its own instance): a live
 * request through one `http`, `sqlserver` or `mcp` instance: an HTTP op (its path under the definition's base URL), a
 * structured database program or one of an MCP server's tools, with the credential host-side; it fails with a
 * `FacilityFailure`, or `Unavailable` while the instance is unpaired. Decode the provider's answer once. A later write of
 * a row read before the request carries that row's observed revision to its write. The op is
 * `RequestOf<'<integration>'>` of the instance's definition, which the row's own type names. In a run,
 * an MCP server is one on the workspace's account whose settings name one of the run's policies, and a tool of it that
 * asks a person first is refused: an administrator allows it on the connection.
 * @example
 * const { rows: [notes] } = yield* ctx.query.sys_integration({ name: 'default', where: { integration: { eq: 'mcp' }, name: { eq: 'Notes' } } });
 * if (notes?.state === 'connected') yield* ctx.request(notes.id, { tool: 'search', input: { query: 'minutes' } });
 */
export interface Request {
	<const N extends string, const O extends InputKind = { kind: 'json' }>(
		to: Is<N, InstanceId>,
		op: RequestPayload<N, O>
	): Eff<RequestResult<IntegrationOf<N>, O>, Failure>;
}
/**
 * `ctx.logs` (automations and model effects): the log of a connection this run's policies may update, newest first, by its
 * id or its name: what it read, sent and failed at, and who changed it. Any other fails (`ReadFailed`).
 * @example
 * const { rows } = yield* ctx.logs.list({ connection: kingdee.id, level: 'error', limit: 5 });
 */
export type RunLogs = {
	list(
		read: LogsRead & { readonly connection: string }
	): Eff<{ readonly rows: readonly LogLine[]; readonly next: string | null }, ReadFailed>;
};
/** `ctx.web` (automations, model effects and Norbius's scripts): reads a public page's text; refuses private, loopback and link-local addresses. */
export type Web = { read: Call<[url: string, options?: { raw?: boolean }], WebPage> };

// ── files: handles by default, bytes only on request ──
/** A file reference with its size in bytes and SHA-256. */
type FileMeta = FileRef & { readonly bytes: number; readonly sha256: string };
/**
 * What `ctx.files.image` reads from an image: format, size, SHA-256, the PDQ perceptual hash and EXIF (time taken, GPS, camera).
 */
export type ImageFacts = {
	readonly format: string;
	readonly width: number;
	readonly height: number;
	readonly sha256: string;
	readonly pdq: string;
	readonly exif: {
		readonly taken_at?: Instant;
		readonly gps?: Point;
		readonly software?: string;
		readonly make?: string;
		readonly model?: string;
	};
};
type FileFieldOf<C> = {
	[P in keyof Columns<C> & string]: Columns<C>[P] extends { kind: 'file' } ? P : never;
}[keyof Columns<C> & string];
/** Where a stored file belongs: a model's file field, or an automation's run (collected with it). */
type FileOwner = { [C in ModelName]: `${C}.${FileFieldOf<C>}` }[ModelName] | AutomationName;
/**
 * `ctx.files` (automations, model effects and Norbius's scripts; file sync bodies get `get`, exports `image` too): stored files by
 * reference, bytes only on request. A page uploads with `upload` and links with `file_url`.
 */
export type Files = {
	meta: Call<[ref: FileRef], FileMeta>;
	/** At most `max` bytes (default and ceiling 4MiB). */
	get: Call<[ref: FileRef, options?: { max?: Size }], Uint8Array>;
	url: Call<[ref: FileRef], string>;
	image: Call<[ref: FileRef], ImageFacts> &
		Call<[ref: FileRef, derive: { jpeg: { max_edge: number } }], FileRef>;
	put: Call<[bytes: Uint8Array, options: { name: string; mime: string; for: FileOwner }], FileRef>;
};

// ── convert: markdown or HTML to a document the workspace declares (`workspace({ convert: { to } })`) ──
/**
 * What each conversion target takes beyond `to` and `name`: a `reference` document styles a Word, PowerPoint or
 * OpenDocument output (its fonts, headers, footers and page setup, as pandoc's reference-doc); a PDF sets its paper.
 */
type ConvertTargets = {
	pdf: PreviewPdfOptions;
	docx: { reference?: FileRef | FileText };
	pptx: { reference?: FileRef | FileText };
	odt: { reference?: FileRef | FileText };
	epub: {};
	html: {};
};
/** A document format the converter can produce (`ctx.convert.document`, notice attachments, file exports). */
export type ConvertTarget = keyof ConvertTargets;
/**
 * A file's bytes held by the run for one delivery, never stored as a record's file: `ctx.convert.record` answers one,
 * and `ctx.send` and `ctx.notify` attach it (the outbox keeps it until the message is sent).
 */
export type TransientFile = {
	readonly name: string;
	readonly mime: string;
	readonly bytes: Uint8Array;
};
/** `ctx.convert.record`'s options: a PDF (declared under `convert.to`), named `name` (default `<model>-<id>.pdf`). */
export type RecordRenderOptions = { to: Extract<DeclaredConvertTarget, 'pdf'>; name?: string };
/** A target, its file name and options. */
export type DocumentOptions<Target extends ConvertTarget = ConvertTarget> = {
	[T in Target]: { to: T; name: string } & ConvertTargets[T];
}[Target];
/** A declared target, its file name and options, and the owner of the stored output. */
export type ConvertOptions = DocumentOptions<DeclaredConvertTarget> & { for: FileOwner };
/** What a document is made of: Markdown, HTML, or a stored Office file, which its own program prints to PDF. */
export type DocumentSource = ConvertSource | { readonly file: Pick<FileText, 'id'> };
/**
 * `ctx.convert` (automations, model effects and Norbius's scripts; optional host capability): only the targets `+workspace.ts` declares
 * under `convert.to` type-check, and the host confirms at start that it serves them (a declared target it does not serve
 * is a check warning and fails `Unavailable` when used). The output is stored like `files.put`'s, owned by `for`; a page
 * downloads it with `file_url`. A page previews PDF bytes with `preview_pdf` instead; a notice attachment or a file
 * sync's document export converts at delivery or export.
 * @example
 * const quote = yield* ctx.convert.document({ html }, { to: 'pdf', name: 'Quote.pdf', for: 'make_quote' });
 */
export type Convert = {
	document: Call<[source: DocumentSource, options: ConvertOptions], FileRef>;
	/**
	 * Prints a record as the shell shows it (its `+representation.svelte`, else the generated view, with print CSS), read
	 * as this run's identity (the automation's policies, an effect's writer) in the workspace's locale and zone, by the
	 * host's browser (optional host capability). It sees every write this run committed before it. The bytes are not
	 * stored: attach them to `ctx.send` or `ctx.notify`. A record the identity cannot read fails `invalid`.
	 */
	record: Call<[model: ModelName, id: string, options: RecordRenderOptions], TransientFile>;
	/**
	 * Reads a stored file (optional host capability: Norbital Convert): a document as sanitised HTML, one block element per
	 * line, and its index (audio also its diarised `transcript`); a spreadsheet or CSV as its `sheets`; a JSON file as
	 * `json`; an archive as the list of its files, one by `entry`. A format with no
	 * parser fails `unsupported`; a host without the ingest port, `Unavailable`. It reads through the same host port as the
	 * agent's `read_file`, never OCR, and shares its cache: the same bytes are parsed once.
	 */
	ingest: Call<[file: FileRef, options?: IngestOptions], Ingest>;
};
/**
 * How `ctx.convert.ingest` reads (a PDF's `pictures`, one `page` of it, or how audio is heard: one of them), and `for`,
 * which stores the images the HTML references (`<img src>` is the index's image name), owned like `files.put`'s output.
 */
export type IngestOptions = HostIngestOptions & { for?: FileOwner };
/**
 * A document ingest's index, derived from its HTML: 1-based lines, the `<section data-page>` and `data-slide` counts, the
 * outline (headings, then page, slide and speaker sections at level 7) with line ranges, the table count and image names.
 */
export const IngestIndexSchema = Schema.Struct({
	lines: Schema.Number,
	pages: Schema.Number,
	slides: Schema.Number,
	outline: Schema.Array(
		Schema.Struct({
			title: Schema.String,
			level: Schema.Number,
			from: Schema.Number,
			to: Schema.Number
		})
	),
	tables: Schema.Number,
	images: Schema.Array(Schema.String),
	/** The PDF pages read for their text that hold none. */
	no_text: Schema.Array(Schema.Number)
});
export type IngestIndex = typeof IngestIndexSchema.Type;
export const IngestSheetSchema = Schema.Struct({
	name: Schema.String,
	hidden: Schema.optionalKey(Schema.Boolean),
	columns: Schema.Array(Schema.String),
	rows: Schema.Array(
		Schema.Array(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]))
	),
	formulas: Schema.optionalKey(
		Schema.Array(Schema.Struct({ cell: Schema.String, formula: Schema.String }))
	),
	merges: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				row: Schema.Number,
				col: Schema.Number,
				rows: Schema.Number,
				cols: Schema.Number
			})
		)
	),
	images: Schema.optionalKey(
		Schema.Array(Schema.Struct({ name: Schema.String, row: Schema.Number, col: Schema.Number }))
	)
});
/**
 * One sheet of a spreadsheet, or a CSV as one sheet. `columns` are the first row's names when it is distinct text (it
 * then leaves `rows`), else `A`, `B`, …. A date is its ISO text, an empty cell `null`, a formula its last value, with the
 * expression in `formulas` by its cell (`C7`). `merges` and `images` count rows and columns from 0, as `rows` does.
 */
export type IngestSheet = typeof IngestSheetSchema.Type;
/** One stretch of speech: its speaker (`S1`, `S2`, … across the whole file), start and end in seconds, and the words. */
export type TranscriptSegment = {
	readonly speaker: string;
	readonly start: number;
	readonly end: number;
	readonly text: string;
};
/** An audio ingest's transcript, read from its speaker sections: its length (the last end), speakers and segments. */
export type Transcript = {
	readonly duration_ms: number;
	readonly speakers: readonly string[];
	readonly segments: readonly TranscriptSegment[];
};
/**
 * `ctx.convert.ingest`'s answer; `images` only when `for` stored them. A `document` is HTML with its index (audio adds
 * its `transcript`), a spreadsheet or CSV its `sheets`, and a JSON file its own value.
 */
export type Ingest =
	| {
			readonly kind: 'document';
			readonly html: string;
			readonly index: IngestIndex;
			readonly images?: readonly FileRef[];
			readonly transcript?: Transcript;
	  }
	| {
			readonly kind: 'sheets';
			readonly sheets: readonly IngestSheet[];
			readonly images?: readonly FileRef[];
	  }
	| { readonly kind: 'json'; readonly json: Json; readonly images?: readonly FileRef[] };

// ── ai, geo ──
/**
 * Structured or text inference over System 2. Callers explicitly choose `mode`:
 * - `mode: 'single'`: single-shot fast path using native `response_format: json_schema` (or plain text). No `tools`,
 *   no `initial` draft, no `steps`, and at most 16 files.
 * - `mode: 'multi'`: multi-turn tool loop using confined read-only `run_js` (or direct read-only tools) plus
 *   `submit` / `refuse`. Supports read-only `tools`, `initial` drafts, `steps`, and >16 batched files.
 * A submission that does not match `output` or `rules` comes back with its problems and the model goes on until one matches.
 * In `mode: 'multi'`, when the request cannot be fulfilled as asked, the model may call `refuse({ message })` to fail
 * the call `invalid` immediately with that message instead of guessing.
 */
type InferBase = {
	model?: AiModelClass;
	system?: string;
	prompt: string;
	/**
	 * Files the model reads: an image as itself, text as text, any other as `ctx.convert.ingest` reads it (a document's text
	 * with its pictures, a workbook's rows, a recording's words). One that cannot be read says so to the model.
	 */
	files?: readonly FileRef[];
	/**
	 * Names this inference's transcript: an administrator reads it in the agent panel, read-only, as
	 * `<automation> · <label>` (e.g. `MY · contribution`).
	 */
	label?: string;
};
type InferRules = {
	/**
	 * CEL over `output`'s top-level fields that every submission must also hold, with what to tell the model when one does
	 * not; checked at `submit` and again when the budget is spent, where a draft still breaking one fails the call `invalid`
	 * with its message. This is how an automation makes an unfinished review fail instead of returning its `initial` draft
	 * unchanged: e.g. a `coverage` list whose items start `status: 'pending'`, with
	 * `{ expression: "coverage.all(c, c.status != 'pending')", message: 'every coverage item is reviewed' }`.
	 */
	rules?: readonly { readonly expression: string; readonly message: string }[];
};
type InferStructured<O> = [O] extends [{ readonly kind: 'text'; readonly many?: never }]
	? false
	: true;
type InferModeBranch<Tools, Structured extends boolean> =
	| {
			/** Single-shot fast path: native `response_format: json_schema` (or plain text), no tools, no `initial` draft, at most 16 files and 20 MiB. */
			mode: 'single';
			initial?: never;
			steps?: never;
			tools?: never;
	  }
	| ({
			/** Multi-turn tool loop: read-only tools / `run_js` / `initial` draft / batched files, finishing via `submit` or `refuse`. */
			mode: 'multi';
			/**
			 * The most model turns that may call tools, 1–1000 (default `40`), per batch of files. Once spent, or after 24 of the
			 * batch's 30 minutes, up to 3 final turns offer only `submit` / `refuse` (none for a text answer); without a valid
			 * answer the call fails `invalid`.
			 */
			steps?: number;
	  } & (Structured extends true ? { initial?: Json } : { initial?: never }) &
			(Tools extends true
				? {
						/**
						 * Read-only tools the model may invoke inside `run_js`: host tools the automation's policies name (host tools must
						 * declare `read_only: true`), and `'read'`, workspace records read as those policies (granted queries and row scopes
						 * as for `ctx.query`; a bounded page per call; batch up to 8).
						 * @example Three-way matching: check an invoice against its open PO and goods receipts before answering.
						 * ```ts
						 * const match = yield* ctx.ai.sys_2.infer({
						 *   mode: 'multi',
						 *   prompt: `Match invoice ${inv.number} from ${inv.supplier}: ${JSON.stringify(inv.lines)}. Read open purchase_orders
						 *     and goods_receipts for this supplier; compare quantities and unit prices line by line.`,
						 *   output: { kind: 'object', fields: { matched: { kind: 'bool' }, po: { kind: 'text', optional: true },
						 *     variances: { kind: 'text', many: true } } },
						 *   tools: ['read'],
						 *   steps: 6
						 * });
						 * ```
						 */
						tools?: readonly ('read' | HostToolName)[];
					}
				: {}));
type InferRequest<O, Tools> = InferBase & { output?: Out<O> } & (InferStructured<
		NoInfer<O>
	> extends true
		? InferRules
		: { rules?: never }) &
	InferModeBranch<Tools, InferStructured<NoInfer<O>>>;
/**
 * An `output` given as data rather than declared: a JSON Schema (draft 2020-12) for the structure and CEL `rules` for the
 * logic between its parts, each read over the schema's top-level properties (`has(a.x) ? !has(a.y) : true`). Every
 * submission must satisfy both (and the request's own `rules`); a broken rule comes back to the model with its message.
 * Any number of `files` are read, in batches, into the one answer (`mode: 'multi'`).
 */
type InferSchemaOutput = {
	readonly json_schema: Json;
	readonly rules?: readonly { readonly expression: string; readonly message: string }[];
};
type InferSchemaRequest<Tools> = InferBase &
	InferRules & {
		output: InferSchemaOutput;
	} & InferModeBranch<Tools, true>;
interface Infer<Tools> {
	(request: InferSchemaRequest<Tools>): Eff<Json, Failure>;
	<const O extends InputKind = { kind: 'text' }>(
		request: InferRequest<O, Tools>
	): Eff<ValueOf<O>, Failure>;
}
/** `Tools`: host tools exist only in an automation, which holds its policies; an effect has none. */
/**
 * A `sys_1` state: JSON evidence and resolved inline JPEG/PNG image parts. A stored `FileRef` is invalid;
 * resolve its authorized bytes or extracted text before deciding. Voice recordings use their transcript.
 */
type DecisionValue =
	| string
	| number
	| boolean
	| null
	| readonly DecisionValue[]
	| ({ readonly [key: string]: DecisionValue } & { readonly [brand]?: never });
/** Structured text used in questions and criteria; scalar numbers and booleans belong inside a container. */
export type DecisionEntry =
	| string
	| null
	| readonly DecisionValue[]
	| ({ readonly [key: string]: DecisionValue } & { readonly [brand]?: never });
/** Shared JSON or inline image evidence; never an unresolved stored file. */
export type DecisionState = Exclude<DecisionEntry, null>;
/** One typed question in the provider's shape: a noul's criteria say what true and false mean; score levels run lowest first. */
export type DecisionQuestion =
	| {
			readonly type: 'noul';
			readonly instructions?: DecisionEntry;
			readonly criteria?: { readonly true?: DecisionEntry; readonly false?: DecisionEntry } | null;
	  }
	| {
			readonly type: 'choice';
			readonly instructions?: DecisionEntry;
			readonly criteria: { readonly [option: string]: DecisionEntry };
	  }
	| {
			readonly type: 'score';
			readonly instructions?: DecisionEntry;
			readonly criteria: readonly DecisionEntry[];
	  };
/**
 * `ctx.ai.sys_1.decide`'s answers, each typed from its question literal: a choice's option key; a score's
 * continuous `score`, its most probable `level` (the level itself), and `probabilities`/`legend` keyed by level index.
 */
type DecisionAnswers<Q extends { readonly [id: string]: DecisionQuestion }> = {
	[K in keyof Q]: Q[K] extends { type: 'choice'; criteria: infer O }
		? {
				type: 'choice';
				choice: keyof O & string;
				confidence: number;
				probabilities: Record<keyof O & string, number>;
			}
		: Q[K] extends { type: 'score'; criteria: readonly (infer L)[] }
			? {
					type: 'score';
					score: number;
					level: L;
					confidence: number;
					probabilities: Record<`${number}`, number>;
					legend: Record<`${number}`, L>;
				}
			: { type: 'noul'; noul: number };
};
/**
 * `ctx.ai.sys_1.decide`: answers independent fixed-set questions over one shared `state` in a single bounded call
 * (3 s wall, fail-closed, no fallback). Use `sys_1` for lightweight classification, triage, routing, binary predicates,
 * and 1–10 ordinal scoring; use `ctx.ai.sys_2.infer` for structured drafting, recursive queries/ASTs, multi-step tool
 * use, or open-ended extraction.
 *
 * Each question is evaluated independently: a `choice` returns its winning option key and normalized probabilities, a
 * `score` returns its expected score, winning `level` (the criterion entry itself, mapped from the port's 0-based
 * index), probabilities and `legend`, and a `noul` returns the probability of true in `[0, 1]`. Inline PNG/JPEG
 * evidence goes in `state` as `{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,…' } }` (at most 16
 * images / 20 MiB); stored `FileRef`s and remote URLs are refused. Each call records one `ai.call`
 * (`category: 'decisions'`) and one `decision.made` trace, metered once.
 * @example
 * const { answers } = yield* ctx.ai.sys_1.decide({
 * 	state: { subject: ticket.subject, body: ticket.body },
 * 	questions: {
 * 		queue: {
 * 			type: 'choice',
 * 			instructions: 'Which team should handle this ticket?',
 * 			criteria: { billing: 'invoices, refunds, charges', support: 'product usage or bugs', sales: 'quotes or upgrades' }
 * 		},
 * 		urgent: {
 * 			type: 'noul',
 * 			instructions: 'Does this report a production outage or safety incident?',
 * 			criteria: { true: 'active outage or safety issue', false: 'routine request' }
 * 		},
 * 		severity: { type: 'score', instructions: 'Impact level', criteria: ['low', 'medium', 'high'] }
 * 	}
 * });
 * answers.queue.choice; // 'billing' | 'support' | 'sales'
 * answers.urgent.noul; // 0..1
 * answers.severity.level; // 'low' | 'medium' | 'high'
 */
interface Decide {
	<const Q extends { readonly [id: string]: DecisionQuestion }>(request: {
		state: DecisionState;
		questions: Q;
	}): Eff<{ answers: DecisionAnswers<Q>; cost_usd: number }, Failure>;
}
/**
 * `ctx.ai` (automations; a model effect gets it without host tools; a page starts an automation instead):
 * `sys_1` decides from text/images; `sys_2` is the LLM; `embed` takes text and files. A result is a proposal: a write
 * still runs through the caller's grants, checks and approvals, and a person confirms anything that changes money or
 * access. The host does not run an LLM itself; the provider is a declared integration with sealed credentials.
 */
export type Ai<Tools> = {
	sys_1: { decide: Decide };
	sys_2: {
		infer: Infer<Tools>;
		/**
		 * Starts a system agent on a task and answers at once with its conversation: the agent works on its own, as the
		 * system under this automation's `policies`, with no person attending. It reads and writes what those policies
		 * allow and is refused anything that needs a person's confirmation. Optional `files` (`readonly FileRef[]`) attaches
		 * stored workspace files to the task conversation for the system agent to read via `read_file`. Once per call site of a
		 * run. Only a queued run starts one; an administrator reads its conversation in the agent panel. Use `infer` when the
		 * run needs the answer.
		 * @example A weekly audit that files what it finds.
		 * ```ts
		 * yield* ctx.ai.sys_2.task({
		 *   description: 'Audit open purchase orders',
		 *   prompt: 'Read purchase_orders still open after 30 days. For each, create an audit_findings row saying why.'
		 * });
		 * ```
		 */
		task(request: {
			description: string;
			prompt: string;
			/**
			 * Optional worker key (e.g. `'intake'`). When a system agent for this key and policy set is already active,
			 * the prompt and files steer that running worker in place instead of spawning a parallel agent. Once idle,
			 * the next call starts a fresh conversation.
			 */
			key?: string;
			/** Stored workspace files attached to the task conversation for the system agent to read. */
			files?: readonly FileRef[];
		}): Eff<{ conversation: string }, Failure>;
	};
	/** `dimensions`: the length of the vector field it fills (the host asks the model for that length). */
	embed: Call<
		[
			inputs: readonly (string | FileRef)[],
			options?: { model?: EmbeddingModelName; dimensions?: number }
		],
		readonly Vector[]
	>;
};
/** `ctx.geo` (automations, model effects and Norbius's scripts): geocoding is optional; an absent provider fails the call with `Unavailable`. */
export type Geo = {
	search(query: string): Eff<readonly GeoHit[], Failure>;
	reverse(point: Point): Eff<GeoHit, Failure>;
};
