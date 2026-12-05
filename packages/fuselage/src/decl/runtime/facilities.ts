// What server code may cause beyond its own write: runs, notices, and the automation-only I/O
// facilities. Each answers an Effect; a facility fails with `FacilityFailure` or `Unavailable` (`../errors.ts`).
import { Schema } from 'effect';
import type { Actor } from '../access/actor.ts';
import type { Eff } from '../ctx.ts';
import type { OutputOf } from '../body.ts';
import type {
	BrowserSnapshot,
	BrowserStep,
	ConvertSource,
	FacilityFailure,
	GeoHit,
	PreviewPdfOptions,
	Unavailable as UnavailableFailure,
	WebPage
} from '@norbital-ai/host-api';
import type { Checked, Exact, InputKind, ValidInput, ValueOf } from '../fields.ts';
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
	FileRef,
	Id,
	Instant,
	Json,
	Point,
	RecordRef,
	RequestId,
	Size,
	Vector
} from '../values.ts';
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
/** A started run: its id and the automation it runs. */
export type RunHandle<A = AutomationName> = { readonly id: Id<'sys_run'>; readonly automation: A };
/** Where a run stands; `waiting`: at `ctx.wait`, holding no lane. */
export type RunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'stopped' | 'skipped';
/**
 * Why a run started; `effect`: a model's `effect` after a committed write; `wake`: a durable timer staged by
 * `ctx.wake`; `handoff`: an act that outlived the person-wait, held by its run.
 */
export type RunCause = 'cron' | 'effect' | 'event' | 'schedule' | 'wake' | 'start' | 'retry' | 'handoff';
/**
 * Who or what triggered an automation run (`sys_run.trigger`, `ctx.trigger`). It never grants authority: every run
 * executes as the reserved system identity holding its automation's `policies`. A `person` started it by hand (Run now,
 * the `start` callable, an envoy), `agent` set when Norbius started it in that conversation for them; else the `system`
 * did: a `cron`, a model `effect` after `verb` on `records`, an `event` (a committed `verb` on `model`'s `records` the
 * automation listens to), a `wake` from this automation's own `ctx.wake` timer, or a `schedule` from another run's code
 * (`by`, absent when a seed pack started the run).
 */
export type RunTrigger =
	| {
			readonly kind: 'person';
			readonly actor: Exclude<Actor, { kind: 'system' }>;
			readonly agent?: { readonly conversation: string };
	  }
	| { readonly kind: 'system'; readonly cause: 'cron' }
	| {
			readonly kind: 'system';
			readonly cause: 'effect';
			readonly model: ModelName;
			readonly verb: 'create' | 'update' | 'delete';
			readonly records: readonly string[];
	  }
	| EventTrigger
	| WakeTrigger
	| {
			readonly kind: 'system';
			readonly cause: 'schedule';
			readonly by?: { readonly automation: string } & ({ readonly run: Id<'sys_run'> } | { readonly invocation: string });
	  };
/**
 * A committed `verb` on `model`'s `records` that an automation listens to (`on: [{ model, verbs }]`); in a
 * listener's body it narrows per declared listener, its records typed as that model's ids. When a `batch` window
 * spans multiple models/verbs or exceeds `LIMITS.triggerRecords`, `overflow` is `true` and `records` is empty so
 * the run queries current state directly.
 */
export type EventTrigger<M extends string = ModelName, V extends 'create' | 'update' | 'delete' = 'create' | 'update' | 'delete'> = {
	readonly kind: 'system';
	readonly cause: 'event';
	readonly model: M;
	readonly verb: V;
	readonly records: readonly Id<M>[];
	readonly overflow?: true;
};
/** A run woken by its own `ctx.wake(at, options?)` timer (`key` is `null` for the default horizon cursor). */
export type WakeTrigger = {
	readonly kind: 'system';
	readonly cause: 'wake';
	readonly key: string | null;
	readonly scheduled_at: Instant;
};
/** A run's trigger as the run ledger shows it: a person by reference and display name. */
export type RunTriggerView =
	| Exclude<RunTrigger, { kind: 'person' }>
	| {
			readonly kind: 'person';
			readonly ref: string;
			readonly name: string | null;
			readonly agent?: true;
	  };
