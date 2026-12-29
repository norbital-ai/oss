// The typed operations on a page context use the same names, rows and inputs as server code. A read is `query` (and
// `history` for one record's revisions), the same name and arguments as server code's `ctx.query`, answering a `Query<T>`: live where a
// component reads it, one read where it is awaited outside one, and an Effect to `yield*`. Writes, starts, uploads,
// conversions, approval decisions and the session are Effects failing with typed tags; `clock`, `file_url`,
// `t` and `actor` stay plain. Pages run Effects on the ui edge (`run`, `fork`, `attach` from `@norbital-ai/ui/effect`).
// A failure's `message` is written for the person: print `.error.message` as it is, in any of the page's languages.
import type { Effect } from 'effect';
import type { FileUrlOptions } from '@norbital-ai/store/kind';
import type { Actor } from '../decl/access/actor.ts';
import type { Given } from '../decl/fields.ts';
import type { AutomationName, IsUnion, PolicyName } from '../decl/names.ts';
import type { AutomationSpecOf } from '../decl/runtime/names.ts';
import type { StartOutput } from '../decl/runtime/facilities.ts';
import type { SyncControlInput } from '../decl/runtime/sync.ts';
import type {
	Committed,
	HistoryOptions,
	MessageKey,
	MessageValues,
	PendingApproval,
	QueryAnswer,
	Read,
	ReadBase,
	Revision,
	Running,
	Writer
} from '../decl/ctx.ts';
import type { ConvertSource, PreviewPdfOptions, Unavailable } from '@norbital-ai/host-api';
import type {
	ActConflict,
	ActRefused,
	ProtocolFailed,
	ReadFailed,
	Refusal
} from '../decl/errors.ts';
import type { ActUnknown } from '../decl/errors/act.ts';
import type { TransportFailed } from '../decl/errors/browser.ts';
import type {
	ModelName,
	FileField,
	FileSyncName,
	ReadSyncName,
	Is,
	ReadableName,
	RowTranslations
} from '../decl/names.ts';
import type { StartInput } from '../decl/runtime/facilities.ts';
import type { FileRef, Id, Instant, Json, PlainDate, RequestId } from '../decl/values.ts';
import type { ApprovalDecided, ApprovalView } from '../protocol/approval-view.ts';
import type { PermissionScope, RecordPermissions } from '../protocol/record-contracts.ts';
import type { WireRead } from '../protocol/wire.ts';

/**
 * A page's read (`ctx.query`, `ctx.history`). Bind the handle once in `<script>` (or `$derived` when its inputs
 * are reactive) and read `.current`, `.loading` and `.error` in markup. It subscribes on the first reactive read,
 * unsubscribes 30 s after its last reader is destroyed, and shares one subscription across identical reads.
 * Do not call `ctx.query.<model>(...)` / `ctx.history(...)` inline inside `{#await ...}`, `{...}`, or `{@const ...}` markup
 * (each reactive pass allocates a new handle); in an async event handler outside reactivity, `await ctx.query.<model>(...)`
 * performs a one-shot read. It is also an Effect, so it `yield*`s in a page's Effect code. `read` is its wire form.
 */
export interface Query<out T>
	extends Effect.Effect<T, ReadFailed | TransportFailed>, PromiseLike<T> {
	/** Last good answer, including a retained value after a failure. */
	readonly current: T | undefined;
	/** `true` until this handle's first answer or failure, then `false` for good; a read the server render seeded starts `false`. */
	readonly loading: boolean;
	/** The read's failure, if the latest answer failed; its `message` is ready to show, in the viewer's language. */
	readonly error: ReadFailed | TransportFailed | undefined;
	readonly read: WireRead;
}
/**
 * A read's row permissions, as they arrive after its rows: `orders.permissions.rows.orders?.[row.id]?.update.allowed`.
 * A row whose permissions are still on their way has none; the act rechecks every one.
 */
