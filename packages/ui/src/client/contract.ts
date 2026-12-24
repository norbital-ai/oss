// The structural client boundary supplied by a host; UI has no Fuselage package dependency.
import type { Effect, Stream } from 'effect';
import type { Json } from '@norbital-ai/store';
import type { Value, FileRef, FileUrlOptions, Kind } from '@norbital-ai/store/kind';
import type { ModelKey, Page, RecordOf, Row, RowOf, SourceColumns, SourceRow, Values, ViewSource } from '../model/types.js';
import type { PermissionScope, RecordPermissions, RestorePreview } from '../record/types.js';
import type { Offer } from '../filter/catalog.js';
import type { KindsHost } from '../kinds/context.js';
/** Which runs a runs read keeps, checked by the host: one run by `id`, a `status`, or runs started with exactly this `input`. */
export type RunsWhere = {
	readonly id?: { readonly eq: string };
	readonly status?: { readonly eq: string };
	readonly input?: { readonly eq: Json };
};
export type { Json } from '@norbital-ai/store';
export type { FileRef } from '@norbital-ai/store/kind';
/** A read's wire form (`Query<T>['read']`): the host's method and its arguments. */
export type WireRead = { m: string; a: readonly Json[] };
export type ReadError = Error &
	(
		| { readonly _tag: 'ReadFailed'; readonly code: string; readonly message: string }
		| { readonly _tag: 'TransportFailed'; readonly status: number; readonly message: string }
	);
/** A read request's answer (`query`): one page per root. */
export type QueryAnswer<R = Row> = { readonly [root: string]: Page<R> };
/** One revision of a record as `history` answers it. */
export type HistoryEntry = {
	readonly revision: number;
	readonly at: string | null;
	readonly actor: { readonly kind: string; readonly id: string } | null;
	readonly cause: 'direct' | 'cascade' | 'derived' | 'seed' | 'erased' | 'restored';
	/** A per-record restore's source revision; `null` for any other write. */
	readonly restored_from: number | null;
	/** The approval request this revision belongs to and that request's status now. */
	readonly approval: { readonly request: string; readonly status: ApprovalStatus | null } | null;
	/** The fields this revision wrote, as the read's output shows them. */
	readonly changed: Readonly<Record<string, Json>>;
	readonly schema_version: string;
	readonly incompatible: readonly string[];
	/** Whether the whole revision still projects into today's representation. */
	readonly valid: boolean;
};
/** One revision rendered with its own definition, and the values safe to project into today's schema. */
export type HistorySnapshot = {
	readonly model: string;
	readonly record: string;
	readonly revision: number;
	readonly at: string | null;
	readonly schema_version: string;
	readonly fields: Readonly<Record<string, Kind>>;
	readonly values: Readonly<Record<string, Json>>;
	readonly compatible: Readonly<Record<string, Json>>;
	readonly incompatible: readonly string[];
};
/**
 * A read (`query`, `aggregate`, `history`), as fuselage's `Query<T>`: read in a component (`.current`, `.loading`, `.error`)
 * it is live, subscribing on the first reactive read and unsubscribing 30 s after its last reader is destroyed; awaited
 * outside a reactive context it reads once; and it is an Effect to `yield*`. `read` is its wire form.
 */
export interface Query<T> extends Effect.Effect<T, ReadError>, PromiseLike<T> {
	/** The latest answer; `undefined` until the first arrives. */
	readonly current: T | undefined;
	/** `true` until this handle's first answer or failure, then `false` for good; a read the server render seeded starts `false`. */
	readonly loading: boolean;
	readonly error: ReadError | undefined;
	readonly read: WireRead;
}
/** A read's row permissions, reactive: they follow its rows and never hold them back. */
export type ReadPermissions = {
	readonly rows: RecordPermissions;
	/** Why the latest rows could not be judged; the next change of the rows judges them again. */
	readonly error: ReadError | undefined;
};
/** A live read whose rows' permissions come with it; a read awaited once answers its rows alone. */
export interface PermittedQuery<T> extends Query<T> {
	readonly permissions: ReadPermissions;
}
export type LiveError = Error & { code: string; message: string };
/** A host Stream a view follows (the run rows of `runs`). */
export type Live<T> = Stream.Stream<T, LiveError | ReadError>;
/** The page's clock (`clock(unit)`): today in the workspace zone (`YYYY-MM-DD`) and the instant (ISO). */
export type Clock = { readonly today: string; readonly now: string };
export type Outcome =
	| {
			kind: 'committed';
			output: Value | undefined;
			records: readonly { model: string; id: string; revision: number }[];
	  }
	| {
			kind: 'pending_approval';
			request_id: string;
			records: readonly { model: string; id: string; revision: number }[];
	  }
	| { kind: 'refused'; code: string; message: string; field?: string; row?: number }
	| {
			kind: 'conflict';
			records: readonly { model: string; id: string }[];
	  }
	| { kind: 'unknown'; invocation: string }
	/** Past the person-wait the write continues in the background as run `run`; its row reports the outcome (`runs`). */
	| { kind: 'running'; run: string };