type RunRowBase = {
	readonly id: Id<'sys_run'>;
	readonly automation: string;
	readonly cause: RunCause;
	readonly trigger: RunTriggerView | null;
	readonly due_at: Instant;
	readonly progress: { readonly ratio: number | null; readonly text: string | null } | null;
	readonly attempt_count: number;
};
/** Structured failure detail recorded on a failed or stopped run. */
export type RunError =
	| {
			readonly code: 'conflict';
			readonly message?: string;
			readonly records: readonly {
				readonly model: string;
				readonly id: string;
				readonly fields: readonly string[];
			}[];
	  }
	| {
			readonly code: 'unknown';
			readonly message?: string;
			readonly invocation: string;
	  }
	| {
			readonly code: string;
			readonly message?: string;
			readonly field?: string;
			readonly row?: number;
			readonly rows?: readonly number[];
			readonly rule?: string;
			readonly data?: { readonly request_id: RequestId };
	  };
/**
 * A run as the run ledger shows it: cause and trigger, status, due and start time, progress, result
 * and error. `trigger` is null on an effect's or platform run.
 */
export type RunRow<O = unknown> =
	| (RunRowBase & {
			readonly status: 'queued' | 'skipped';
			readonly started: null;
			readonly result?: never;
			readonly error: null;
	  })
	| (RunRowBase & {
			readonly status: 'running' | 'waiting';
			readonly started: Instant;
			readonly result?: never;
			readonly error: null;
	  })
	| (RunRowBase & {
			readonly status: 'succeeded';
			readonly started: Instant | null;
			readonly result?: O;
			readonly error: null;
	  })
	| (RunRowBase & {
			readonly status: 'failed' | 'stopped';
			readonly started: Instant | null;
			readonly result?: never;
			readonly error: RunError;
	  });
/** The input declared by an automation. Sync controls are native operations, never authored starts. */
export type StartInput<A> = A extends AutomationName
	? AutomationSpecOf<A> extends { input: infer I }
		? AutomationInputOf<I, false>
		: { readonly [key: string]: never }
	: never;
/** The result declared by an automation. */
export type StartOutput<A> = A extends AutomationName ? OutputOf<AutomationSpecOf<A>> : never;
type JobName = { [A in AutomationName]: AutomationSpecOf<A> extends { mode: 'call' } ? never : A }[AutomationName];
/** Options for `ctx.schedule`: target instant, deduplication key, conflict resolution and timing precision. */
export type ScheduleOptions = {
	readonly at?: Instant | { readonly var: string };
	readonly key?: string;
	/** How to resolve an existing queued run with the same `key` (default `'replace'`). */
	readonly conflict?: 'replace' | 'earliest' | 'keep';
	/** `'exact'` fires at 1s resolution; `'bucket'` (default for distant schedules) rounds up to 5-minute host buckets. */
	readonly precision?: 'exact' | 'bucket';
};
/**
 * `ctx.schedule`: the one way server code starts a run. It queues a job automation after the current write commits
 * (automations and model effects); the run executes as its own automation's `policies`, never the caller's, and needs
 * no start grant (a person's start needs a policy's `capabilities.automations`, 30 starts per automation and starter a
 * minute). A run is one level deeper than its scheduler unless it is due at least 5 minutes ahead (a self-schedule then
 * keeps its depth); a write that would queue one past `LIMITS.writeDepth` (8) is refused. Follow its progress and
 * result in the run ledger (ui's `RunStatus`).
 * @example
 * yield* ctx.schedule('invoice_remind', { invoice: row.id }, {
 * 	at: row.due_at,
 * 	key: `invoice:${row.id}`,
 * 	conflict: 'earliest',
 * 	precision: 'exact'
 * });
 */
export interface Schedule {
	/**
	 * Due at once without `at`; `at` is an instant or a CEL time expression over `today` and `now`
	 * (`{ var: 'today + days(1)' }`); with `key`, a queued run under the same key is resolved by `conflict` (default `'replace'`).
	 */
	<const A extends string>(
		automation: Is<A, JobName>,
		input: StartInput<A>,
		options?: ScheduleOptions
	): Eff<RunHandle<A>>;
}
/**
 * `ctx.unschedule`: cancels a queued, unstarted run of `automation` identified by `key` (works for both `ctx.schedule`
 * keys and `ctx.wake` scoped keys). Already-running attempts are never aborted.
 * @example
 * yield* ctx.unschedule('invoice_remind', `invoice:${row.id}`);
 */
