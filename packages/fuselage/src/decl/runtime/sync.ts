// A model's syncs: `src/data/model/<…>/<model>/+<sync>.sync.ts` beside its `+model.ts`, `sync('<model>', '<sync>', FileSync |
// RemoteSync)`; the compiler merges each into its model (`with_syncs`). A sync says "these rows are exchanged
// with X": a file someone uploads or downloads, or another system through an integration instance. The author writes at
// most two adapters, `read` (theirs → model rows) and `write` (one committed change → a call to them); the engine owns
// the inbox, id map, version guard, outbox, retries, rate, rollback and health. Bodies are typed from the generated
// names, so `S` (the sync's name) finds the sync's own data (`with`, `schema`, `context`) in them.
import { attached, type Body, type GeneratorBody } from '../body.ts';
import type { Health } from './connection.ts';
import type {
	BodyReturn,
	Clock,
	Committed,
	Eff,
	LocalizedMessage,
	NoticeMsg,
	Refuse,
	SnapshotQuery,
	WorkspaceQuery
} from '../ctx.ts';
import type { ActConflict, ActRefused, ActUnknown } from '../errors/act.ts';
import type { ReadFailed } from '../errors/read.ts';
import type { ConvertSource, FacilityFailure, Unavailable } from '@norbital-ai/host-api';
import type { Checked, Exact, Given, InputFields, InputOf, ValidInputs } from '../fields.ts';
import type {
	ExposureSpecOf,
	ColumnValue,
	FieldName,
	InstanceId,
	IntegrationName,
	AuthoredModelName,
	Is,
	ModelName,
	PolicyName,
	ReadSyncName,
	Row,
	WritableField
} from '../names.ts';
import type { MemberPolicyName, SystemPolicyName } from '../policy-types.ts';
import type { Duration, FileRef, Id, Json, MimePattern, NonEmpty } from '../values.ts';
import type { Files } from './facilities.ts';
import type { DeclaredConvertTarget } from './names.ts';
import type { Where } from '../where.ts';
import type {
	ConfigurationOf,
	ConversationOf,
	DeliveryOf,
	DriverItemOf,
	DriverReadOf,
	RequesterOf,
	SendInput
} from './integration.ts';

// ── names ──
type SyncsOf<M> = ExposureSpecOf<M> extends { syncs: infer S } ? S : {};
type SyncData<M, S> = S extends keyof SyncsOf<M> ? SyncsOf<M>[S] : {};
/** A native file transfer: import an upload, download a template, or export the caller's view. */
export type FileSyncInput<M, S> = (
	| { readonly mode: 'import'; readonly file: Given<Id<'sys_file'>> }
	| {
			readonly mode: 'template' | 'export';
			readonly to?: DeclaredConvertTarget | 'xlsx' | 'csv' | 'tsv' | 'json' | 'txt';
			readonly where?: Where<M>;
	  }
) & { readonly context?: SyncData<M, S> extends { context: infer F } ? InputOf<F> : {} };
/**
 * Native controls (a page's or a run's `sync_control`, the view toolbar, the agent's `sync` tool) accept a transfer for a file sync,
 * or an optional connection/partition for a remote "Sync now". They are not automations: `run` and `schedule` cannot
 * start them. File imports need the caller's create/update grants, templates and exports its read grants; "Sync now"
 * needs a readable model and `starters: ['<policy>']` on the sync, or administrator authority. Periodic reads
 * and webhook wakes stay engine-owned.
 */
export type SyncControlInput<M, S> =
	SyncData<M, S> extends { with: 'file' }
		? FileSyncInput<M, S>
		: { readonly instance?: Given<Id<'sys_integration'>>; readonly partition?: string };

/**
 * `ctx.sync_control` (automations and model effects): a remote sync's "Sync now", for one connection or all of them. The
 * run it queues is `<model>.sync.<name>`, one link of this run's chain; needs `starters: ['<policy>']` on the sync.
 * @example
 * yield* ctx.sync_control('sales_orders', 'kingdee', { instance: kingdee.id });
 */