export type ReadPermissions = {
	readonly rows: RecordPermissions;
	/** Why the latest rows could not be judged; the next change of the rows judges them again. */
	readonly error: ReadFailed | TransportFailed | undefined;
};
/** A live read whose rows' permissions come with it (`{ permissions }`). Awaited, it answers its rows alone. */
export interface PermittedQuery<out T> extends Query<T> {
	readonly permissions: ReadPermissions;
}
/**
 * A decision on a held write: committed output, a held approval proposal, or `running` (it outlived the person-wait
 * and continues as a run, followed with ui's `RunStatus`) succeeds; refusal, conflict and uncertain settlement are typed
 * failures, each `message` ready to show in the viewer's language.
 */
type PageDecision<O> = Effect.Effect<
	Committed<O> | PendingApproval | Running,
	ActRefused | ActConflict | ActUnknown | ProtocolFailed
>;
/**
 * Admission of queued runs: succeeds with the committed queue receipt; a refusal (a missing start grant, the start
 * quota), a conflict and an unconfirmed admission are typed failures, as every page write's (ui's `ActFailure`). ui's
 * `RunStatus` follows execution and its declared result.
 */
type PageRun<A extends string = string> = Effect.Effect<
	Committed<{
		readonly id: Id<'sys_run'>;
		readonly ids: readonly Id<'sys_run'>[];
		readonly automation: A;
	}>,
	ActRefused | ActConflict | ActUnknown | ProtocolFailed
> & {
	readonly mode: 'job';
	/** The first run's id; `ids` holds every run's, one per input. */
	readonly id: Id<'sys_run'>;
	readonly ids: readonly Id<'sys_run'>[];
	readonly automation: A;
};
/** A page operation with its own typed failure channel, executed by the mounted UI runtime through `run`, `fork` or `attach`. */
export type PageCall<A, E> = Effect.Effect<A, E>;
/** The page's clock: today in the workspace zone and the instant. */
type PageClock = { readonly today: PlainDate; readonly now: Instant };

type UploadField = {
	[C in ModelName]: `${C}.${FileField<C>}` | `${C}.$import.${FileSyncName<C>}`;
}[ModelName];
/** An automation's `file` inputs, uploaded before the start that names them (`<automation>.$input.<input>`). */
type InputUploadField = {
	[A in AutomationName]: AutomationSpecOf<A> extends { input: infer I }
		? `${A}.$input.${{ [K in keyof I]: I[K] extends { kind: 'file' } ? K & string : never }[keyof I]}`
		: never;
}[AutomationName];
/** The approval requests a page lists: open ones unless `all`, by model, records or request ids. */
type ApprovalFilter = {
	model?: ModelName;
	records?: readonly string[];
	ids?: readonly RequestId[];
	all?: boolean;
	/** The newest so many, 1 to 200 (200). */
	limit?: number;
};

/** One model's reads on a page: `ctx.query.orders({ name: 'list', where: { … }, limit: 100 })`. */
export interface PageModelQuery<C extends string> {
	/**
	 * A read of one of the model's declared queries, as server code's `ctx.query`: the name fixes the row's fields and
	 * joins, `omit` drops what this read does without; live by every row it read, joined ones included.
	 * Bind the handle once in `<script>`. Use `$derived` if its inputs change. Read `orders.loading`, `orders.current`
	 * and `orders.error` in markup: the first load, the last good answer and the latest answer's failure.
	 * Avoid calling it inline inside `{#await …}` or markup expressions. Awaiting inside an async event handler reads once.
	 * @returns A Query whose `error` marks `current` as an answer retained from before a failure.
	 * @see Query
	 * @example
	 * const orders = $derived(ctx.query.orders({
	 * 	name: 'list', where: { status: { eq: 'issued' } }, order_by: { due_on: 'asc' }, limit: 100
	 * }));
	 * // orders.current?.rows[0]?.number
	 */
	<const R extends ReadBase<C>>(read: Read<C, R>): Query<QueryAnswer<C, R>>;
	/**
	 * The same read with each row's field and operation permissions, live with it: what the viewer may change,
	 * delete or propose. They follow the rows on the same stream, so the rows never wait on them.
	 * @param options.permissions `true` for the rows as records; `{ parent }` for child rows edited through their parent.
	 * @example
	 * const orders = ctx.query.orders({ name: 'list', limit: 50 }, { permissions: true });
	 * const may = (id: string) => orders.permissions.rows.orders?.[id]?.delete.allowed === true;
	 */
	<const R extends ReadBase<C>>(
		read: Read<C, R>,
		options: { readonly permissions: PermissionScope }
	): PermittedQuery<QueryAnswer<C, R>>;
}