export interface Unschedule {
	<const A extends string>(automation: Is<A, JobName>, key: string): Eff<{ readonly cancelled: boolean }>;
}
/** An instant or CEL time expression (`{ var: 'now + minutes(10)' }`) passed to `ctx.wake`. */
export type WakeAt = Instant | { readonly var: string };
/** Options when cancelling a wakeup via `ctx.wake(null, options?)`. */
export type WakeCancelOptions = { readonly key?: string };
/** Options when staging a wakeup via `ctx.wake(at, options?)`: optional scope `key`, conflict mode and typed `input`. */
export type WakeOptions<I = { readonly [key: string]: never }> = {
	/** Omitted: this automation's single default horizon cursor. Provided: an independent keyed timer scoped to this automation. */
	readonly key?: string;
	/** Default `'replace'`. `'earliest'` keeps `min(existing.due_at, at)` so an earlier deadline is never pushed later. */
	readonly conflict?: 'replace' | 'earliest';
} & (keyof I extends never
	? { readonly input?: never }
	: {} extends I
		? { readonly input?: I }
		: { readonly input: I });
/**
 * `ctx.wake` (job automations only): stages an exact-precision wakeup timer (or cancellation when `at` is `null`) for
 * THIS automation, committed atomically inside the run's `succeeded` settlement transaction. If the run fails, refuses
 * or restarts mid-body, staged wakes are discarded; once settled, Postgres `sys_run` + `Deadlines` guarantee delivery
 * across restarts and cell hibernation with zero polling.
 *
 * Two patterns:
 * - **Horizon cursor** (omit `key`): maintain one self-replacing wakeup at the earliest upcoming deadline across records
 *   (`yield* ctx.wake(nextDue ?? null)`). Pass `null` when nothing remains so the workspace sleeps completely idle.
 * - **Keyed per-entity timers** (pass `key`): manage independent timers per record (`conflict: 'replace' | 'earliest'`),
 *   cancelling one with `yield* ctx.wake(null, { key })` (or from another run via `ctx.unschedule(automation, key)`).
 * @example
 * // Horizon cursor: process everything due, then wake at the single earliest future deadline (or clear to idle)
 * yield* ctx.wake(next.rows[0]?.due_at ?? null);
 *
 * // Keyed timer: arm or move one ticket's exact SLA deadline (never pushing an earlier deadline later)
 * yield* ctx.wake(ticket.sla_due_at, { key: `ticket:${ticket.id}`, input: { ticket: ticket.id }, conflict: 'earliest' });
 */
export interface Wake<I = { readonly [key: string]: never }> {
	(at: null, options?: WakeCancelOptions): Eff<void>;
	(
		at: WakeAt,
		...args: {} extends I ? [options?: WakeOptions<I>] : [options: WakeOptions<I>]
	): Eff<void>;
	(
		at: WakeAt | null,
		...args: {} extends I ? [options?: WakeOptions<I>] : [options: WakeOptions<I>]
	): Eff<void>;
}

// ── notices: one shape for `ctx.notify`, approval effects included ──
/** Whom a notice goes to: a team's members, one member, or a policy's holders. */
export type Recipient = { team: Id<'sys_team'> } | { user: Id<'sys_user'> } | { policy: PolicyName };
/**
 * A model effect's approval roles: the request's `'requester'` or the current step's `'approvers'` (teams and users),
 * resolved only in an approval event (`ctx.event.kind === 'approval'`). `'approvers'` resolves at delivery against
 * active staff, leaves out the requester, and sends nothing once the request has closed.
 */
export type ApprovalRecipient = 'requester' | 'approvers';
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
export type NoticeLink = (
	| RecordRef
	| { readonly path: string }
	| { readonly url: string }
) & { readonly label?: string };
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
 * Code decides wording, grouping and which events notify; approval inbox notices already exist.
 * @example
 * { title: 'New review job', description: `${name} is waiting on the board.`, to: [{ team: project.review_team }],
 *   link: { model: 'projects', id: project.id }, via: ['email', hotline.id],
 *   attachments: [{ document: { html }, to: 'pdf', name: 'Brief.pdf' }], once: `review:${project.id}` }
 */