export interface SyncControl {
	<const M extends string, const S extends string>(
		model: Is<M, ModelName>,
		sync: Is<S, ReadSyncName<M>>,
		input: NoInfer<SyncControlInput<M, S>>
	): Eff<
		Committed<{
			readonly id: Id<'sys_run'>;
			readonly ids: readonly Id<'sys_run'>[];
			readonly automation: `${M}.sync.${S}`;
		}>,
		ActRefused | ActConflict | ActUnknown
	>;
}

// ── rows ──
type SyncValues<M> = { readonly [P in WritableField<M>]?: ColumnValue<M, P> };
/**
 * One row a sync's `read` returns: the model's writable fields it carries (those are the synced fields; the model's
 * other fields are local and `read` never touches them), plus up to three markers. `$id` is the other side's identity
 * (the engine keeps the id map, so the model needs no external-id field); `$version` its version (`updated_at`, an etag,
 * a sequence). Numeric sequences and ISO timestamps reject older versions; opaque etags only detect equality
 * and guard conditional writes, so their adapter fetches current state rather than replaying unordered row payloads; `$deleted: true` deletes the row. A soft delete is an
 * ordinary field (`{ $id, active: false }`). The engine's id map carries the connection; no routing field is needed.
 */
export type SyncRow<M> = SyncValues<M> & {
	readonly $id?: string;
	readonly $version?: string;
	readonly $deleted?: true;
};
// ── ctx ──
type Failure = FacilityFailure | Unavailable;
type RequestOn<D> = [RequesterOf<D>] extends [never]
	? {}
	: {
			/** A live request through the instance this body runs for; every request in `write` carries `Idempotency-Key`. */
			request: RequesterOf<D>;
		};
type SendOn<D> = [ConversationOf<D>] extends [never]
	? {}
	: {
			/** Queues a message through this instance; `write` returns its durable queue id as `{ $id }`, not delivery proof. */
			send(message: SendInput<D>): Eff<Id<'sys_message'>, Failure>;
		};
interface SyncRefusal {
	/** Stops the body; `row` and `field` name the record and column. */
	refuse: Refuse<{ field?: string; row?: number }>;
}

/**
 * What a remote sync body sees: the clock and `query` reads as the workspace (unscoped), the instance's
 * configuration, `request` (request drivers) and `send` (conversation drivers). A sync body writes nothing itself: what
 * it returns is written in one act.
 */
export type SyncCtx<D = never> = Clock &
	WorkspaceQuery &
	SyncRefusal &
	([D] extends [never]
		? {}
		: { readonly configuration: ConfigurationOf<D> } & RequestOn<D> & SendOn<D>);
/** What a remote sync `read` body sees (`WorkspaceQuery` includes 2-arg batched `ctx.query`). */
export type SyncReadCtx<D = never> = SyncCtx<D>;
/** What a remote sync `write` body sees (bounded 1-arg snapshot reads). */
export type SyncWriteCtx<D = never> = Clock &
	SnapshotQuery &
	SyncRefusal &
	([D] extends [never]
		? {}
		: { readonly configuration: ConfigurationOf<D> } & RequestOn<D> & SendOn<D>);
/**
 * What a file sync body sees: the clock and `query` reads as the member who started the import or export — each root's
 * granting policies filter the rows and layers of its query, so a document shows only what that member may read.
 */
export type FileSyncCtx = Clock & WorkspaceQuery & SyncRefusal;

// ── files ──
/** A built-in parser, run on the host: `xlsx` (row 1 headers match a field's name or caption, any case; Excel date and
 * time serials become dates and times, and a `text` column reads a cell formatted as one as it is written, to the
 * minute: `2026-03-26`, `08:00`, `2026-03-26 22:00`), `csv` (RFC 4180, encoding and delimiter detected), `tsv` (as csv, with tabs),
 * `json` (an array of records, or `{ "records": [...] }`; exports keep raw field keys), `ics` (iCalendar `VEVENT`s),
 * `txt` (bank and fixed-width files: one non-empty line per record, read into the first declared column; an export
 * concatenates each record's columns in order with no separator, so `write` owns the padding). */