/** Fields needed to present an outcome; actions may return any typed output. */
export type ActSuccess = Extract<Outcome, { kind: 'committed' | 'pending_approval' | 'running' }>;
/** A malformed native receipt is an error, independent of whether the host already applied the operation. */
export type ProtocolFailure = Error & { readonly _tag: 'ProtocolFailed'; readonly message: string };
export type ActFailure = Error &
	(
		| {
				readonly _tag: 'ActRefused';
				readonly code: string;
				readonly message: string;
				readonly field?: string | undefined;
				readonly row?: number | undefined;
		  }
		| {
				readonly _tag: 'ActConflict';
				readonly records: readonly { model: string; id: string }[];
				readonly message: string;
		  }
		| { readonly _tag: 'ActUnknown'; readonly invocation: string; readonly message: string }
		| { readonly _tag: 'ProtocolFailed'; readonly message: string }
	);
export type OutcomeFeedback =
	| { kind: Exclude<Outcome['kind'], 'refused'> }
	| Pick<Extract<Outcome, { kind: 'refused' }>, 'kind' | 'message'>;
/** A queued run's ids immediately and its admission outcome when awaited; `runs` follows execution. */
export type RunHandle = Effect.Effect<ActSuccess, ActFailure> & {
	readonly mode: 'job';
	readonly id: string;
	/** Every run a bulk start queued (`id` is the first). */
	readonly ids: readonly string[];
	readonly automation: string;
};
/** In-request automation output, with no durable run identity. */
export type CallHandle = Effect.Effect<Value | undefined, ActFailure> & { readonly mode: 'call'; readonly automation: string };
export type AutomationHandle = RunHandle | CallHandle;
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped' | 'skipped';
/** A run row as its viewer may read it. */
export type RunRow = {
	id: string;
	automation: string;
	status: RunStatus;
	progress?: Value;
	error?: { code: string; message?: string | undefined } | null;
	attempt_count?: number;
	result?: Value;
	due_at?: string;
};

/** A decision on a request's current step (`approvals.decide`); a superseder's `approve` supersedes. */
export type ApprovalDecision = 'approve' | 'reject' | 'request_changes' | 'withdraw';
/** Who signs: `required` distinct members of its teams or users. */
export type ApprovalGate = {
	readonly name?: string | undefined;
	readonly teams: readonly string[];
	readonly users: readonly string[];
	readonly required: number;
};
/** One step of a request's flow as it stood when the request opened (or was resubmitted): a gate, or `all` of a list of them. */
export type ApprovalStep =
	| (ApprovalGate & { readonly name: string })
	| { readonly name: string; readonly all: readonly ApprovalGate[] };
type ApprovalWho = { ref: string; name: string | null };
/** Pending, ChangesRequested, Approved, Rejected, Superseded or Withdrawn. */
export type ApprovalStatus =
	| 'Pending'
	| 'ChangesRequested'
	| 'Approved'
	| 'Rejected'
	| 'Superseded'
	| 'Withdrawn';