export type Notice<To = Recipient> = {
	/** Plain text, stored and shown as written (also used in push and transactional email subjects); not a message key. */
	title: string;
	/** Optional plain text body, shown in the inbox, push notification, transactional email and `via` channels. */
	description?: string;
	/** Target recipients: `{ user }`, `{ team }`, `{ policy }` (and `'requester'` / `'approvers'` in approval effects). */
	to: readonly To[];
	/**
	 * The channels beyond the inbox and push: `'email'` (the host's transactional mail) and active workspace-owned
	 * conversation instances (runtime `sys_integration` rows with `owner: null`, wrapped with `instance_id`) that send
	 * the notice to each staff recipient's matching `sys_user` handle.
	 */
	via?: readonly ('email' | InstanceId<ConversationDefinition>)[];
	/** Optional files or render-at-delivery documents attached to the inbox notice and `via` channel sends. */
	attachments?: readonly NoticeAttachment[];
	/** Target opened in the workspace or browser (record sheet, workspace path, or external URL); defaults to the event's record. */
	link?: NoticeLink;
	/** Deduplication key (scoped per recipient for inbox/email/push), so retried business work does not repeat notices. */
	once?: string;
};
/**
 * `ctx.notify`: queues notices, delivered after the current write commits; a notice never delays or fails the write.
 * Automations notify under their declared `policies`; model effects notify as the writer, after a committed write or
 * approval move.
 *
 * Inbox notices fan out to live views and push subscriptions (`fuselage.push`); `via: ['email']` adds transactional email
 * (`fuselage.mail`, the host's `mail` transport). `messages` returns the `sys_message` ids queued for any `via` conversation
 * instances (queue admission, as `ctx.send`'s).
 * @example
 * update: { effect: function* (changes, ctx) {
 * 	if (ctx.event.kind !== 'write') return;
 * 	yield* ctx.notify(changes.map(({ after }) => ({ title: 'Project moved', to: [{ team: after.review_team }],
 * 		link: { model: 'projects', id: after.id }, once: `project-moved:${after.id}` })));
 * } }
 */
export type Notify<To = Recipient> = (
	notice: Notice<To> | readonly Notice<To>[]
) => Eff<{ readonly messages: readonly Id<'sys_message'>[] }>;

// ── facility errors ──
/** What a facility call fails with. */
type Failure = FacilityFailure | UnavailableFailure;
type Call<A extends unknown[], R> = {
	(...args: A): Eff<R, Failure>;
};
type Out<O> = O & Checked<InputKind, O, Exact<O, ValidInput<O>>>;

// ── browser: a run-scoped tab, closed when the run's scope ends ──
/**
 * `ctx.browser` (automations and model effects; the host must provide the facility): the run's own browser tab. Use
 * `ctx.web.read` for page text that needs no interaction. It has no person's cookies: its profile is
 * `BROWSER_RUN_PROFILE + run.id`, sealed under the tenant's browser key and closed when the run ends.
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
type SendPayload<N> =
	IsUnion<N> extends true
		? 'error: send names one connection'
		: [ConversationOf<IntegrationOf<N>>] extends [never]
			? 'error: this integration carries no conversation; send goes through a conversation instance'
			: Attaching<SendInput<IntegrationOf<N>>>;
/**
 * `ctx.send` (automations and model effects; a sync `write` sends through its own instance): queues a message through
 * one conversation instance (the outbox delivers it after the run's write commits); a union-typed target is a type
 * error, and a member's personal instance refuses at run time. The returned `sys_message` id is queue admission, not
 * provider acceptance: keep it on the business record. An unpaired account keeps the message queued without spending
 * attempts, and pairing releases the queue, after a host restart too; order holds per account and conversation. Read
 * the message's status and `sent_at` under an explicit output grant before recording delivery or a Sent timestamp. A
 * provider timeout leaves the send `uncertain`; it is repeated only where the provider dedupes (`idempotent_sends`), and
 * a retried run may repeat its committed sends. A confirmed send joins the conversation, so a reply continues it.
 * @example
 * yield* ctx.send(instance_id('whatsapp', account), { to: manager_phone, text: summary });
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
 * `ctx.request` (automations and model effects; a remote sync or pairing test requests through its own instance): a live
 * request through one `http` or `sqlserver` instance, an HTTP op (its path under the definition's base URL) or a
 * structured database program, with the credential host-side; it fails with a `FacilityFailure`, or `Unavailable`
 * while the instance is unpaired. Decode the provider's answer once. A later write of a row read before the request
 * carries that row's observed revision to `ctx.act`.
 */