export type BuiltinParser = 'xlsx' | 'csv' | 'tsv' | 'json' | 'ics' | 'txt';
/** One parsed record and where it came from: `$at` is its sheet row or line, so findings and refusals point at it. */
type FileRecord<R = { readonly [field: string]: Json }> = R & { readonly $at: number };
/** What a custom `parse` sees: a file sync's ctx and the uploaded file's bytes or text. */
type ParseCtx = FileSyncCtx & { readonly files: Pick<Files, 'get'> };
/** A file export may embed a stored image or its bytes in the document it returns. */
type FileWriteCtx = FileSyncCtx & { readonly files: Pick<Files, 'get' | 'image'> };
/**
 * A parser of the workspace's own for one registered media type: the upload must carry one of `extensions`. `parse`
 * runs in the guest under the 3 s CPU budget and returns each record with its `$at`.
 */
type CustomParser<R = { readonly [field: string]: Json }> = {
	type: MimePattern;
	extensions: readonly `.${string}`[];
	parse: (file: FileRef, ctx: ParseCtx) => BodyReturn<readonly FileRecord<R>[]>;
};
/**
 * A problem a file's `read` found: `at` is the record's `$at` (0: the file as a whole), `field` the column's name, shown
 * to each person by its caption in their language (the sheet header's key, then the model field's). `message` is
 * what a notice's `title` is: a message key or `msg(key, values)`, read by each person in their own language (plain
 * text in a one-language workspace). Any `refuse` blocks the file (nothing is written); a `warn` is reported with what
 * was imported. A `read` that stops with `ctx.refuse(key, { row, field })` is one `refuse` finding at `records[row]`.
 * @example
 * findings: [{ at: r.$at, field: 'hours', message: msg('errors.hours_over', { max: 24 }), severity: 'refuse' }]
 */
export type Finding = {
	readonly at: number;
	readonly field?: string;
	readonly message: NoticeMsg;
	readonly severity: 'warn' | 'refuse';
};
type RecordOf<M, X> = X extends { schema: infer F } ? InputOf<F> : SyncValues<M>;
type ContextOf<X> = X extends { context: infer F } ? InputOf<F> : {};
/** What a file sync's `read` receives: the parsed records (each with `$at`) and the page's context. */
type FileReadInput<M, X = {}> = {
	readonly records: readonly FileRecord<RecordOf<M, X>>[];
	readonly context: ContextOf<X>;
};
/**
 * What a file sync's `read` returns, written in one act (one refusal refuses the file). `rows` match the model's `key`
 * (`$deleted: true` deletes the match). `scope` makes the file the whole set: per distinct `by` values (and, with
 * `range`, from that group's first to its last `range` value) every stored row the file does not name is deleted in the
 * same act. `related` rows of other models are written in that act too.
 */
type FileReadResult<M> = {
	readonly rows: readonly Omit<SyncRow<M>, '$id' | '$version'>[];
	readonly scope?: { readonly by: NonEmpty<WritableField<M>>; readonly range?: WritableField<M> };
	readonly findings?: readonly Finding[];
	readonly related?: { readonly [R in AuthoredModelName]?: readonly SyncValues<R>[] };
};
/** What a file sync's `write` receives: the page's context and a streaming `emit(rows)` sink for large exports. */
type FileWriteInput<M, X = {}> = {
	readonly context: ContextOf<X>;
	readonly emit: (rows: readonly RecordOf<M, X>[]) => Eff<void, ReadFailed>;
};
/**
 * What a file sync's `write` returns for Export and Download template: records (written as each declared parser's
 * format), one document the Export menu converts to each target `+workspace.ts` declares under `convert.to`
 * (`parser: []` makes such a sync export-only), or `void` when streaming rows via `emit(rows)`. Its reads keep the
 * exporter's authority; `context` is input, never authority, so a record id it names does not bypass that member's read scope.
 */