/** One approval request as its participants and authorized record readers see it; the host decides every move. */
export type ApprovalView = {
	revision: number;
	id: string;
	model: string;
	record: string;
	action: string;
	/** The record's label as its request or resubmission left it (a record its rollback removed keeps a name), or null. */
	label: string | null;
	at: string;
	status: ApprovalStatus;
	/** The current step (from 0). */
	step: number;
	steps: readonly ApprovalStep[];
	superseded_by: readonly string[];
	/** Current names of the steps' team and user ids; the captured ids and native eligibility remain authoritative. */
	team_names: Readonly<Record<string, string>>;
	user_names: Readonly<Record<string, string>>;
	requester: ApprovalWho;
	/** Every move, oldest first, each on the step it was taken at, with what a rollback did. */
	log: readonly {
		move:
			'request' | 'approve' | 'reject' | 'request_changes' | 'resubmit' | 'supersede' | 'withdraw';
		by: ApprovalWho;
		at: string;
		from: string | null;
		to: string;
		step: number;
		reason: string | null;
		/** A resubmission's changed fields. */
		changed?: readonly string[] | undefined;
		rolled_back?:
			| readonly { model: string; id: string; action: 'restored' | 'removed' | 'recreated' }[]
			| undefined;
		skipped?: readonly { model: string; id: string; field: string; reason: string }[] | undefined;
	}[];
	/**
	 * The records the provisional change holds: committed already, rolled back on rejection or withdrawal. An update
	 * says which fields it changed, from the request's checkpoint (what rejection restores) to the row as it stands.
	 */
	records: readonly {
		model: string;
		id: string;
		op: 'create' | 'update' | 'delete';
		changes?: readonly { field: string; before: Json; after: Json }[];
	}[];
	/** The decisions this viewer may take now, straight from the host's transition table. */
	moves: readonly { decision: ApprovalDecision; reason: 'required' | 'optional' }[];
	mine: boolean;
	participant: boolean;
	/** Pending, and no active member but the requester may decide its current step. */
	stalled: boolean;
};
/** A row an open approval request holds carries it as `$approval` (step counts from 0; `steps[step]` decides now). */
export type RowApproval = {
	readonly revision: number;
	readonly request_id: string;
	readonly status: 'Pending' | 'ChangesRequested';
	readonly step: number;
	readonly steps: readonly ApprovalStep[];
	/** The name of who asked. */
	readonly requester: string;
	/** The request deletes this row: it stays listed, marked, until the deletion is approved. */
	readonly pending_delete?: true;
};
/** Selected record ids handed off from a view to the workspace assistant. */
export type AgentSelection = {
	/** Model key of the selected records. */
	readonly model: string;
	/** Selected record ids. */
	readonly ids: readonly string[];
	/** Optional compact display summary shown in the assistant composer chip. */
	readonly summary?: string;
};
/**
 * What every view, input and editor takes as its `ctx` prop: pass the page's `ctx` whole (`<Table {ctx} of="projects">`),
 * and a view hands it on to what it renders. `ui.fuselage` is the view client (absent: controlled local views render without
 * one); `ui.kinds` is what kind editors learn from the host.
 */
export type UiContext = {
	readonly ui: {
		readonly landmarks?: {
			readonly activeToolbar: { key: string | null } | null;
			anchor(key?: string): (element: Element) => void | (() => void);
		};
		readonly fuselage?: ViewFuselage | undefined;
		readonly kinds: KindsHost;
		/** Opens the workspace assistant preloaded with the view's current record selection. */
		readonly ask_agent?: ((selection: AgentSelection) => void) | undefined;
	};
};
/** One live or completed step recorded while `filter.describe` builds a filter. */
export type DescribeStep = {
	readonly id: string;
	readonly label: string;
	readonly detail?: string;
	readonly status: 'running' | 'done' | 'error';
};
/**
 * The client a view reads and acts through, as a page context's `ui.fuselage` carries it to the
 * views. Dynamic reads have fixed structural answers; model reads derive their row from the actual model input.
 */