export interface Request {
	<const N extends string, const O extends InputKind = { kind: 'json' }>(
		to: Is<N, InstanceId>,
		op: RequestPayload<N, O>
	): Eff<RequestResult<IntegrationOf<N>, O>, Failure>;
}
/** `ctx.web` (automations and model effects): reads a public page's text; refuses private, loopback and link-local addresses. */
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
 * `ctx.files` (automations and model effects; file sync bodies get `get`, exports `image` too): stored files by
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
	docx: { reference?: FileRef };
	pptx: { reference?: FileRef };
	odt: { reference?: FileRef };
	epub: {};
	html: {};
};
/** A document format the converter can produce (`ctx.convert.document`, notice attachments, file exports). */
export type ConvertTarget = keyof ConvertTargets;
/**
 * A file's bytes held by the run for one delivery, never stored as a record's file: `ctx.convert.record` answers one,
 * and `ctx.send` and `ctx.notify` attach it (the outbox keeps it until the message is sent).
 */
export type TransientFile = { readonly name: string; readonly mime: string; readonly bytes: Uint8Array };
/** `ctx.convert.record`'s options: a PDF (declared under `convert.to`), named `name` (default `<model>-<id>.pdf`). */
export type RecordRenderOptions = { to: Extract<DeclaredConvertTarget, 'pdf'>; name?: string };
/** A declared target, its file name and options, and the owner of the stored output. */
export type ConvertOptions = {
	[T in DeclaredConvertTarget]: { to: T; name: string; for: FileOwner } & ConvertTargets[T];
}[DeclaredConvertTarget];
/**
 * `ctx.convert` (automations and model effects; optional host capability): only the targets `+workspace.ts` declares
 * under `convert.to` type-check, and the host confirms at start that it serves them (a declared target it does not serve
 * is a check warning and fails `Unavailable` when used). The output is stored like `files.put`'s, owned by `for`; a page
 * downloads it with `file_url`. A page previews PDF bytes with `preview_pdf` instead; a notice attachment or a file
 * sync's document export converts at delivery or export.
 * @example
 * const quote = yield* ctx.convert.document({ html }, { to: 'pdf', name: 'Quote.pdf', for: 'make_quote' });
 */
export type Convert = {
	document: Call<[source: ConvertSource, options: ConvertOptions], FileRef>;
	/**
	 * Prints a record as the shell shows it (its `+representation.svelte`, else the generated view, with print CSS), read
	 * as this run's identity (the automation's policies, an effect's writer) in the workspace's locale and zone, by the
	 * host's browser (optional host capability). It sees every write this run committed before it. The bytes are not
	 * stored: attach them to `ctx.send` or `ctx.notify`. A record the identity cannot read fails `invalid`.
	 */
	record: Call<[model: ModelName, id: string, options: RecordRenderOptions], TransientFile>;
	/**
	 * Reads a stored file (optional host capability: Norbital Convert): a document as sanitised HTML, one block element per
	 * line, and its index (audio also its diarised `transcript`); a spreadsheet, CSV or JSON as `data`; an archive as the
	 * list of its files, one by `entry`. A format with no
	 * parser fails `unsupported`; a host without the ingest port, `Unavailable`. It reads through the same host port as the
	 * agent's `read_file`, never OCR, and shares its cache: the same bytes are parsed once.
	 */
	ingest: Call<[file: FileRef, options?: IngestOptions], Ingest>;
};
/**
 * How `ctx.convert.ingest` reads: `for` stores the images the HTML references (`<img src>` is the index's image name),
 * owned like `files.put`'s output. For audio, `diarize` tells speakers apart (default true), `language` a BCP 47 hint,
 * `speakers` how many there are when known, `prompt` context such as names and vocabulary.
 */
export type IngestOptions = {
	for?: FileOwner;
	/** False reads a PDF's text alone: a long document's pages and search, its images left in the file. */
	pictures?: boolean;
	/** That one page of a PDF as a picture: what a text read of a scan or a drawing leaves in the file. */
	page?: number;
	/**
	 * A locked PDF's or Office file's password (xlsx, xls, docx, doc, pptx, ppt): it opens this read and is never stored.
	 * Without it a locked file fails `<name> is password-protected`; a wrong one, `the password does not open <name>`.
	 */
	password?: string;
	/** A path inside an archive (zip, tar, tar.gz; on into one inside it): that file read as its own type; a folder lists its files. */
	entry?: string;
	diarize?: boolean;
	language?: string;
	speakers?: number;
	prompt?: string;
};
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
	/** The PDF pages read for their text that hold none, as ranges. */
	no_text: Schema.optionalKey(Schema.String)
});
export type IngestIndex = typeof IngestIndexSchema.Type;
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
 * its `transcript`); `data` (a spreadsheet, CSV, JSON) is `{ sheets: [{ name, columns, rows, hidden?, merges?, images? }] }`, or a
 * JSON file's own value.
 */