type FileWriteResult<M, X = {}> =
	readonly RecordOf<M, X>[] | { readonly document: ConvertSource; readonly name: string } | void;
/**
 * A sync with a file. The view toolbar offers Import (upload), Download template and Export by itself.
 * - `parser`: exactly what an upload may be (the file picker accepts these and nothing else; default `['xlsx', 'csv']`).
 * - `schema`: the sheet's columns, when they are not the model's writable fields. Headers are captions from the message
 *   catalogue: `models.<model>.syncs.<sync>.schema.fields.<field>`, then `models.<model>.fields.<field>`, then the raw
 *   name (in the workspace locale, else its language, else the base); a schema declares no inline `label` or `help`.
 *   Imports accept a caption or a field name, any case (a raw name wins over another column's caption); bodies and
 *   custom parsers always use raw field names.
 * - A model with more than one file sync names each in the toolbar by the catalogue key
 *   `models.<model>.syncs.<sync>.label`, in the reader's language; without it, by the sync's humanised name.
 * - `context`: what the page the toolbar sits on passes (an entity, a period); it narrows and defaults, never authorizes.
 * - Without `read`, an import writes the records as rows matched by the model's `key`; without `write`, Export writes the
 *   schema's fields of the rows in view.
 * Imports enter as the member importing, through the model's `create.transform` / `update.transform` and grants.
 * @example
 * // src/data/model/work_entries/+work_sheet.sync.ts
 * export default sync('work_entries', 'work_sheet', {
 * 	with: 'file',
 * 	parser: ['xlsx', 'csv'],
 * 	schema: { employee_number: { kind: 'text' }, work_date: { kind: 'date' } },
 * 	context: { company_id: { kind: 'id', of: 'entity' } },
 * 	read: function* ({ records, context }, ctx) {
 * 		const known = yield* sheetKnown(records, context, ctx);
 * 		return { rows: records.flatMap((r) => sheetRow(r, known) ?? []), scope: { by: ['employment_id'], range: 'work_date' } };
 * 	}
 * });
 */
export type FileSync<M, S extends string = string, X = SyncData<M, S>> = {
	with: 'file';
	parser?: readonly (BuiltinParser | CustomParser<RecordOf<M, X>>)[];
	schema?: InputFields;
	context?: InputFields;
	read?: (input: FileReadInput<M, X>, ctx: FileSyncCtx) => BodyReturn<FileReadResult<M>>;
	write?: (input: FileWriteInput<M, X>, ctx: FileWriteCtx) => BodyReturn<FileWriteResult<M, X>>;
};

// ── remote ──
type DefOf<X> = X extends { with: infer D extends IntegrationName } ? D : IntegrationName;
type ReadPayload<D, Mode = DriverReadOf<D>> = Mode extends 'cursor'
	? {
			readonly cursor: Json | null;
			/**
			 * No model this partition's reads have queried was written since its last read on this host. A read that then
			 * finds its source quiet can answer its cursor without querying the workspace, and the slot leaves the database
			 * asleep: ask the source first, and the workspace only when this is false or the source moved.
			 */
			readonly local_unchanged: boolean;
		}
	: Mode extends 'items'
		? { readonly items: readonly DriverItemOf<D>[] }
		: Mode extends 'deliveries'
			? { readonly deliveries: readonly DeliveryOf<D>[] }
			: never;
/**
 * One payload per driver: a request driver's committed cursor, a pushing driver's fetched items, or messages and
 * delivery reports. Partition and instance identify this read; HTTP webhooks are wake hints, not a second payload.
 */
export type RemoteReadInput<D = IntegrationName> = D extends unknown
	? {
			readonly partition: string | null;
			readonly instance: InstanceId<D & string>;
		} & ReadPayload<D>
	: never;