export type ViewFuselage = {
	/** Re-reads mounted queries without a polling timer. */
	refresh(): Effect.Effect<void, Error>;
	/**
	 * One read request (`query({ <root>: { where?, fields?, order_by?, limit?, after?, search? }, '<root>.<layer>': { … } })`),
	 * answered as a page per root; a declared layer nests under its relation in each row.
	 */
	query(request: { readonly [path: string]: Json }): Query<QueryAnswer>;
	/** Internal model-view read: the host selects and validates every promised default-output list field. */
	model_query<C extends ModelKey>(model: C, request: Readonly<Record<string, Json>>, mode: 'list'): Query<QueryAnswer<RowOf<C> & Row>>;
	/** Internal record-view read: the host selects and validates the complete default-output record. */
	model_query<C extends ModelKey>(model: C, request: Readonly<Record<string, Json>>, mode: 'record'): Query<QueryAnswer<RecordOf<C> & Row>>;
	/** Internal source-linked model branch; a request or local source keeps its own original producer instead. */
	source_query<S extends ViewSource>(source: S, request: Readonly<Record<string, Json>>): Query<QueryAnswer<SourceRow<S> & Partial<SourceColumns<S>>>>;
	/**
	 * Internal projection for an authored representation of a row read through `output` (absent: the view output); null
	 * leaves narrower authorized data with the native view.
	 */
	project_record<C extends ModelKey>(model: C, record: Row, output?: string): (RecordOf<C> & Row) | null;
	/** Without `by`, one row over the scope (`Values`); with `by`, a page of buckets (`Page<Values>`). */
	aggregate(model: string, args: Values & { readonly by: Value }): Query<Page<Values>>;
	aggregate(model: string, args: Value): Query<Values | Page<Values>>;
	/** A record's revisions, newest first, or from `at` (`{ instant } | { revision } | { before }`). */
	history<C extends ModelKey>(
		model: C,
		id: string,
		options: { at?: Json; output?: string; view: true }
	): Query<(HistorySnapshot & { readonly projection: (RecordOf<C> & Row) | null }) | null>;
	history(model: string, id: string, options?: { at?: Json; output?: string }): Query<readonly HistoryEntry[]>;
	/** With a unit, reactive (it changes at each minute, hour or day in the workspace zone); without, the page's open. */
	clock(unit?: 'minute' | 'hour' | 'day'): Clock;
	/** `query` with its rows' permissions; absent on a host that judges none, where a view leaves every control to the act. */
	permitted_query?(
		request: { readonly [path: string]: Json },
		scope: PermissionScope
	): PermittedQuery<QueryAnswer>;
	/** Whether deleting these records would commit, be held for approval or be refused: one read for them all. */
	delete_verdict?(model: string, ids: readonly string[]): Effect.Effect<'allow' | 'approve' | 'refuse', Error>;
	act(
		acts: Readonly<Record<string, Value>>,
		options?: { key?: string }
	): Effect.Effect<ActSuccess, ActFailure>;
	/**
	 * Per-record restore: `preview` says what taking a live record's own fields back to a past revision would
	 * write; `run` writes it as one update observed at `live`, recorded in history as restored from that revision.
	 */
	restore?: {
		preview(model: string, record: string, revision: number): Effect.Effect<RestorePreview, Error>;
		run(
			model: string,
			record: string,
			revision: number,
			live: number
		): Effect.Effect<ActSuccess, ActFailure>;
	};
	run(automation: string, input: Value | readonly Value[]): AutomationHandle;
	/** Native manual refresh/file transfer; these are never authored automation starts. */
	sync_control(model: string, sync: string, input: Value): RunHandle;
	/** `runs(automation, { where?, limit })`, filtered by the host before `limit` counts; absent until the client serves it (views then say so). */
	runs?(automation: string, options: { where?: RunsWhere; limit: number }): Live<Page<RunRow>>;
	file_url(ref: Pick<FileRef, 'id'>, options?: FileUrlOptions): string;
	/** The where check in the browser: each top-level condition and sort key kept or dropped alone. Absent → the view's own check. */
	decode?(
		model: string,
		q: { where?: Json; order_by?: Json }
	): { where: Json; order_by?: Json; dropped: readonly { path: string; message: string }[] };
	/** `filter.describe`: present only when the host binds `decisions` or `ai`; rejects when no filter could be built. */
	describe?:
		| ((
				model: string,
				text: string,
				fields?: readonly {
					name: string;
					label: string;
					kind: 'text' | 'number' | 'bool';
					optional?: boolean;
				}[],
				onStep?: (step: DescribeStep) => void
		  ) => Effect.Effect<{ where?: Json; order_by?: Json; steps?: readonly DescribeStep[] }, Error>)
		| undefined;
	/** `filter.options`: the same condition catalogue a description is offered, so the builder renders exactly what it may author. */
	options?(
		model: string,
		fields?: readonly {
			name: string;
			label: string;
			kind: 'text' | 'number' | 'bool';
			optional?: boolean;
		}[]
	): Effect.Effect<{ fields: readonly Offer[] }, Error>;
	approvals: {
		/** Decides the request's current step; `reason` is required for `reject` and `request_changes` (and a superseder's approve); the requester may `withdraw`. */
		decide(
			request_id: string,
			decision: { revision: number; decision: ApprovalDecision; reason?: string }
		): Effect.Effect<ActSuccess, ActFailure>;
		/** The approval view: the request, its steps and timeline, and what the viewer may do; `null` when not visible. */
		get(request_id: string): Effect.Effect<ApprovalView | null, Error>;
		/** The approval views the caller may see, open ones unless `all`, by `model`, `records` or request `ids`. */
		list(filter?: {
			model?: string;
			records?: readonly string[];
			ids?: readonly string[];
			all?: boolean;
		}): Effect.Effect<readonly ApprovalView[], Error>;
	};
	actor: Json;
	locale: string;
	t(key: string, vars?: { readonly [name: string]: string | number }): string;
};