/**
 * The typed members of a page context; a page reads and writes as its viewer, so rows are caller rows. Its writes (`Writer`) may
 * also answer `running`, and fail `ProtocolFailed`.
 */
export interface PageFuselage extends Writer<Running, ProtocolFailed> {
	/** Re-reads mounted queries and waits until each subscriber has its answer. */
	refresh(): Effect.Effect<void, ReadFailed | TransportFailed>;
	/**
	 * Reads by model and query name: the name fixes the rows' fields and joins. Reads started together travel as one.
	 * @returns A live `Query` of the answer: `{ rows, next, total }`, or the totals an `aggregate` asks for.
	 * @see PageModelQuery
	 * @example
	 * const orders = ctx.query.orders({ name: 'list', where: { status: { eq: 'issued' } }, limit: 100 });
	 */
	readonly query: { readonly [C in ReadableName]: PageModelQuery<C> };
	/** A record's revisions, oldest first, up to an instant, a revision or just before an approval request. */
	history<C extends string>(
		model: Is<C, ReadableName>,
		id: NoInfer<Given<Id<C>>>,
		options?: HistoryOptions<C>
	): Query<readonly Revision[]>;
	/**
	 * The page's clock. With a unit, reactive: `today` and `now` change at each minute, hour or day boundary in the
	 * workspace zone, ticking only while the page is visible. Without one, a fixed snapshot taken when the page opened.
	 */
	clock(unit?: 'minute' | 'hour' | 'day'): PageClock;
	/** Whether deleting these records would commit, be held for approval or be refused, in one read. */
	delete_verdict<C extends string>(
		model: Is<C, ReadableName>,
		ids: readonly NoInfer<Given<Id<C>>>[]
	): PageCall<'allow' | 'approve' | 'refuse', TransportFailed | ProtocolFailed>;
	/**
	 * Starts an automation as the viewer (their policy's `capabilities.automations`). A `call` is the page RPC, the one
	 * request/response path to server code: it runs in this request and answers its declared output. A job queues one
	 * run per input, with `id`/`ids` available before admission settles so native controls can follow them; yielding it
	 * confirms queue admission, not completed execution. A job batch needs at least one input. Every failure is typed:
	 * recover a refusal with `Effect.catchTag('ActRefused', …)`; a call that failed on the server is `ActUnknown`, as what
	 * its body wrote before that stands. A public page's visitor makes only the calls its public policies name, each
	 * counted against its `act` limit; any other start is refused `forbidden`.
	 */
	run<
		const A extends string,
		const Batch extends readonly Given<StartInput<NoInfer<A>>>[] = readonly Given<StartInput<A>>[]
	>(
		automation: Is<A, AutomationName>,
		input:
			| NoInfer<Given<StartInput<A>>>
			| (AutomationSpecOf<A> extends { mode: 'call' }
					? never
					: Batch & (Batch extends readonly [] ? never : unknown))
	): AutomationSpecOf<A> extends { mode: 'call' }
		? PageCall<StartOutput<A>, ActRefused | ActConflict | ActUnknown | ProtocolFailed> & {
				readonly mode: 'call';
				readonly automation: A;
			}
		: PageRun<A>;
	/**
	 * Native sync controls: the run is `<model>.sync.<name>` in the run ledger, and its id follows progress and the exported
	 * file. Grants as `SyncControlInput`.
	 * @example
	 * ctx.sync_control('work_logs', 'work_sheet', { mode: 'import', file, context: { company } });
	 */
	sync_control<const M extends string, const S extends string>(
		model: Is<M, ModelName>,
		sync: Is<S, FileSyncName<M> | ReadSyncName<M>>,
		input: NoInfer<SyncControlInput<M, S>>
	): PageRun<`${M}.sync.${S}`>;
	/**
	 * Stores a file for a model's file field, a file sync's import (`<model>.$import.<sync>`) or an automation's `file`
	 * input (`<automation>.$input.<input>`, then pass the answered `FileRef` in the start); `accept` and `max` are checked
	 * before bytes are stored; a refusal is `ActRefused`. Identical content, name and media type uploaded by the same
	 * actor to the same destination reuse one `FileRef`; changed content remains a distinct file.
	 */
	upload(
		file: Blob & { name?: string },
		field: UploadField | InputUploadField
	): PageCall<FileRef, ActRefused | TransportFailed>;
	/**
	 * Renders a PDF for this page and returns its bytes without storing a file or a conversion job, for content the
	 * viewer already has; limited by the policy's `convert` rate (default `30/min`). A stored document comes from an
	 * automation's `ctx.convert.document`.
	 */
	preview_pdf(
		source: ConvertSource,
		options?: PreviewPdfOptions
	): PageCall<Uint8Array, ActRefused | TransportFailed | Unavailable>;
	/**
	 * The URL a page shows or downloads a stored file from: the original, or with `{ preview: 64 | 512 | 1024 }` an image
	 * preview of that maximum edge. Reading it still needs the file's record or conversation authority; a public page's
	 * URL keeps its app or kiosk scope.
	 */
	file_url(ref: Pick<FileRef, 'id'>, options?: FileUrlOptions): string;
	/**
	 * A stored file's bytes: the original, or an image preview as `file_url` answers. Uses the viewer's session, returns typed `ReadFailed | TransportFailed`
	 * failures, and cancels the underlying request cleanly when the calling fiber is interrupted.
	 */
	file_bytes(
		ref: Pick<FileRef, 'id'>,
		options?: FileUrlOptions
	): PageCall<Uint8Array, ReadFailed | TransportFailed>;
	/** Approval requests: decide the current step, read one request's view, or list the requests the viewer may see. */
	approvals: {
		/**
		 * Decides the request's current step as the viewer: `approve` (a superseder's approve supersedes, reason
		 * required), `reject` (rolls the held change back), or `request_changes` (the requester edits and saves to
		 * resubmit); `reason` is required for the last two. `withdraw` is the requester's own: it takes their open
		 * request back, restoring the record as a rejection does. Offer what the view's `moves` lists. The answer's
		 * `skipped` names what the decision left as it is: a record whose model is gone, a field it could not restore.
		 */
		decide(
			id: RequestId,
			decision: {
				/** Revision of the approval the person reviewed, independent of the held record revision. */
				revision: number;
				decision: 'approve' | 'reject' | 'request_changes' | 'withdraw';
				reason?: string;
			}
		): PageDecision<ApprovalDecided>;
		/** One request's view (its steps, timeline and the viewer's moves); `null` when not visible. */
		get(id: RequestId): PageCall<ApprovalView | null, TransportFailed | ProtocolFailed>;
		/** The requests the viewer may see, newest first: live by every request's moves where a component reads it. */
		list(filter?: ApprovalFilter): Query<readonly ApprovalView[]>;
	};
	/** A message of `+messages.ts` in the page's locale, its `{name}` placeholders filled from `vars`. */
	t<const K extends MessageKey>(
		key: K,
		// a key picked at run time takes any values
		vars?: IsUnion<K> extends true ? { readonly [name: string]: string | number } : MessageValues<K>
	): string;
	/**
	 * A row's field in the reader's language: the translation kept of a `translate` field, or the value itself when there
	 * is none (yet). `row.title` stays the original, which is what to copy, print and save.
	 * @example <h2>{ctx.text(job, 'title')}</h2>
	 */
	text<
		R extends { readonly id: string; readonly $i18n?: RowTranslations },
		F extends keyof R & string
	>(
		row: R,
		field: F
	): string | R[F];
	/**
	 * On-page sign-in: `send_code` texts or emails a six-digit code; `verify` signs the viewer in (a newcomer joins where
	 * the workspace declares `signup`) and reloads the page. A refusal is a `Refusal`. ui's
	 * `<PhoneVerify {ctx} session={ctx.session} />` is the whole control.
	 */
	session: {
		send_code(address: string): PageCall<void, Refusal>;
		verify(address: string, code: string): PageCall<void, Refusal>;
	};
	/** Who the page runs as; `null` before a visitor page has one. */
	actor: Actor | null;
	/** The policies the actor holds, for showing or hiding what one grants. */
	policies: readonly PolicyName[];
}