/**
 * One page a remote `read` returns. Its rows and its cursor commit in one statement. `more` reads on in the same run;
 * `snapshot: 'begin'` … `'end'` brackets a full listing, after which the rows it did not see are deleted; `retained:
 * false` (the source lost its history) starts a fresh snapshot; `health` sets the sync's health (lag, retention risk).
 * An unchanged empty page writes no business rows. Set `report_observation` if a consumer needs proof of freshness.
 * The observation is the oldest completed read across the configured partitions, including successful empty reads.
 * Until it exists, freshness is unknown. `status.failing` records when a failure began, independently of that time.
 * A connected instance alone cannot prove a scheduled read ran. Rows apply
 * through the ordinary write path: a locked row refuses an incoming delete or an unexempted change, failing the page,
 * which retries like any failed read.
 */
type RemoteReadResult<M> = {
	readonly rows: readonly SyncRow<M>[];
	readonly cursor?: Json;
	readonly more?: boolean;
	readonly snapshot?: 'begin' | 'end';
	readonly retained?: false;
	readonly health?: Health;
};
/**
 * One committed change a remote `write` sends: the replica operation, the row as committed, the fields it changed, the other
 * side's `$id` and `$version` from the id map (`null` before the first acknowledgement), and the instance it goes to.
 * The first send creates an unbound replica or updates a bound one; deletion stays deletion. The selected operation
 * is frozen on the first attempt, so retrying a create keeps the same operation and idempotency key.
 */
export type SyncChange<M, D = IntegrationName> = {
	/** Opaque reference for this replica change. Send it as the provider's client reference when supported. */
	readonly $key: string;
	/** A prior HTTP mutation may have landed. Only GET is allowed. Verify the exact committed change before acknowledging. */
	readonly reconcile?: true;
	readonly op: 'create' | 'update' | 'delete';
	readonly row: Row<M>;
	readonly changed: readonly FieldName<M>[];
	readonly $id: string | null;
	readonly $version: string | null;
	readonly instance: InstanceId<D & string>;
};
/**
 * Acknowledges a replica in a batched `sync.write`: keyed by `id` or positional; `null` skips a local-only edit. `failed`
 * says this change alone was refused (`kind: 'invalid'`) or is to be sent again (`'upstream'`): it is rolled back or
 * retried as if sent alone, and the batch's other changes stand. Supply `failed.i18n: msg(key, values)` for a
 * translated inbox reason. Keep `message` readable for logs and for clients without the catalogue.
 */
export type SyncWriteAck<M = string> =
	| {
			readonly id: Id<M & string>;
			readonly $id?: string;
			readonly $version?: string;
			readonly $receipt?: string;
	  }
	| {
			readonly id: Id<M & string>;
			readonly failed: Pick<FacilityFailure, 'kind' | 'message'> & {
				readonly i18n?: LocalizedMessage;
			};
	  }
	| { readonly id?: Id<M & string>; readonly $id: string; readonly $version?: string }
	| null;