export type Ingest =
	| {
			readonly kind: 'document';
			readonly html: string;
			readonly index: IngestIndex;
			readonly images?: readonly FileRef[];
			readonly transcript?: Transcript;
	  }
	| { readonly kind: 'data'; readonly json: Json; readonly images?: readonly FileRef[] };

// ── ai, geo ──
/**
 * The model works in as many calls as it needs (continuing a cut answer, calling tools); each ends only after 60 s without a
 * token. A structured `output` is built by the model on a draft (`initial`, else empty) with `edit` (set, remove or append
 * at JSON Pointers whose segment for an item of a keyed list, `{ kind: 'object', many: true, key }`, is its key, not its index),
 * inspected with `read`, `find` and `diff` (changes since the start, keyed items matched by key), and handed in with
 * `submit`; a submission that does not match `output` or `rules` comes back with its problems and the model goes on until
 * one matches. When the request cannot be fulfilled as asked, the model may call `refuse({ message })` to fail the call
 * `invalid` immediately with that message instead of guessing.
 */
type InferRequest<O, Tools> = {
	model?: AiModelClass;
	system?: string;
	prompt: string;
	files?: readonly FileRef[];
	output?: Out<O>;
	initial?: Json;
	/**
	 * CEL over `output`'s top-level fields that every submission must also hold, with what to tell the model when one does
	 * not; checked at `submit` and again when the budget is spent, where a draft still breaking one fails the call `invalid`
	 * with its message. This is how an automation makes an unfinished review fail instead of returning its `initial` draft
	 * unchanged: e.g. a `coverage` list whose items start `status: 'pending'`, with
	 * `{ expression: "coverage.all(c, c.status != 'pending')", message: 'every coverage item is reviewed' }`.
	 */
	rules?: readonly { readonly expression: string; readonly message: string }[];
	/**
	 * The most model turns that may call tools (the draft tools included), 1–1000, per batch of files. Once spent, or
	 * after 24 of the batch's 30 minutes, one final turn offers no host tools and must answer; otherwise the call fails `invalid`. Absent: no step budget.
	 */
	steps?: number;
	/**
	 * Names this inference's transcript: an administrator reads it in the agent panel, read-only, as
	 * `<automation> · <label>` (e.g. `MY · contribution`).
	 */
	label?: string;
} & (Tools extends true
	? {
			/**
			 * Tools the model may call between `edit`s: host tools the automation's policies name, and `'read'`, workspace
			 * records read as those policies (granted outputs and row scopes as for `ctx.query`; a bounded page per call; batch up to 8).
			 * @example Three-way matching: check an invoice against its open PO and goods receipts before answering.
			 * ```ts
			 * const match = yield* ctx.ai.sys_2.infer({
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
	: {});
/**
 * An `output` given as data rather than declared: a JSON Schema (draft 2020-12) for the structure and CEL `rules` for the
 * logic between its parts, each read over the schema's top-level properties (`has(a.x) ? !has(a.y) : true`). Every
 * submission must satisfy both (and the request's own `rules`); a broken rule comes back to the model with its message.
 * There are no keyed lists: draft paths are plain JSON Pointers. Any number of `files` are read, in batches, into the one
 * answer.
 */
type InferSchemaOutput = {
	readonly json_schema: Json;
	readonly rules?: readonly { readonly expression: string; readonly message: string }[];
};
type InferSchemaRequest<Tools> = Omit<InferRequest<{ kind: 'text' }, Tools>, 'output'> & {
	output: InferSchemaOutput;
};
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
/** `ctx.geo` (automations and model effects): geocoding is optional; an absent provider fails the call with `Unavailable`. */
export type Geo = {
	search(query: string): Eff<readonly GeoHit[], Failure>;
	reverse(point: Point): Eff<GeoHit, Failure>;
};