/**
 * A sync with another system through integration `with`. `read` only is one way in, `write` only one way out, both
 * keep the two sides equal.
 *
 * **Which instance.** Each active connection of the integration reads independently. Every committed change fans out
 * to all connections active at that commit, including a change imported by another connection. Each replica has its
 * own id map, version, outbox order and acknowledgement. A change imported by this sync skips its source connection,
 * unless an older uncertain delivery could overwrite it; then the current image is queued behind that delivery.
 * A model's ordinary refs do not select destinations, and `+workspace.ts` `connections` only opts built-in definitions
 * into Settings — every active `sys_integration` row of the integration participates.
 * Pausing an existing replica stops delivery, while retaining later changes and deletes for its next activation.
 *
 * **When.** The connection has one timer, its integration's `every`: each time, every `read` through it runs, owners before
 * what they own (an order, then its lines), the rest side by side. An integration that declares `check` asks its source
 * one question first, and only the reads whose stamp moved run. A `read` also runs straight away (debounced) after a
 * verified webhook, and on "Sync now". Rows it writes are followed at once by the connection's sync of what they own.
 * `partitions` names a many-valued text configuration field: one cursor per value (calendar ids); a dropped
 * value releases its cursor and id map, and its rows stay. `write` runs from the outbox after each committed change.
 * Active connections initialize existing rows in durable batches. Rows held for approval wait until the request
 * stands or closes; initialization never exports provisional values.
 *
 * **Fields.** The fields `read` returns are the synced fields; the model's `create` and `update` declare them, so its
 * `policies` can grant them. A read-only sync locks them (its model's `create` fields) for everyone else; with
 * `write` they stay editable and every edit is queued. An imported change is sent to the other active connections,
 * and every request in `write` carries `Idempotency-Key`. A conversation integration's `write` sends
 * with `ctx.send` and returns `{ $id: messageId }`; the delivery reports reach `read` as `deliveries`.
 * Initialization, source correction and peer recovery preserve local history if a destination refuses them. A refused ordinary edit
 * rolls back only while its local revision is still current, then queues the restored image for the other connections.
 *
 * **What the engine handles** (the author writes none of it):
 *
 * | Failure | Handled by |
 * | --- | --- |
 * | A webhook is lost | The connection's next timed `read` catches up by cursor; webhooks only make it sooner. |
 * | Webhooks arrive twice | Stored by delivery id; a duplicate is acknowledged and dropped. |
 * | Changes arrive out of order | `$version`: an older version never overwrites a newer one. |
 * | A read or a write is cut off mid-batch | The page cursor commits with its rows. An HTTP retry checks the original batch and request fingerprints before sending. |
 * | Our system is down | Their retries, then our cursor catches up; queued writes wait in the outbox, inside the database. |
 * | Their system is down or slow | Safe writes retry with backoff up to eight attempts. Check unresolved writes on the integration page. Reads resume from their cursor. |
 * | Their rate limit | The connection's `rate` paces every request; a `429` with `Retry-After` is honoured. |
 * | A burst on our side | The outbox queues it, FIFO per row; edits to a row while its write is in flight coalesce into one write of the latest state. |
 * | A timeout after an HTTP write | Set `http.idempotent_writes: true` only if the provider honours `Idempotency-Key` for every mutation throughout the retry window. Otherwise the next attempt is read-only. See reconciliation below. |
 * | Both sides edited the same record | Send `If-Match: $version`: the conflict rolls the local change back to the last acknowledged revision, and the row shows the failure. |
 * | The other side refuses a change | A definite refusal rolls back the local change. A refusal after another request may have succeeded preserves the rows for reconciliation. |
 * | One change of a batch is refused | `write` answers it `{ id, failed: { kind, message } }` and only that item rolls back or retries with a new HTTP key. |
 * | A webhook subscription silently dies | Health raises "webhooks quiet while reads find changes", beside last read, lag, pending and dead counts. |
 *
 * **Reconciliation.** For a provider without retry protection, include the change's `$key` in the write. When
 * `reconcile` is true, GET the receipt through the same connection. Check its terminal status and the committed
 * payload. Return `{ id: row.id, $id, $receipt, $version }` using the remote ID and echoed key from one response
 * object. An ambiguous, missing or unconfirmed outcome stays unresolved. Never resubmit on a lookup miss.
 *
 * A dead letter keeps the locally committed record (a `sqlserver` write retries transient failures while the connection
 * is active). Whoever may update the instance replays it (always the saved payload) or retires it: retiring marks only
 * that write skipped, keeps its payload and error, records who and when, and releases later writes of the record.
 * The row and its filters use the latest non-retired attempt per connection. Retirement
 * neither cancels an in-flight request nor undoes a remote commit, so settle the remote state first.
 * @example
 * // src/data/model/customers/+crm.sync.ts
 * export default sync('customers', 'crm', {
 * 	with: 'crm',
 * 	policies: ['crm_sync'],
 * 	read: function* ({ cursor }, ctx) {
 * 		const page = yield* ctx.request({ method: 'GET', path: '/customers', query: { since: String(cursor ?? '') }, output: { kind: 'json' } });
 * 		return { rows: toRows(page), cursor: nextCursor(page), more: hasMore(page) };
 * 	},
 * 	write: function* (changes, ctx) {
 * 		const results = [];
 * 		for (const { op, row, $id, $version } of changes) {
 * 			if (op === 'delete' && $id === null) { results.push(null); continue; }
 * 			const c = yield* ctx.request({ method: op === 'delete' ? 'DELETE' : $id === null ? 'POST' : 'PATCH',
 * 				path: $id === null ? '/customers' : `/customers/${$id}`, headers: $version === null ? {} : { 'If-Match': $version },
 * 				body: { name: row.name }, output: { kind: 'json' } });
 * 			results.push(acknowledged(c));
 * 		}
 * 		return results;
 * 	}
 * });
 */
type SystemOrAny = [SystemPolicyName] extends [never] ? PolicyName : SystemPolicyName;
type MemberOrAny = [MemberPolicyName] extends [never] ? PolicyName : MemberPolicyName;

export type RemoteSync<M, S extends string = string, X = SyncData<M, S>, D = DefOf<X>> = {
	with: IntegrationName;
	/**
	 * The system policies every page the sync writes holds (its reads, a refused change's rollback): it is admitted, planned and
	 * its effects run as the reserved system identity with exactly these, never as admin.
	 */
	policies: NonEmpty<SystemOrAny>;
	/** Optional member policies allowed to manually trigger "Sync now" / `ctx.sync_control` on this remote read sync. */
	starters?: NonEmpty<MemberOrAny>;
	partitions?: string;
	/**
	 * Persist the last fully observed read in `sys_integration.status.observed['<model>.sync.<sync>']`: when it last ran,
	 * or when the integration's `check` last found it unmoved. A timer's round costs one status update for all of them.
	 * The default leaves quiet reads write-free.
	 */
	report_observation?: boolean;
	/** During initialization, seed only unmapped rows with 'unbound'. Live local edits still enqueue normally. Default 'all' also catches up mapped rows. */
	initialize?: 'all' | 'unbound';
	/**
	 * Outbound `write` batch size (`1..500`, default `100`). Each batch runs under a 3 s CPU budget of its own; one that
	 * overruns it before any request is sent again as two halves.
	 */
	batch?: number;
	read?: (input: RemoteReadInput<D>, ctx: SyncReadCtx<D>) => BodyReturn<RemoteReadResult<M>>;
	write?: (
		changes: readonly SyncChange<M, D>[],
		ctx: SyncWriteCtx<D>
	) => BodyReturn<readonly SyncWriteAck<M>[] | void>;
};

// ── the declaration: the data is checked against the literal, `read`, `write` and a custom `parse` typed by name ──
type Inputs<X, K extends string> = X extends { [P in K]: infer F } ? ValidInputs<F> : never;
interface SyncFor<X> {
	with: 'file' | IntegrationName;
	parser?: readonly (
		BuiltinParser | { type: MimePattern; extensions: readonly `.${string}`[]; parse: unknown }
	)[];
	schema?: Inputs<X, 'schema'>;
	context?: Inputs<X, 'context'>;
	partitions?: string;
	report_observation?: boolean;
	/** During initialization, seed only unmapped rows with 'unbound'. Live local edits still enqueue normally. Default 'all' also catches up mapped rows. */
	initialize?: 'all' | 'unbound';
	batch?: number;
	policies?: NonEmpty<SystemOrAny>;
	starters?: NonEmpty<MemberOrAny>;
	read?: unknown;
	write?: unknown;
}
/** A sync literal as `sync()` takes it. */
export type SyncLiteral = {
	with: string;
	parser?: readonly (
		string | { type: string; extensions: readonly string[]; parse: GeneratorBody }
	)[];
	schema?: InputFields;
	context?: InputFields;
	partitions?: string;
	report_observation?: boolean;
	/** During initialization, seed only unmapped rows with 'unbound'. Live local edits still enqueue normally. Default 'all' also catches up mapped rows. */
	initialize?: 'all' | 'unbound';
	batch?: number;
	policies?: readonly string[];
	starters?: readonly string[];
	read?: GeneratorBody;
	write?: GeneratorBody;
};
/** `SyncLiteral` with its bodies unknown: a body's type comes from the sync's name (`FileSync`, `RemoteSync`), never the constraint. */
type SyncShape = Omit<SyncLiteral, 'parser' | 'read' | 'write'> & {
	parser?: readonly (string | { type: string; extensions: readonly string[]; parse: unknown })[];
	read?: unknown;
	write?: unknown;
};
/** The bodies of one sync as the guest calls them (`model.<model>.bodies.syncs.<sync>.…`). */
export type SyncBodies = {
	readonly read?: Body;
	readonly write?: Body;
	readonly parse: { readonly [type: string]: Body };
};
/** What `sync()` returns: its model, its name, the literal and the bodies the guest calls. */
export type Sync<M extends string, S extends string, X> = {
	readonly model: M;
	readonly name: S;
	readonly spec: X;
	readonly bodies: SyncBodies;
};
const guest = (body: GeneratorBody | undefined) =>
	body === undefined ? undefined : attached(body, 1);
/**
 * `src/data/model/<…>/<model>/+<sync>.sync.ts`, beside its model's `+model.ts`: how that model's rows are exchanged with a file
 * (`with: 'file'`: the native Import, Download template and Export toolbar actions from its `parser`/`read`/`write`) or
 * with another system through integration `with` (on the connection's timer). `model` must be the leaf folder's name and `name`
 * the file's. A file's rows enter as the member importing; a remote sync's pages are written as the reserved system
 * identity holding its `policies`, never as admin. `context` is input, never authority; only returned source fields change. Run by `ctx.sync_control`, a native
 * control or the sync's schedule, never by a page script.
 * @returns Declaration metadata and attached bodies. Calling sync does not read or write records.
 * @param model The model's name: its leaf folder.
 * @param name The sync's name: its file.
 * @param spec `FileSync` or `RemoteSync`.
 */
/* @__NO_SIDE_EFFECTS__ */
export function sync<const M extends string, const S extends string, const X extends SyncShape>(
	model: M,
	name: S,
	spec: X &
		NoInfer<Checked<SyncLiteral, X, Exact<X, SyncFor<X>>>> &
		NoInfer<FileSync<M, S> | RemoteSync<M, S>>
): Sync<M, S, X>;
export function sync<M extends string, S extends string>(
	model: M,
	name: S,
	literal: SyncLiteral
): Sync<M, S, SyncLiteral> {
	const read = guest(literal.read),
		write = guest(literal.write);
	return {
		model,
		name,
		spec: literal,
		bodies: {
			...(read === undefined ? {} : { read }),
			...(write === undefined ? {} : { write }),
			parse: Object.fromEntries(
				(literal.parser ?? []).flatMap((p): [string, Body][] =>
					typeof p === 'string' ? [] : [[p.type, attached(p.parse, 1)]]
				)
			)
		}
	};
}

type Declared = { readonly spec: object; readonly bodies: object };
/**
 * A model declaration with its sync files merged in, as the compiler hands it on before anything reads the model:
 * each sync's literal at `spec.syncs.<sync>`, its bodies at `bodies.syncs.<sync>`.
 */
export function with_syncs<D extends Declared>(
	model: D,
	syncs: { readonly [sync: string]: Declared }
) {
	const each = (part: 'spec' | 'bodies') =>
		Object.fromEntries(Object.entries(syncs).map(([name, s]) => [name, s[part]]));
	return {
		...model,
		spec: { ...model.spec, syncs: each('spec') },
		bodies: { ...model.bodies, syncs: each('bodies') }
	};
}
