// The scoped browser client: reads and operations are Effects; current reads are Streams.
import {
	Clock,
	DateTime,
	Deferred,
	Effect,
	FiberMap,
	Option,
	Predicate,
	Queue,
	RcRef,
	Result,
	Schedule,
	Schema,
	Semaphore,
	Stream,
	SubscriptionRef
} from 'effect';
import type { HttpClient } from 'effect/http';
import { tick } from 'svelte';
import type { FileRef, Json } from '../decl/values.ts';
import type { ModelExposure } from '@norbital-ai/ui';
import { reactive_clock, reactive_query, run } from '@norbital-ai/ui/effect';
import type { FileUrlOptions } from '@norbital-ai/store/kind';
import {
	type ConvertSource,
	type PreviewPdfOptions,
	Unavailable,
	uuidv7
} from '@norbital-ai/host-api';
import type { Running } from '../decl/ctx.ts';
import { ActConflict, ActRefused, ProtocolFailed, ReadFailed } from '../decl/errors.ts';
import { writer } from '../decl/runtime/writer.ts';
import { DescribeTimeout, FAULT, TransportFailed } from '../decl/errors/browser.ts';
import { ActUnknown } from '../decl/errors/act.ts';
import { Refusal, message_text } from '../decl/errors/refusal.ts';
import type { ActOutcome, EngineActor } from '../engine/contracts.ts';
import {
	RestorePreviewSchema,
	answered_rows,
	ids_by_root,
	type PermissionScope,
	type RecordPermissions
} from '../protocol/record-contracts.ts';
import { ApprovalDecided, ApprovalViewSchema } from '../protocol/approval-view.ts';
import {
	HEADERS,
	PATHS,
	refusal_of_status,
	type Frame,
	type LiveBody,
	type PatchOp,
	type WireRead
} from '../protocol/wire.ts';
import {
	named_model,
	ActReply,
	DescribeStreamEvent,
	EngineActorSchema,
	LiveReply,
	QReply,
	WireError,
	type DescribeStep,
	type LocalFilterField
} from '../protocol/schema.ts';
import {
	liveStream,
	pageSignals,
	shareable,
	sharedSource,
	type EventSourceLike,
	type Hold,
	type Received,
	type SharedSource,
	type Signals
} from './stream.ts';
import { canonical, sha256_hex, to_hex } from '@norbital-ai/store/hash';
import type { PermittedQuery, ReadPermissions } from './page-fuselage.ts';
import { SAVED_UNREAD, UNFINISHED, failure_words, in_words } from './failure-words.ts';
import { memoReadValue, page_reads, row_text } from './read-value.ts';
import { read_wire, type ReadCatalog } from '../protocol/read-answer.ts';
import {
	act_output,
	call_output,
	job_receipt,
	type OperationOutputs
} from '../protocol/output-contract.ts';
import { browserTransport } from '../protocol/client.ts';
import { FileRefSchema, stored_file_url } from './file-ref.ts';
import { retained_answers } from './retained-answers.ts';
import { LINGER_DURATION, selectLingerEvictions } from './linger.kernel.ts';
import { discard_stream, take_stream } from './preboot.ts';

/**
 * The optional document bridge a fleet host uses to inspect mounted snapshot clients without a live stream.
 *
 * Set `window.fuselage_live_mode = 'snapshot'` before the page boots; once a client mounts, check that `fuselage_refresh`
 * exists and await it before inspecting the page (its absence means no snapshot client is mounted). There is no
 * polling interval. Page code can yield `ctx.refresh()` for the same re-read; a normal tab re-registers its views over
 * its stream instead. Queries keep a failure until a later good answer, so a refresh can recover them.
 *
 * @example
 * await window.fuselage_refresh?.();
 */
export interface PageSnapshotHost {
	/** Set before the page boots; absent or `stream` keeps normal browser streaming. */
	fuselage_live_mode?: 'stream' | 'snapshot';
	/** Installed read-only while snapshot clients are mounted; removed when the last client's scope closes.
	 * Resolves after their current queries consume refreshed answers and Svelte renders; read failures reject. */
	readonly fuselage_refresh?: () => Promise<void>;
}
declare global {
	interface Window extends PageSnapshotHost {}
}

export type FuselageConfig = {
	/** Native shape; source identity admission establishes the actor's declared names in this release. */
	actor: EngineActor | null;
	/** The policies the actor holds. */
	policies: readonly string[];
	/** The declared results of the automations this caller may start; every committed answer decodes against them. */
	operation_outputs: OperationOutputs;
	locale: string;
	tz?: string;
	messages?: Readonly<Record<string, string>>;
	base?: string;
	fetch?: typeof fetch;
	http_client?: HttpClient.HttpClient;
	open_stream?: (url: string) => EventSourceLike;
	/** A browser without streams reads on mount and explicit refresh, with no polling timer. */
	live?: NonNullable<PageSnapshotHost['fuselage_live_mode']>;
	signals?: Signals;
	uuid?: () => string;
	now?: () => string;
	initial_read?: (read: WireRead) => Json | undefined;
	catalog?: Readonly<Record<string, ModelExposure>>;
	read_catalog?: ReadCatalog;
	describe?: boolean;
	contract?: string;
	on_notice?: (notice: Row) => void;
	on_billing_paused?: () => void;
	/**
	 * The first registration waits for it, so the views the opening page asks for share one batch with those asked before
	 * them (the shell's own): the shell completes it once that page has mounted, or once it shows none.
	 */
	first_batch?: Effect.Effect<void>;
	/** Told, outside production, of an answer past 100 KB or 1,000 rows and of reads that took over two batches to show. */
	on_warning?: (message: string) => void;
};
type Row = { readonly [field: string]: Json };
type ErrorFrame = Extract<Frame, { t: 'error' }>;
const jsonArray = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
type Paint = { model: string; apply(page: Json): Json };
const UNJUDGED: ReadPermissions = { rows: {}, error: undefined };
type ViewState = {
	value: Json | undefined;
	error: ReadFailed | TransportFailed | undefined;
	sequence: number;
};
type ViewConsumer = {
	readonly fiberId: number;
	readonly delivered: SubscriptionRef.SubscriptionRef<number>;
	readonly validate: (value: Json) => ReadFailed | undefined;
};
type ViewPhase =
	| {
			readonly _tag: 'unregistered';
			readonly cached: Json | undefined;
			readonly cachedV?: number | undefined;
			readonly cachedEpoch?: string | undefined;
	  }
	| {
			readonly _tag: 'pending';
			readonly cached: Json | undefined;
			readonly cachedV?: number | undefined;
			readonly cachedEpoch?: string | undefined;
	  }
	| { readonly _tag: 'synced'; readonly v: number; readonly server: Json };
type ConnectionState =
	| { readonly _tag: 'idle' }
	| { readonly _tag: 'connecting' }
	| {
			readonly _tag: 'live';
			readonly conn: string;
			readonly led: boolean;
			readonly epoch?: string | undefined;
	  }
	| { readonly _tag: 'closed'; readonly release: string };
type View = {
	id: string;
	key: string;
	read: WireRead;
	phase: ViewPhase;
	consumers: Set<ViewConsumer>;
	holders: Set<string>;
	size: number;
	state: SubscriptionRef.SubscriptionRef<ViewState>;
	/** The permissions of its rows, apart from them: their arrival never moves the rows. */
	permissions: SubscriptionRef.SubscriptionRef<ReadPermissions>;
};
const viewServer = (view: View): Json | undefined =>
	view.phase._tag === 'synced' ? view.phase.server : view.phase.cached;
/** `known` with `latest` over it, of the rows `value` answers alone: a row that left takes its permissions along. */
const judgedRows = (
	view: Pick<WireRead, 'm' | 'a'>,
	value: Json | undefined,
	known: RecordPermissions,
	latest: RecordPermissions
): RecordPermissions =>
	Object.fromEntries(
		Object.entries(ids_by_root(answered_rows(value, named_model(view)))).map(([root, ids]) => [
			root,
			Object.fromEntries(
				ids.flatMap((id) => {
					const now = latest[root]?.[id],
						judged = now === undefined ? known[root]?.[id] : now;
					return judged === undefined ? [] : [[id, judged]];
				})
			)
		])
	);
const VIEWS = 500;
const HELD = 16 * 1024 * 1024;
/** An image's text and hash, worked out once though its registration names it and the server's `same` confirms it. */
const imprints = new WeakMap<object, { readonly text: string; readonly hash: string }>();
const imprint = (image: Json) => {
	const held = Predicate.isObject(image) ? imprints.get(image) : undefined;
	if (held !== undefined) return held;
	const text = JSON.stringify(image);
	const made = { text, hash: sha256_hex(text) };
	if (Predicate.isObject(image)) imprints.set(image, made);
	return made;
};
/** Outside production, an answer past these (`on_warning`), or content that took more batches to show. */
const HEAVY_BYTES = 100 * 1024;
const HEAVY_ROWS = 1_000;
const SETTLED_BATCHES = 2;
/** Failures that pass: a view they unregistered registers again, on the stream's own capped backoff. */
const TRANSIENT: ReadonlySet<string> = new Set(['transport', 'internal', 'busy']);
const transient = (error: ReadFailed | TransportFailed) =>
	error._tag === 'TransportFailed' || TRANSIENT.has(error.code);
const REREGISTER = Schedule.min([
	Schedule.exponential('500 millis'),
	Schedule.spaced('30 seconds')
]);
export const page_live_mode = (): NonNullable<PageSnapshotHost['fuselage_live_mode']> =>
	typeof window !== 'undefined' &&
	Object.getOwnPropertyDescriptor(window, 'fuselage_live_mode')?.value === 'snapshot'
		? 'snapshot'
		: 'stream';
const snapshot_refreshers = new Set<() => Effect.Effect<void, ReadFailed | TransportFailed>>();
const refresh_page: NonNullable<PageSnapshotHost['fuselage_refresh']> = () =>
	run(
		Effect.forEach([...snapshot_refreshers], (refresh) => refresh(), { discard: true }).pipe(
			Effect.andThen(Effect.promise(tick))
		)
	);
const FileAnswer = FileRefSchema;
const FilterStep = Schema.Union([
	Schema.Struct({ k: Schema.Literal('field'), name: Schema.String }),
	Schema.Struct({ k: Schema.Literal('is'), rel: Schema.String }),
	Schema.Struct({ k: Schema.Literal('arm'), rel: Schema.String, arm: Schema.String }),
	Schema.Struct({ k: Schema.Literals(['some', 'every', 'none']), rel: Schema.String }),
	Schema.Struct({ k: Schema.Literal('count'), rel: Schema.String }),
	Schema.Struct({
		k: Schema.Literal('agg'),
		rel: Schema.String,
		fn: Schema.Literals(['sum', 'avg', 'min', 'max']),
		of: Schema.String
	})
]);
const FilterArg = Schema.Union([
	Schema.Struct({ lit: Schema.Json }),
	Schema.Struct({ list: Schema.Array(Schema.Json) }),
	Schema.Struct({
		range: Schema.Tuple([Schema.Json, Schema.Json]),
		label: Schema.optionalKey(Schema.String)
	}),
	Schema.Struct({
		var: Schema.Literals(['actor.id', 'actor.email', 'actor.party', 'actor.teams'])
	})
]);
const FilterOptionsAnswer = Schema.Struct({
	fields: Schema.Array(
		Schema.Struct({
			label: Schema.String,
			path: Schema.Array(FilterStep),
			op: Schema.String,
			opLabel: Schema.String,
			kind: Schema.String,
			values: Schema.optionalKey(
				Schema.Array(Schema.Struct({ label: Schema.String, arg: FilterArg }))
			),
			sort: Schema.optionalKey(Schema.String)
		})
	)
});
const errorOf = Schema.decodeUnknownOption(WireError);
const decode = <A>(schema: Schema.Codec<A, unknown>, body: unknown) =>
	Schema.decodeUnknownEffect(schema)(body).pipe(
		Effect.mapError(() => new ProtocolFailed({ message: FAULT }))
	);
// Keep the wire fallback for unknown keys. The page has the viewer's catalogue, including workspace overrides.
function pageRefusal(
	outcome: Extract<ActOutcome, { kind: 'refused' }>,
	messages: FuselageConfig['messages']
) {
	const key = outcome.key;
	if (key === undefined || typeof messages?.[key] !== 'string') return new ActRefused(outcome);
	return new ActRefused({ ...outcome, message: message_text(messages, key, outcome.values) });
}
/** A held write and one past the person-wait (`running`, followed through `runs`) are answers; the rest fail. */
function settled(
	outcome: ActOutcome,
	config: FuselageConfig,
	about: readonly string[]
): Effect.Effect<
	Extract<ActOutcome, { kind: 'committed' | 'pending_approval' | 'running' }>,
	ActRefused | ActConflict | ActUnknown
> {
	switch (outcome.kind) {
		case 'committed':
		case 'pending_approval':
		case 'running':
			return Effect.succeed(outcome);
		case 'refused':
			return Effect.fail(in_words(pageRefusal(outcome, config.messages), config, { about }));
		case 'conflict':
			return Effect.fail(in_words(new ActConflict({ records: outcome.records }), config));
		case 'unknown':
			return Effect.fail(in_words(new ActUnknown({ invocation: outcome.invocation }), config));
	}
}
/** A committed operation already happened: an answer that breaks its declared result is a protocol failure, never a refusal. */
const declared = <A>(schema: () => Schema.Decoder<A>, output: Json, config: FuselageConfig) =>
	Effect.try({
		try: () => Schema.decodeUnknownSync(schema())(output),
		catch: (error) => error
	}).pipe(
		Effect.tapError((error) =>
			Effect.logWarning('An answer does not match its declared result', error)
		),
		Effect.mapError(() => in_words(new ProtocolFailed({ message: SAVED_UNREAD }), config))
	);
const committedAs =
	<A>(read: (output: Json) => Effect.Effect<A, ProtocolFailed>, message: string) =>
	(outcome: Effect.Success<ReturnType<typeof settled>>): Effect.Effect<A, ProtocolFailed> =>
		outcome.kind === 'committed'
			? read(outcome.output)
			: Effect.fail(new ProtocolFailed({ message }));
const isRow = (v: Json | undefined): v is Row => Predicate.isObject(v);
const list = (value: Json): readonly Json[] => (jsonArray(value) ? value : [value]);
const RELATION_OPS = ['create', 'update', 'delete', 'upsert', 'link', 'unlink'];
const PAINTED = new Set(['create', 'update', 'delete']);

const isRecord = (v: Json | undefined): v is Row => isRow(v) && !jsonArray(v);
type Container = 'page' | 'get';
function changed(target: Json, o: PatchOp, kind: Container): Json | undefined {
	if (kind === 'get') {
		if (o.op === 'remove') return isRecord(target) && target['id'] === o.id ? null : undefined;
		if (o.op === 'patch') {
			if (!isRecord(target) || target['id'] !== o.id) return undefined;
			const next: Record<string, Json> = { ...target, ...o.set };
			for (const k of o.unset ?? []) delete next[k];
			return next;
		}
		const row = o.op === 'upsert' && o.index === 0 ? o.row : undefined;
		return isRecord(row) && (target === null || (isRecord(target) && target['id'] === row['id']))
			? row
			: undefined;
	}
	const rows = isRecord(target) ? target['rows'] : undefined;
	if (!isRecord(target) || !jsonArray(rows)) return undefined;
	switch (o.op) {
		case 'patch': {
			const i = rows.findIndex((other) => isRecord(other) && other['id'] === o.id);
			const current = i < 0 ? undefined : rows[i];
			if (!isRecord(current)) return undefined;
			const updated: Record<string, Json> = { ...current, ...o.set };
			for (const k of o.unset ?? []) delete updated[k];
			return { ...target, rows: rows.with(i, updated) };
		}
		case 'upsert': {
			const row = o.row,
				id = isRecord(row) ? row['id'] : undefined;
			if (typeof id !== 'string') return undefined;
			const next = rows.filter((other) => !isRecord(other) || other['id'] !== id);
			if (o.index > next.length) return undefined;
			next.splice(o.index, 0, row);
			return { ...target, rows: next };
		}
		case 'remove': {
			const i = rows.findIndex((other) => isRecord(other) && other['id'] === o.id);
			return i < 0 ? undefined : { ...target, rows: rows.toSpliced(i, 1) };
		}
		case 'meta':
			return o.key === 'rows' ? undefined : { ...target, [o.key]: o.value };
		case 'unset': {
			if (o.key === 'rows' || !Object.hasOwn(target, o.key)) return undefined;
			const { [o.key]: _removed, ...rest } = target;
			return rest;
		}
	}
}
function within(
	value: Json,
	path: readonly string[],
	depth: number,
	o: PatchOp,
	kind: Container
): Json | undefined {
	const key = path[depth];
	if (key === undefined) return changed(value, o, kind);
	const child = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
	const next = child === undefined ? undefined : within(child, path, depth + 1, o, kind);
	return next === undefined || !isRecord(value) ? undefined : { ...value, [key]: next };
}
export function patched(
	value: Json | undefined,
	ops: readonly PatchOp[],
	kind: Container
): Json | undefined {
	let next = value;
	for (const o of ops) {
		if (next === undefined) return undefined;
		next = within(next, o.path, 0, o, kind);
	}
	return next;
}

const rootsOf = (read: WireRead): readonly string[] => {
	const named = named_model(read);
	if (named !== undefined) return [named];
	const request = read.m === 'view' ? read.a[0] : undefined;
	return isRow(request) ? Object.keys(request).filter((path) => !path.includes('.')) : [];
};
function paintOf(model: string, verb: string, input: Json, key: string): Paint {
	const rows = (v: Json, each: (rows: readonly Row[]) => readonly Row[]): Json => {
		const values = isRow(v) ? v['rows'] : undefined;
		if (!isRow(v) || !jsonArray(values) || !values.every(isRow)) return v;
		const painted = each(values);
		const total = v['total'];
		return typeof total === 'number'
			? { ...v, rows: painted, total: total + painted.length - values.length }
			: { ...v, rows: painted };
	};
	if (verb === 'create') {
		const created = list(input).map((x, i): Row => ({
			id: `pending:${key}:${i}`,
			...(isRow(x) ? x : {})
		}));
		return { model, apply: (v) => rows(v, (rs) => [...created, ...rs]) };
	}
	if (verb === 'delete') {
		const gone = new Set(
			list(input).flatMap((row) =>
				isRow(row) && isRow(row['target']) ? [String(row['target']['id'])] : []
			)
		);
		return {
			model,
			apply: (v) => rows(v, (rs) => rs.filter((r) => !gone.has(String(r['id']))))
		};
	}
	const sets = new Map<string, Row>();
	for (const x of list(input))
		if (isRow(x) && isRow(x['set'])) {
			// a nested relation op is painted by its own rows' views, never merged as a field
			const set = Object.fromEntries(
				Object.entries(x['set']).filter(
					([, v]) => !(isRow(v) && Object.keys(v).some((k) => RELATION_OPS.includes(k)))
				)
			);
			if (isRow(x['target'])) sets.set(String(x['target']['id']), set);
		}
	return {
		model,
		apply: (v) =>
			rows(v, (rs) =>
				rs.map((r) => (sets.has(String(r['id'])) ? { ...r, ...sets.get(String(r['id'])) } : r))
			)
	};
}

export const create_fuselage = (config: FuselageConfig) =>
	Effect.gen(function* () {
		const actor = yield* decode(Schema.NullOr(EngineActorSchema), config.actor);
		const live_mode = config.live ?? page_live_mode();
		const base = config.base ?? '';
		const transport = browserTransport(config);
		const uuid = config.uuid ?? uuidv7;
		const views = new Map<string, View>();
		/** Dormant views currently lingering live-subscribed (oldest first), bounded by `selectLingerEvictions`. */
		const dormant = new Map<string, number>();
		const retained = yield* retained_answers;
		const paints = new Set<Paint>();
		const waiters = new Map<Deferred.Deferred<void>, number>();
		const grace = yield* FiberMap.make<string, void, never>();
		const retries = yield* FiberMap.make<string, void, never>();
		const reconnects = yield* Queue.sliding<void>(1);
		const holds = yield* Queue.unbounded<Hold>();
		const status = yield* SubscriptionRef.make<SyncStatus>('idle');
		const refresh_lock = yield* Semaphore.make(1);
		const live = `${base}${PATHS.live}`;
		// a page's own stream is shared with the browser's other tabs (`sharedSource`); a given `open_stream` is not
		const shared = live_mode !== 'snapshot' && config.open_stream === undefined && shareable();
		// Tabs share a view only within one release contract, actor, catalog and operations: equivalent reads there are
		// one id, and so one registration on the leading tab's connection. The boot's catalogs are a few hundred KB, the
		// same bytes for every tab of one release and caller as decoded: hashed natively, off the main thread, never sorted.
		const group = shared
			? to_hex(
					new Uint8Array(
						yield* Effect.promise(() =>
							crypto.subtle.digest(
								'SHA-256',
								new TextEncoder().encode(
									JSON.stringify([
										config.contract,
										config.actor,
										config.catalog,
										config.read_catalog,
										config.operation_outputs
									])
								)
							)
						)
					)
				)
			: '';
		const keyOf = (read: WireRead) =>
			shared ? `s${sha256_hex(`${group}${canonical(read)}`)}` : canonical(read);
		let connState: ConnectionState = { _tag: 'idle' },
			applied = 0,
			n = 0,
			generation = 0;
		// this tab's part in the shared connection
		let link: SharedSource | undefined;
		const syncStatus = () =>
			SubscriptionRef.set(
				status,
				connState._tag === 'closed' ? 'closed' : views.size === 0 ? 'idle' : connState._tag
			);
		let noticeVersion = -1;
		const noticeIds = new Set<string>();
		const validate = (view: View, value: Json): ReadFailed | undefined => {
			for (const consumer of view.consumers) {
				const failure = consumer.validate(value);
				if (failure !== undefined) return failure;
			}
			return undefined;
		};
		const shown = (view: View) => {
			let value = viewServer(view);
			if (value !== undefined)
				for (const paint of paints)
					if (isRow(value) && rootsOf(view.read).includes(paint.model)) {
						const next: Json =
							named_model(view.read) === undefined
								? { ...value, [paint.model]: paint.apply(value[paint.model] ?? null) }
								: paint.apply(value);
						// A partial create cannot invent the defaults or computed values of a typed row.
						if (validate(view, next) === undefined) value = next;
					}
			return value;
		};
		const notify = (view: View, error?: ReadFailed | TransportFailed) =>
			SubscriptionRef.modify(view.state, (state) => {
				const sequence = state.sequence + 1;
				return [sequence, { value: shown(view), error, sequence }] as const;
			});
		const permitted = (view: View, latest: RecordPermissions) =>
			SubscriptionRef.update(view.permissions, ({ rows }) => ({
				rows: judgedRows(view.read, viewServer(view), rows, latest),
				error: undefined
			}));
		const unjudged = (view: View, error: ReadFailed | TransportFailed) =>
			SubscriptionRef.update(view.permissions, ({ rows }) => ({ rows, error }));
		const delivered = (view: View, sequence: number, initiatingFiber?: number) =>
			Effect.forEach(
				[...view.consumers].filter((consumer) => consumer.fiberId !== initiatingFiber),
				(consumer) =>
					SubscriptionRef.changes(consumer.delivered).pipe(
						Stream.filter((seen) => seen >= sequence),
						Stream.take(1),
						Stream.runDrain
					),
				{ concurrency: 'unbounded', discard: true }
			);
		const repaint = (model: string, initiatingFiber: number) =>
			Effect.gen(function* () {
				const changed = yield* Effect.forEach(
					[...views.values()].filter((view) => rootsOf(view.read).includes(model)),
					(view) =>
						SubscriptionRef.get(view.state).pipe(
							Effect.flatMap((state) => notify(view, state.error)),
							Effect.map((sequence) => ({ view, sequence }))
						)
				);
				yield* Effect.forEach(
					changed,
					({ view, sequence }) => delivered(view, sequence, initiatingFiber),
					{
						concurrency: 'unbounded',
						discard: true
					}
				);
			});

		const visible = (initiatingFiber?: number) =>
			Effect.suspend(() =>
				Effect.forEach(
					[...views.values()],
					(view) =>
						SubscriptionRef.get(view.state).pipe(
							Effect.flatMap((state) => delivered(view, state.sequence, initiatingFiber))
						),
					{ concurrency: 'unbounded', discard: true }
				)
			);

		const advance = (version: number) =>
			Effect.gen(function* () {
				applied = Math.max(applied, version);
				for (const [waiter, target] of waiters)
					if (applied >= target) yield* Deferred.succeed(waiter, undefined);
			});
		/** On the leading tab, a view only other tabs hold: no consumer here reads it. */
		const others = (view: View) => view.consumers.size === 0 && view.holders.size > 0;
		/** Past `HELD` of images kept for other tabs alone, this one goes; a tab attaching it registers it again. */
		const fits = (view: View) => {
			if (viewServer(view) === undefined || !others(view)) return;
			let held = 0;
			for (const other of views.values())
				if (viewServer(other) !== undefined && others(other)) held += other.size;
			if (held > HELD) view.phase = { _tag: 'unregistered', cached: undefined };
		};
		/** One registration of a view a failure unregistered: done at its next answer, failing while its failure passes. */
		const reregister = (view: View) =>
			Effect.gen(function* () {
				if (views.get(view.id) !== view || view.phase._tag !== 'unregistered') return;
				const { sequence } = yield* SubscriptionRef.get(view.state);
				yield* register([view]);
				const next = yield* SubscriptionRef.changes(view.state).pipe(
					Stream.filter((state) => state.sequence > sequence),
					Stream.runHead
				);
				const error = Option.isSome(next) ? next.value.error : undefined;
				if (error !== undefined && transient(error)) return yield* Effect.fail(error);
			});
		/**
		 * The view is no longer registered: its consumers hear why. A failure that passes (`TRANSIENT`) registers it again on
		 * a backoff until it answers; any other waits for a later consumer.
		 */
		const failed = (frame: ErrorFrame) =>
			Effect.gen(function* () {
				const view = views.get(frame.view);
				if (view === undefined) return;
				view.phase = { _tag: 'unregistered', cached: undefined };
				yield* retained.drop(view.key);
				yield* notify(
					view,
					in_words(new ReadFailed({ code: frame.code, message: frame.message }), config)
				);
				if (TRANSIENT.has(frame.code))
					yield* FiberMap.run(
						retries,
						view.id,
						Effect.sleep('500 millis').pipe(
							Effect.andThen(
								reregister(view).pipe(Effect.retry({ schedule: REREGISTER, while: transient }))
							),
							// the failure that ends the retries stays on the view, where its consumers read it
							Effect.tapCause(Effect.logWarning),
							Effect.ignore
						),
						{ onlyIfMissing: true }
					);
			});
		/** The leading tab passes each frame on once applied: a tab attaching meanwhile has its image before any later one. */
		const relay = (frame: Frame, data: string) =>
			Effect.sync(() => {
				if (connState._tag === 'live' && connState.led) link?.relay(data, frame.t === 'hello');
			});
		const pendingAdd = new Set<View>();
		const pendingDrop = new Set<string>();
		// what the workspace's author is told outside production (`on_warning`): a heavy answer, once a read; and the
		// batches the reads took since the page last had every answer it shows
		const warned = new Set<string>();
		let batches = 0;
		const weigh = (view: View) => {
			const warn = config.on_warning;
			if (warn === undefined || view.phase._tag !== 'synced' || warned.has(view.key)) return;
			const rows = answered_rows(view.phase.server, named_model(view.read)).length;
			if (view.size <= HEAVY_BYTES && rows <= HEAVY_ROWS) return;
			warned.add(view.key);
			warn(
				`A live read answers ${Math.round(view.size / 1024)} KB in ${rows} rows; past 100 KB or 1,000 rows it slows every page that shows it. Narrow its fields, filter or page it: ${JSON.stringify(view.read).slice(0, 400)}`
			);
		};
		const rest = () => {
			const warn = config.on_warning;
			if (warn === undefined || batches === 0) return;
			for (const view of views.values())
				if (view.consumers.size > 0 && view.phase._tag !== 'synced') return;
			if (batches > SETTLED_BATCHES)
				warn(
					`The page's reads went in ${batches} registration batches before its content showed: a read asked only once another has answered costs a round trip more. Ask for them together.`
				);
			batches = 0;
		};
		const register = (add: readonly View[], drop: readonly string[] = []): Effect.Effect<void> =>
			Effect.gen(function* () {
				const current = connState;
				if (current._tag !== 'live' || (add.length === 0 && drop.length === 0)) return;
				const { conn, led } = current;
				// a tab that has just taken the shared connection over registers every view on its own hello
				if (link?.leads === true && !led) return;
				const registeredGeneration = generation;
				// registered here, a view no longer waits in the next batch: a refusal it meets meanwhile is not asked again
				const liveEpoch = current.epoch;
				for (const view of add) {
					const cachedV = view.phase._tag === 'synced' ? view.phase.v : view.phase.cachedV;
					const cachedEpoch = view.phase._tag === 'synced' ? liveEpoch : view.phase.cachedEpoch;
					view.phase = {
						_tag: 'pending',
						cached: viewServer(view),
						...(cachedV === undefined ? {} : { cachedV }),
						...(cachedEpoch === undefined ? {} : { cachedEpoch })
					};
					pendingAdd.delete(view);
				}
				// a following tab's views are the leading tab's to register
				if (link !== undefined && !led)
					return link.hold(
						add.map((view) => ({ view: view.id, read: view.read })),
						drop
					);
				const body: LiveBody = {
					conn,
					drop,
					add: add.map((view) => {
						const image = viewServer(view);
						const sinceV = view.phase._tag === 'pending' ? view.phase.cachedV : undefined;
						const viewEpoch = view.phase._tag === 'pending' ? view.phase.cachedEpoch : undefined;
						const canCatchUp =
							image !== undefined &&
							sinceV !== undefined &&
							viewEpoch !== undefined &&
							liveEpoch !== undefined &&
							viewEpoch === liveEpoch;
						return {
							view: view.id,
							read: view.read,
							...(image === undefined ? {} : { known: imprint(image).hash }),
							...(canCatchUp ? { since_v: sinceV, epoch: viewEpoch } : {})
						};
					})
				};
				if (add.length > 0) batches++;
				const answer = yield* transport.request('POST', PATHS.live, body).pipe(
					Effect.flatMap((response) => {
						const refusal = errorOf(response.body);
						return Option.isSome(refusal)
							? Effect.succeed(add.map((view) => ({ view: view.id, ...refusal.value.error })))
							: decode(LiveReply, response.body).pipe(Effect.map((reply) => reply.errors));
					}),
					Effect.result
				);
				if (generation !== registeredGeneration) return;
				const errors =
					answer._tag === 'Failure'
						? add.map((view) => ({
								view: view.id,
								code: 'transport',
								message: answer.failure.message
							}))
						: answer.success;
				if (
					errors.some(
						(error) => error.code === 'not_found' && error.message === 'the live connection is gone'
					)
				) {
					generation++;
					if (connState._tag !== 'closed') {
						connState = views.size === 0 ? { _tag: 'idle' } : { _tag: 'connecting' };
					}
					for (const view of views.values()) {
						const prevV = view.phase._tag === 'synced' ? view.phase.v : view.phase.cachedV;
						const prevEpoch = view.phase._tag === 'synced' ? liveEpoch : view.phase.cachedEpoch;
						view.phase = {
							_tag: 'unregistered',
							cached: viewServer(view),
							...(prevV === undefined ? {} : { cachedV: prevV }),
							...(prevEpoch === undefined ? {} : { cachedEpoch: prevEpoch })
						};
					}
					yield* Queue.offer(reconnects, undefined);
					return;
				}
				// a view whose registration failed hears it, on every tab holding it, instead of waiting for frames that
				// never come
				for (const error of errors) {
					const frame: ErrorFrame = { t: 'error', ...error };
					yield* failed(frame);
					yield* relay(frame, JSON.stringify(frame));
				}
			}).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
		const make = (id: string, key: string, read: WireRead) =>
			Effect.gen(function* () {
				const state = yield* SubscriptionRef.make<ViewState>({
					value: undefined,
					error: undefined,
					sequence: 0
				});
				const saved = yield* retained.take(key);
				const view: View = {
					id,
					key,
					read,
					phase: {
						_tag: 'unregistered',
						cached: saved?.value,
						...(saved?.v === undefined ? {} : { cachedV: saved.v }),
						...(saved?.epoch === undefined ? {} : { cachedEpoch: saved.epoch })
					},
					consumers: new Set(),
					holders: new Set(),
					size: 0,
					state,
					permissions: yield* SubscriptionRef.make(UNJUDGED)
				};
				views.set(id, view);
				return view;
			});
		// once: the first batch waits for the opening page's views (`first_batch`), then every batch goes as it fills
		const opened = yield* Effect.cached(config.first_batch ?? Effect.void);
		const scheduleSync = () =>
			FiberMap.run(
				grace,
				'__sync_batch__',
				Effect.gen(function* () {
					yield* opened;
					while (pendingAdd.size > 0 || pendingDrop.size > 0) {
						yield* Effect.yieldNow;
						const add = [...pendingAdd].filter(
							(view) => view.phase._tag === 'unregistered' && views.get(view.id) === view
						);
						const drop = [...pendingDrop];
						pendingAdd.clear();
						pendingDrop.clear();
						if (add.length > 0 || drop.length > 0) yield* register(add, drop);
					}
				}),
				{ onlyIfMissing: true }
			).pipe(Effect.asVoid);
		const enqueueRegister = (view: View) => {
			pendingDrop.delete(view.id);
			pendingAdd.add(view);
			return scheduleSync();
		};
		const enqueueDrop = (id: string) => {
			for (const view of pendingAdd) if (view.id === id) pendingAdd.delete(view);
			pendingDrop.add(id);
			return scheduleSync();
		};
		const release = (view: View, fromGrace = false) =>
			Effect.gen(function* () {
				dormant.delete(view.id);
				views.delete(view.id);
				if (!fromGrace) yield* FiberMap.remove(grace, view.id);
				yield* FiberMap.remove(retries, view.id);
				const liveEpoch = connState._tag === 'live' ? connState.epoch : undefined;
				const savedV = view.phase._tag === 'synced' ? view.phase.v : view.phase.cachedV;
				const savedEpoch = view.phase._tag === 'synced' ? liveEpoch : view.phase.cachedEpoch;
				yield* retained.save(
					view.key,
					connState._tag === 'closed' ? undefined : viewServer(view),
					connState._tag === 'closed'
						? undefined
						: {
								...(savedV === undefined ? {} : { v: savedV }),
								...(savedEpoch === undefined ? {} : { epoch: savedEpoch })
							}
				);
				if (view.phase._tag !== 'unregistered') yield* enqueueDrop(view.id);
				if (views.size === 0 && connState._tag !== 'closed') yield* syncStatus();
			});
		const settle = (view: View) =>
			Effect.suspend(() =>
				views.get(view.id) !== view || view.consumers.size > 0
					? Effect.void
					: view.holders.size > 0
						? Effect.sync(() => {
								dormant.delete(view.id);
								fits(view);
							})
						: release(view, true)
			);
		/**
		 * A view with no consumer stays live-subscribed for `LINGER_DURATION` (5 min) under a strict LRU byte/count cap,
		 * eliminating redundant re-queries on tab hops while bounding dormant memory.
		 */
		const linger = (view: View) =>
			Effect.gen(function* () {
				dormant.delete(view.id);
				dormant.set(view.id, view.size);
				const evicted = selectLingerEvictions(
					[...dormant.entries()].map(([id, bytes]) => ({ id, bytes }))
				);
				for (const id of evicted) {
					dormant.delete(id);
					if (id === view.id) continue;
					const victim = views.get(id);
					if (victim !== undefined && victim.consumers.size === 0 && victim.holders.size === 0) {
						yield* release(victim);
					}
				}
				if (evicted.includes(view.id) && view.consumers.size === 0 && view.holders.size === 0) {
					yield* release(view);
					return;
				}
				yield* FiberMap.run(
					grace,
					view.id,
					Effect.sleep(LINGER_DURATION).pipe(Effect.andThen(settle(view)))
				);
			});
		/** A tab lets views go: one it detached (after its own grace) goes now; one a gone tab held waits out the grace. */
		const unhold = (tab: string, ids: readonly string[], wait: boolean) =>
			Effect.forEach(
				ids,
				(id) => {
					const view = views.get(id);
					return view === undefined ||
						!view.holders.delete(tab) ||
						view.holders.size > 0 ||
						view.consumers.size > 0 ||
						FiberMap.hasUnsafe(grace, id)
						? Effect.void
						: wait
							? linger(view)
							: release(view, true);
				},
				{ discard: true }
			);
		/**
		 * On the leading tab, between frames: a tab attaching a view is sent its current image, or the view is registered
		 * once on this connection (its answer reaches every tab); a view already waiting for its answer only gains the tab.
		 */
		const hold = (item: Hold) =>
			Effect.gen(function* () {
				const leader = link;
				if (connState._tag !== 'live' || !connState.led || leader === undefined) return;
				if ('gone' in item) return yield* unhold(item.gone, [...views.keys()], true);
				if ('detach' in item) return yield* unhold(item.tab, item.detach, false);
				const fresh: View[] = [];
				for (const attached of item.attach) {
					let view = views.get(attached.view);
					if (view === undefined && views.size < VIEWS)
						view = yield* make(attached.view, attached.view, attached.read);
					if (view === undefined) {
						const refusal: ErrorFrame = {
							t: 'error',
							view: attached.view,
							code: 'too_many_subscriptions',
							message: `a connection holds at most ${VIEWS} live views`
						};
						leader.send(item.tab, JSON.stringify(refusal));
						continue;
					}
					view.holders.add(item.tab);
					if (view.phase._tag === 'synced') {
						const image: Frame = {
							t: 'answer',
							view: view.id,
							v: view.phase.v,
							value: view.phase.server
						};
						const data = JSON.stringify(image);
						view.size = data.length;
						leader.send(item.tab, data);
						const permissions = yield* SubscriptionRef.get(view.permissions);
						if (permissions !== UNJUDGED) {
							const rows: Frame = { t: 'permissions', view: view.id, rows: permissions.rows };
							leader.send(item.tab, JSON.stringify(rows));
						}
					} else if (view.phase._tag === 'unregistered') fresh.push(view);
				}
				yield* register(fresh).pipe(Effect.forkScoped({ startImmediately: true }));
			});
		const receiveNotices = (
			frame: Extract<Frame, { t: 'answer' | 'delta' }>,
			view: View | undefined
		) => {
			if (
				view !== undefined &&
				// a view held for other tabs alone notifies there
				!others(view) &&
				view.read.m === 'inbox' &&
				(view.phase._tag !== 'synced' || frame.v > view.phase.v) &&
				frame.v >= noticeVersion
			) {
				if (frame.v > noticeVersion) {
					noticeVersion = frame.v;
					noticeIds.clear();
				}
				for (const notice of frame.arrivals ?? [])
					if (isRow(notice) && typeof notice['id'] === 'string' && !noticeIds.has(notice['id'])) {
						noticeIds.add(notice['id']);
						config.on_notice?.(notice);
					}
			}
		};
		const apply = (frame: Frame, data: string) =>
			Effect.gen(function* () {
				const view = 'view' in frame ? views.get(frame.view) : undefined;
				switch (frame.t) {
					case 'hello': {
						// this client has its connection: the document's stream, unless it was the one taken, goes
						discard_stream();
						generation++;
						noticeVersion = frame.v;
						noticeIds.clear();
						const prevEpoch = connState._tag === 'live' ? connState.epoch : undefined;
						// the leading tab's own stream, not one it heard while it followed
						connState = {
							_tag: 'live',
							conn: frame.conn,
							led: link === undefined || link.own === data,
							...(frame.epoch === undefined ? {} : { epoch: frame.epoch })
						};
						applied = frame.v;
						yield* SubscriptionRef.set(status, 'live');
						const epochChanged =
							frame.epoch !== undefined && prevEpoch !== undefined && frame.epoch !== prevEpoch;
						if (epochChanged) yield* retained.clear;
						for (const item of views.values()) {
							const itemV = item.phase._tag === 'synced' ? item.phase.v : item.phase.cachedV;
							const itemEpoch = item.phase._tag === 'synced' ? prevEpoch : item.phase.cachedEpoch;
							item.phase = {
								_tag: 'unregistered',
								cached: epochChanged ? undefined : viewServer(item),
								...(!epochChanged && itemV !== undefined ? { cachedV: itemV } : {}),
								...(!epochChanged && itemEpoch !== undefined ? { cachedEpoch: itemEpoch } : {})
							};
						}
						// every view registers again, never waiting on a batch the previous connection still holds; the first
						// waits for the opening page's views (`first_batch`), and takes every view asked for meanwhile
						yield* opened.pipe(
							Effect.andThen(
								Effect.suspend(() =>
									register([...views.values()].filter((item) => item.phase._tag === 'unregistered'))
								)
							),
							Effect.forkScoped({ startImmediately: true })
						);
						return;
					}
					case 'answer':
						receiveNotices(frame, view);
						if (view !== undefined) {
							if (view.phase._tag === 'synced' && frame.v < view.phase.v)
								return yield* advance(frame.v);
							const failure = validate(view, frame.value);
							if (failure !== undefined) {
								yield* notify(view, failure);
								view.phase = { _tag: 'unregistered', cached: undefined };
								return yield* advance(frame.v);
							}
							view.phase = { _tag: 'synced', v: frame.v, server: frame.value };
							view.size = data.length;
							fits(view);
							yield* notify(view);
						}
						return yield* advance(frame.v);
					case 'same':
						if (view !== undefined) {
							if (view.phase._tag === 'synced' && frame.v < view.phase.v)
								return yield* advance(frame.v);
							const image = viewServer(view);
							const known = image === undefined ? undefined : imprint(image);
							if (image === undefined || known?.hash !== frame.known) {
								view.phase = { _tag: 'unregistered', cached: undefined };
								// never waited on: the other views' frames go on while this one registers again
								yield* register([view]).pipe(Effect.forkScoped({ startImmediately: true }));
								return;
							}
							const failure = validate(view, image);
							if (failure !== undefined) {
								view.phase = { _tag: 'unregistered', cached: undefined };
								yield* notify(view, failure);
							} else {
								view.phase = { _tag: 'synced', v: frame.v, server: image };
								view.size = known?.text.length ?? 0;
								fits(view);
								yield* notify(view);
							}
						}
						return yield* advance(frame.v);
					case 'delta': {
						// its base is the image the view's previous frame left, whatever its `v`; a view with no image, or one
						// waiting for the whole answer of its registration, ignores it
						if (view === undefined || view.phase._tag !== 'synced') return yield* advance(frame.v);
						const next = patched(view.phase.server, frame.ops, 'page');
						if (next === undefined) {
							view.phase = { _tag: 'unregistered', cached: undefined };
							yield* register([view]).pipe(Effect.forkScoped({ startImmediately: true }));
							return;
						}
						const failure = validate(view, next);
						if (failure !== undefined) {
							yield* notify(view, failure);
							view.phase = { _tag: 'unregistered', cached: undefined };
							yield* register([view]).pipe(Effect.forkScoped({ startImmediately: true }));
							return;
						}
						receiveNotices(frame, view);
						view.phase = { _tag: 'synced', v: frame.v, server: next };
						view.size = Math.max(0, view.size + data.length);
						fits(view);
						yield* notify(view);
						return yield* advance(frame.v);
					}
					case 'error':
						return yield* failed(frame);
					case 'permissions':
						if (view !== undefined) yield* permitted(view, frame.rows);
						return;
					case 'unjudged':
						if (view !== undefined)
							yield* unjudged(
								view,
								in_words(new ReadFailed({ code: frame.code, message: frame.message }), config)
							);
						return;
					case 'v':
						return yield* advance(frame.v);
					case 'close':
						connState = { _tag: 'closed', release: frame.release };
						dormant.clear();
						yield* FiberMap.clear(grace);
						yield* retained.clear;
						for (const current of views.values())
							current.phase = { _tag: 'unregistered', cached: undefined };
						yield* syncStatus();
						return;
				}
			});
		const onFrame = ({ message, data }: Received) =>
			apply(message, data).pipe(
				Effect.andThen(relay(message, data)),
				Effect.andThen(
					Effect.sync(() => {
						const view = 'view' in message ? views.get(message.view) : undefined;
						if (view !== undefined) weigh(view);
						rest();
					})
				)
			);
		// the stream the document opened (`preboot.ts`) is the first connection's, hello and all, when it is still open
		const open = () => take_stream(live) ?? new EventSource(live, { withCredentials: true });
		// The one connection: every streaming consumer holds it, and it outlives the last one by 30 s. Its frames are
		// applied in order as they arrive, by one fiber, with no buffer per consumer to fall behind in; a link that fails
		// or sends an invalid frame reconnects, and the next `hello` registers every view again. On the leading tab that
		// fiber takes the other tabs' holds between frames.
		const connection = yield* RcRef.make({
			acquire: liveStream(
				() => {
					if (config.open_stream !== undefined) return config.open_stream(live);
					if (!shared) return open();
					const source = sharedSource(live, open);
					source.onhold = (item) => Queue.offerUnsafe(holds, item);
					link = source;
					return source;
				},
				Effect.gen(function* () {
					if (connState._tag !== 'closed') {
						connState = views.size === 0 ? { _tag: 'idle' } : { _tag: 'connecting' };
					}
					generation++;
					for (const view of views.values()) {
						view.phase = { _tag: 'unregistered', cached: viewServer(view) };
						view.holders.clear();
					}
					// what was held for other tabs alone waits out the grace: they attach again on the next leader's hello
					for (const view of views.values())
						if (view.consumers.size === 0 && !FiberMap.hasUnsafe(grace, view.id))
							yield* linger(view);
					for (const waiter of waiters.keys()) yield* Deferred.succeed(waiter, undefined);
					yield* syncStatus();
				}),
				config.signals ?? pageSignals(),
				Queue.take(reconnects)
			).pipe(
				Stream.merge(Stream.fromQueue(holds)),
				Stream.runForEach((item) => ('message' in item ? onFrame(item) : hold(item))),
				Effect.forkScoped
			),
			idleTimeToLive: '30 seconds'
		});
		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				for (const view of views.values())
					for (const consumer of view.consumers)
						yield* SubscriptionRef.set(consumer.delivered, Infinity);
				views.clear();
				for (const waiter of waiters.keys()) yield* Deferred.succeed(waiter, undefined);
				connState = { _tag: 'idle' };
				yield* syncStatus();
			})
		);
		const caughtUp = (version: number, initiatingFiber?: number) =>
			Effect.gen(function* () {
				if (live_mode === 'snapshot')
					return yield* refresh(initiatingFiber).pipe(
						Effect.tapError(Effect.logWarning),
						Effect.ignore
					);
				if (connState._tag === 'live' && applied < version) {
					const waiter = yield* Deferred.make<void>();
					waiters.set(waiter, version);
					yield* Deferred.await(waiter).pipe(
						Effect.timeoutOption('5 seconds'),
						Effect.ensuring(
							Effect.sync(() => {
								waiters.delete(waiter);
							})
						)
					);
				}
				if (connState._tag === 'live') yield* visible(initiatingFiber);
			});
		const asked = (read: WireRead) =>
			Effect.gen(function* () {
				const response = yield* transport.request('POST', PATHS.q, { reads: [read] });
				const refusal = errorOf(response.body);
				if (Option.isSome(refusal)) return yield* Effect.fail(new ReadFailed(refusal.value.error));
				const body = yield* decode(QReply, response.body).pipe(
					Effect.mapError((error) => new ReadFailed({ code: 'protocol', message: error.message }))
				);
				const value = body.answers[0];
				if (value === undefined)
					return yield* Effect.fail(
						new ReadFailed({ code: 'protocol', message: 'The host returned no read answer.' })
					);
				return { value, permissions: body.permissions?.[0] ?? {} };
			}).pipe(Effect.mapError((error) => in_words(error, config)));
		/** One read's rows; what it asks of their permissions never holds them back. */
		const answer = ({ m, a }: WireRead) => asked({ m, a }).pipe(Effect.map(({ value }) => value));
		const read_view = (view: View) =>
			Effect.gen(function* () {
				const before = yield* SubscriptionRef.get(view.state);
				const result = yield* Effect.result(answer(view.read));
				const current = yield* SubscriptionRef.get(view.state);
				if (current.sequence !== before.sequence || views.get(view.id) !== view) return;
				if (Result.isFailure(result)) {
					yield* notify(view, result.failure);
					return yield* Effect.fail(result.failure);
				}
				const failure = validate(view, result.success);
				if (failure !== undefined) {
					yield* notify(view, failure);
					return yield* Effect.fail(failure);
				}
				const currentServer = viewServer(view);
				const unchanged =
					current.error === undefined &&
					currentServer !== undefined &&
					JSON.stringify(currentServer) === JSON.stringify(result.success);
				view.phase = {
					_tag: 'synced',
					v: applied,
					server: unchanged ? currentServer : result.success
				};
				if (!unchanged) yield* notify(view);
			});
		/** Without a stream, the rows' permissions are a request of their own once the rows show. */
		const judge_view = (view: View) =>
			view.read.permissions === undefined
				? Effect.void
				: asked(view.read).pipe(
						Effect.matchEffect({
							onFailure: (error) => unjudged(view, error),
							onSuccess: ({ permissions }) => permitted(view, permissions)
						})
					);
		const refresh = (initiating_fiber?: number) =>
			Effect.gen(function* () {
				const active = [...views.values()].filter((view) => view.consumers.size > 0);
				if (live_mode === 'snapshot') {
					const results = yield* refresh_lock.withPermit(
						Effect.forEach(active, (view) => Effect.result(read_view(view)))
					);
					yield* visible(initiating_fiber);
					for (const result of results)
						if (Result.isFailure(result)) return yield* Effect.fail(result.failure);
					return yield* Effect.forEach(active, judge_view, {
						concurrency: 'unbounded',
						discard: true
					});
				}
				if (active.length === 0) return;
				if (connState._tag === 'closed')
					return yield* Effect.fail(
						new ReadFailed({
							code: 'closed',
							message: 'The workspace release has changed. Reopen the page.'
						})
					);
				const before = yield* Effect.forEach(active, (view) =>
					SubscriptionRef.get(view.state).pipe(
						Effect.map((state) => ({ view, sequence: state.sequence }))
					)
				);
				if (connState._tag !== 'live') yield* Queue.offer(reconnects, undefined);
				else yield* register(active);
				const updated = yield* Effect.forEach(
					before,
					({ view, sequence }) =>
						SubscriptionRef.changes(view.state).pipe(
							Stream.filter((state) => state.sequence > sequence),
							Stream.take(1),
							Stream.runHead
						),
					{ concurrency: 'unbounded' }
				).pipe(Effect.timeoutOption('5 seconds'));
				if (Option.isNone(updated))
					return yield* Effect.fail(
						new ReadFailed({
							code: 'transport',
							message: 'The workspace did not finish refreshing. Try again.'
						})
					);
				yield* visible(initiating_fiber);
				for (const state of updated.value)
					if (Option.isSome(state) && state.value.error !== undefined)
						return yield* Effect.fail(state.value.error);
			}).pipe(Effect.mapError((error) => in_words(error, config)));
		if (live_mode === 'snapshot' && typeof window !== 'undefined') {
			const owned_refresh = () => Effect.fiberId.pipe(Effect.flatMap(refresh));
			snapshot_refreshers.add(owned_refresh);
			Object.defineProperty(window, 'fuselage_refresh', {
				configurable: true,
				value: refresh_page
			});
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					snapshot_refreshers.delete(owned_refresh);
					if (
						snapshot_refreshers.size === 0 &&
						Object.getOwnPropertyDescriptor(window, 'fuselage_refresh')?.value === refresh_page
					)
						Reflect.deleteProperty(window, 'fuselage_refresh');
				})
			);
		}
		/** A read's decoder, its failure in the reader's words. */
		const reading = <A>(schema: () => Schema.Decoder<A>) => {
			const read = memoReadValue(schema);
			return (value: unknown) => Result.mapError(read(value), (error) => in_words(error, config));
		};
		const q = <A>(
			method: WireRead['m'],
			args: readonly Json[],
			schema: () => Schema.Decoder<A>,
			scope?: PermissionScope
		): PermittedQuery<A> => {
			const plain: WireRead = { m: method, a: args.map(read_wire) };
			const read: WireRead = scope === undefined ? plain : { ...plain, permissions: scope };
			let prepared: Schema.Decoder<A> | undefined;
			const decoder = () => prepared ?? (prepared = schema());
			const decode = reading(decoder);
			const once = answer(read).pipe(Effect.flatMap((value) => Effect.fromResult(decode(value))));
			const seeded = config.initial_read?.(plain);
			const initial = seeded === undefined ? undefined : decode(seeded);
			const updates = observe_results({ read }, decode);
			return Object.assign(
				reactive_query(
					once,
					initial !== undefined && Result.isFailure(initial)
						? Stream.concat(Stream.succeed(initial), updates)
						: updates,
					initial !== undefined && Result.isSuccess(initial)
						? Option.some(initial.success)
						: Option.none<A>()
				),
				{ read, permissions: scope === undefined ? UNJUDGED : observe_permissions({ read }) }
			);
		};
		/** One consumer of the read's view, which stays registered while `stream` runs. */
		const observe_view = <A>(
			query: { readonly read: WireRead },
			validate: ViewConsumer['validate'],
			stream: (view: View, consumer: ViewConsumer) => Stream.Stream<A>
		): Stream.Stream<A> => {
			const key = keyOf(query.read);
			return Stream.unwrap(
				Effect.gen(function* () {
					const current =
						[...views.values()].find((item) => item.key === key) ??
						(yield* make(shared ? key : `v${++n}`, key, query.read));
					dormant.delete(current.id);
					yield* FiberMap.remove(grace, current.id);
					const consumer: ViewConsumer = {
						fiberId: yield* Effect.fiberId,
						delivered: yield* SubscriptionRef.make(0),
						validate
					};
					current.consumers.add(consumer);
					yield* Effect.addFinalizer(() =>
						Effect.gen(function* () {
							current.consumers.delete(consumer);
							yield* SubscriptionRef.set(consumer.delivered, Infinity);
							if (current.consumers.size === 0) yield* linger(current);
						})
					);
					// a read the page left and comes back to shows the image it retained at once; the server confirms it
					// (`same`) or replaces it, and a refusal takes it away
					const image = viewServer(current);
					if (
						image !== undefined &&
						(yield* SubscriptionRef.get(current.state)).value === undefined &&
						validate(image) === undefined
					)
						yield* notify(current);
					if (live_mode === 'snapshot') {
						if (current.consumers.size === 1) {
							yield* refresh_lock.withPermit(Effect.result(read_view(current)));
							yield* judge_view(current).pipe(Effect.forkScoped({ startImmediately: true }));
						}
					} else {
						if (connState._tag === 'idle') connState = { _tag: 'connecting' };
						yield* syncStatus();
						yield* RcRef.get(connection);
						if (current.phase._tag === 'unregistered') yield* enqueueRegister(current);
					}
					return stream(current, consumer);
				})
			);
		};
		function observe_results<A>(
			query: {
				readonly read: WireRead;
			},
			decode: (value: unknown) => Result.Result<A, ReadFailed>
		): Stream.Stream<Result.Result<A, ReadFailed | TransportFailed>> {
			return observe_view(
				query,
				(value) => {
					const decoded = decode(value);
					return Result.isFailure(decoded) ? decoded.failure : undefined;
				},
				({ state }, consumer) =>
					SubscriptionRef.changes(state).pipe(
						Stream.flatMap((state) => {
							const acknowledge = Stream.fromEffect(
								SubscriptionRef.set(consumer.delivered, state.sequence)
							).pipe(Stream.drain);
							const result =
								state.error !== undefined
									? Result.fail(state.error)
									: state.value === undefined
										? undefined
										: decode(state.value);
							return result === undefined
								? acknowledge
								: Stream.succeed(result).pipe(Stream.concat(acknowledge));
						})
					)
			);
		}
		/** The same view's permissions, live where a component reads them. */
		const observe_permissions = (query: { readonly read: WireRead }): ReadPermissions => {
			const state = reactive_query(
				Effect.succeed(UNJUDGED),
				observe_view(
					query,
					() => undefined,
					({ permissions }, consumer) =>
						Stream.fromEffect(SubscriptionRef.set(consumer.delivered, Infinity)).pipe(
							Stream.drain,
							Stream.concat(SubscriptionRef.changes(permissions)),
							Stream.map((latest) => Result.succeed(latest))
						)
				)
			);
			return {
				get rows() {
					return state.current?.rows ?? UNJUDGED.rows;
				},
				get error() {
					return state.current?.error;
				}
			};
		};
		const observe = <A>(query: { readonly read: WireRead }, schema: Schema.Decoder<A>) =>
			observe_results(
				query,
				reading(() => schema)
			).pipe(
				Stream.flatMap((result) =>
					Result.isSuccess(result) ? Stream.succeed(result.success) : Stream.fail(result.failure)
				)
			);
		const post = <A, E, R>(
			prepare: (issued_at: string) => { readonly body: Json; readonly key: string },
			request: (body: Json, headers: Readonly<Record<string, string>>) => Effect.Effect<A, E, R>
		) =>
			Effect.gen(function* () {
				const issued_at =
					config.now === undefined
						? yield* Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString())
						: config.now();
				const { body, key } = prepare(issued_at);
				return yield* request(body, {
					[HEADERS.key]: key,
					...(config.contract === undefined ? {} : { [HEADERS.contract]: config.contract })
				});
			});
		const send = (
			body: Readonly<Record<string, Json>>,
			key: string,
			observed?: Readonly<Record<string, number>>,
			initiatingFiber?: number,
			path: string = PATHS.act
		) =>
			Effect.gen(function* () {
				const response = yield* post(
					(issued_at) => ({
						body: { ...body, issued_at, ...(observed === undefined ? {} : { observed }) },
						key
					}),
					(body, headers) => transport.request('POST', path, body, headers)
				);
				const refusal = errorOf(response.body);
				if (Option.isSome(refusal)) {
					const { code: wire, message } = refusal.value.error;
					// `busy` is the host's admission refusal: nothing ran, so the person may simply try again
					const code = wire === 'busy' ? 'rate_limited' : refusal_of_status(response.status);
					// a call that failed is `ActUnknown` too: each act its body made before that is committed, and sending it
					// again would make them twice
					return yield* Effect.fail(
						code === null
							? in_words(new ActUnknown({ invocation: key }), config, { words: UNFINISHED })
							: in_words(new ActRefused({ code, message }), config, {
									words: failure_words(wire, message)
								})
					);
				}
				const reply = yield* decode(ActReply, response.body).pipe(
					Effect.mapError(() => in_words(new ProtocolFailed({ message: UNFINISHED }), config))
				);
				if (reply.outcome.kind === 'committed' || reply.outcome.kind === 'pending_approval')
					yield* caughtUp(reply.v, initiatingFiber);
				return reply.outcome;
			}).pipe(
				Effect.catchTag('TransportFailed', () =>
					Effect.succeed({ kind: 'unknown' as const, invocation: key })
				)
			);
		/** `about`: the catalogue prefixes whose fields a refusal may name. */
		const settleAction =
			(about: readonly string[] = []) =>
			(outcome: ActOutcome) =>
				settled(outcome, config, about);
		/** A queue admission commits exactly the receipt of the runs this client allocated; anything else is a failure. */
		const admit = (
			body: Readonly<Record<string, Json>>,
			key: string,
			automation: string,
			ids: readonly string[],
			path?: string
		) =>
			send(body, key, undefined, undefined, path).pipe(
				Effect.flatMap(settleAction([`automations.${automation}.input`])),
				Effect.flatMap((outcome) =>
					outcome.kind === 'committed'
						? Effect.map(
								declared(() => job_receipt(automation, ids), outcome.output, config),
								(output) => ({ ...outcome, output })
							)
						: Effect.fail(in_words(new ProtocolFailed({ message: UNFINISHED }), config))
				)
			);
		const command = (
			callable: string,
			input: Json,
			options: { observed?: Readonly<Record<string, number>>; about?: readonly string[] } = {}
		) =>
			send({ callable, input }, uuid(), options.observed).pipe(
				Effect.flatMap(settleAction(options.about))
			);
		const act = (inputs: Readonly<Record<string, Json>>, options: { key?: string } = {}) =>
			Effect.gen(function* () {
				const initiatingFiber = yield* Effect.fiberId;
				const key = options.key ?? uuid();
				const acts = inputs;
				const pending = Object.entries(acts).flatMap(([name, input]) => {
					const dot = name.lastIndexOf('.');
					const model = name.slice(0, dot),
						verb = name.slice(dot + 1);
					return PAINTED.has(verb) ? [paintOf(model, verb, input, key)] : [];
				});
				for (const paint of pending) paints.add(paint);
				const repaintAll = Effect.forEach(
					[...new Set(pending.map((paint) => paint.model))],
					(model) => repaint(model, initiatingFiber),
					{ discard: true }
				);
				return yield* Effect.gen(function* () {
					yield* repaintAll;
					const outcome = yield* send({ acts }, key, undefined, initiatingFiber).pipe(
						Effect.flatMap(
							settleAction(
								Object.keys(acts).map((name) => `models.${name.slice(0, name.lastIndexOf('.'))}`)
							)
						)
					);
					return outcome.kind === 'committed'
						? {
								...outcome,
								output: yield* declared(() => act_output(acts), outcome.output, config)
							}
						: outcome;
				}).pipe(
					Effect.ensuring(
						Effect.gen(function* () {
							for (const paint of pending) paints.delete(paint);
							yield* repaintAll;
						})
					)
				);
			});
		const getValue = <A>(path: string, schema: Schema.Codec<A, unknown>, absent?: A) =>
			Effect.gen(function* () {
				const response = yield* transport.request('GET', path);
				if (response.status === 404 && absent !== undefined) return absent;
				const refusal = errorOf(response.body);
				if (Option.isSome(refusal)) {
					const { code, message } = refusal.value.error;
					return yield* Effect.fail(new ProtocolFailed({ message: failure_words(code, message) }));
				}
				if (response.status >= 400)
					return yield* Effect.fail(new ProtocolFailed({ message: FAULT }));
				return yield* decode(schema, response.body);
			}).pipe(Effect.mapError((error) => in_words(error, config)));
		const session = (path: string, body: Json) =>
			transport.request('POST', path, body).pipe(
				Effect.mapError(() => new Refusal({ message: 'The workspace could not be reached.' })),
				Effect.flatMap((response) => {
					const refusal = errorOf(response.body);
					return response.status < 400
						? Effect.void
						: Effect.fail(
								new Refusal({
									message: Option.isSome(refusal)
										? refusal.value.error.message
										: 'The request failed.'
								})
							);
				})
			);
		return {
			refresh: () => Effect.fiberId.pipe(Effect.flatMap(refresh)),
			...page_reads(config.read_catalog, q),
			/** Native controls bind runtime-built requests to their actual answer codec. */
			native_query: <A>(read: WireRead, schema: Schema.Decoder<A>) =>
				q(read.m, read.a, () => schema, read.permissions),
			/** Internal stream edge for shell surfaces. Pages read Query properties directly. */
			observe,
			clock: (unit?: 'minute' | 'hour' | 'day') =>
				reactive_clock(
					(at) => ({
						now: at.toISOString(),
						today: DateTime.formatIsoDate(
							DateTime.makeZonedUnsafe(at, { timeZone: config.tz ?? 'UTC' })
						)
					}),
					unit,
					config.tz,
					() => (config.now === undefined ? new Date() : new Date(config.now()))
				),
			/** A map of writes by callable, for the kit's view client and the shell's own surfaces. */
			native_act: act,
			...writer<Running, ProtocolFailed>(act),
			delete_verdict: (model: string, ids: readonly string[]) =>
				getValue(
					`${PATHS.delete_verdict}?${new URLSearchParams([['model', model], ...ids.map((id) => ['id', id])])}`,
					Schema.Struct({ value: Schema.Literals(['allow', 'approve', 'refuse']) })
				).pipe(Effect.map((answer) => answer.value)),
			...(config.describe === true
				? {
						describe: (
							model: string,
							text: string,
							fields?: readonly LocalFilterField[],
							onStep?: (step: DescribeStep) => void
						) =>
							Effect.gen(function* () {
								let done:
									{ where?: Json; order_by?: Json; steps?: readonly DescribeStep[] } | undefined;
								let failure: { code: string; message: string } | undefined;
								const decodeEvent = Schema.decodeUnknownOption(
									Schema.fromJsonString(DescribeStreamEvent)
								);
								const response = yield* transport.requestSse(
									PATHS.filter_describe,
									{ model, text, ...(fields === undefined ? {} : { fields }) },
									(raw) => {
										const event = decodeEvent(raw);
										if (Option.isNone(event)) return;
										if (event.value.t === 'step') {
											onStep?.(event.value.step);
										} else if (event.value.t === 'done') {
											done = {
												...(event.value.where === undefined ? {} : { where: event.value.where }),
												...(event.value.order_by === undefined
													? {}
													: { order_by: event.value.order_by }),
												...(event.value.steps === undefined ? {} : { steps: event.value.steps })
											};
										} else {
											failure = { code: event.value.code, message: event.value.message };
										}
									}
								);
								if (response.status >= 400) {
									const refusal = errorOf(response.body);
									return yield* Effect.fail(
										new ProtocolFailed({
											message: Option.isSome(refusal)
												? refusal.value.error.message
												: 'Could not build a filter from that description.'
										})
									);
								}
								if (failure !== undefined)
									return yield* Effect.fail(
										new ProtocolFailed({
											message: failure.message || 'Could not build a filter from that description.'
										})
									);
								if (done !== undefined) return done;
								return yield* Effect.fail(
									new ProtocolFailed({
										message: 'Could not build a filter from that description.'
									})
								);
							}).pipe(
								Effect.timeoutOrElse({
									duration: '35 seconds',
									orElse: () => Effect.fail(new DescribeTimeout())
								})
							)
					}
				: {}),
			options: (model: string, fields?: readonly LocalFilterField[]) =>
				command('filter.options', { model, ...(fields === undefined ? {} : { fields }) }).pipe(
					Effect.flatMap(
						committedAs(
							(output) => decode(FilterOptionsAnswer, output),
							'Could not load filter options.'
						)
					)
				),
			/** Native controls retain durable execution tracking without exposing syncs as automation starts. */
			sync_control(model: string, sync: string, input: Json) {
				const id = uuid(),
					automation = `${model}.sync.${sync}`;
				return Object.assign(
					admit({ model, sync, id, input }, id, automation, [id], PATHS.sync_control),
					{ mode: 'job' as const, id, ids: [id], automation }
				);
			},
			// many inputs are one request queueing one run each (a bulk action), not one request per record
			run(
				automation: string,
				input: Json | readonly Json[],
				options?: { readonly allow_disabled?: boolean }
			) {
				const declared_call = Object.hasOwn(config.operation_outputs.automations, automation)
					? config.operation_outputs.automations[automation]
					: undefined;
				if (declared_call?.mode === 'call')
					return Object.assign(
						command(
							'run',
							{ automation, input },
							{ about: [`automations.${automation}.input`] }
						).pipe(
							Effect.flatMap((answer) =>
								answer.kind === 'committed'
									? declared(
											() => call_output(config.operation_outputs, automation),
											answer.output,
											config
										)
									: Effect.fail(in_words(new ProtocolFailed({ message: UNFINISHED }), config))
							)
						),
						{ mode: 'call' as const, automation }
					);
				const inputs: readonly Json[] = Array.isArray(input) ? input : [input];
				const runs = inputs.map((one) => ({
					input: one,
					id: uuid()
				}));
				const ids = runs.map((run) => run.id);
				const id = ids[0];
				if (id === undefined) throw new RangeError('An automation batch needs at least one input.');
				return Object.assign(
					admit(
						{
							callable: 'run',
							input: {
								automation,
								runs,
								...(options?.allow_disabled === true ? { allow_disabled: true } : {})
							}
						},
						id,
						automation,
						ids
					),
					{ mode: 'job' as const, id, ids, automation }
				);
			},
			upload: (
				file: Blob & { name?: string },
				field: string
			): Effect.Effect<FileRef, ActRefused | TransportFailed> =>
				transport
					.upload(`${PATHS.files}${encodeURIComponent(field)}`, file, {
						[HEADERS.key]: uuid(),
						'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name ?? 'file')}`
					})
					.pipe(
						Effect.flatMap((response): Effect.Effect<FileRef, ActRefused | ProtocolFailed> => {
							const refusal = errorOf(response.body);
							return Option.isSome(refusal)
								? Effect.fail(new ActRefused(refusal.value.error))
								: decode(FileAnswer, response.body);
						}),
						Effect.mapError((error) =>
							in_words(
								error instanceof ProtocolFailed ? new TransportFailed({ status: 0 }) : error,
								config
							)
						)
					),
			file_url: (ref: { readonly id: string }, options: FileUrlOptions = {}) =>
				stored_file_url(base, ref.id, options),
			file_bytes: (
				ref: { readonly id: string },
				options: FileUrlOptions = {}
			): Effect.Effect<Uint8Array, ReadFailed | TransportFailed> =>
				Effect.gen(function* () {
					const response = yield* transport.requestBytes(stored_file_url('', ref.id, options));
					if (response.body instanceof Uint8Array) return response.body;
					const refusal = errorOf(response.body);
					if (Option.isSome(refusal)) return yield* new ReadFailed(refusal.value.error);
					const code = refusal_of_status(response.status);
					if (code !== null)
						return yield* new ReadFailed({
							code,
							message: `HTTP ${response.status}`
						});
					return yield* new TransportFailed({ status: response.status });
				}).pipe(Effect.mapError((error) => in_words(error, config))),
			preview_pdf: (source: ConvertSource, options: PreviewPdfOptions = {}) =>
				Effect.gen(function* () {
					const response = yield* post(
						(issued_at) => ({
							body: { callable: 'convert.previewPdf', input: { source, options }, issued_at },
							key: uuid()
						}),
						(body, headers) => transport.requestPdf(PATHS.act, body, headers)
					);
					if (response.body instanceof Uint8Array) return response.body;
					const refusal = errorOf(response.body);
					if (Option.isSome(refusal) && refusal.value.error.code === 'unavailable')
						return yield* new Unavailable({
							facility: 'convert.previewPdf',
							reason: refusal.value.error.message
						});
					const outcome = Schema.decodeUnknownOption(ActReply)(response.body);
					if (Option.isSome(outcome) && outcome.value.outcome.kind === 'refused')
						return yield* pageRefusal(outcome.value.outcome, config.messages);
					const code = refusal_of_status(response.status);
					if (code !== null && Option.isSome(refusal))
						return yield* new ActRefused({ code, message: refusal.value.error.message });
					return yield* new TransportFailed({ status: response.status });
				}).pipe(Effect.mapError((error) => in_words(error, config))),
			// a per-record restore, never point-in-time recovery or a source rollback
			restore: {
				preview: (model: string, record: string, revision: number) =>
					command('history.preview', { model, record, revision }).pipe(
						Effect.flatMap(
							committedAs(
								(output) => decode(RestorePreviewSchema, output),
								'The restore preview could not be loaded.'
							)
						)
					),
				run: (model: string, record: string, revision: number, live: number) =>
					command('history.restore', { model, record, revision }, { observed: { [record]: live } })
			},
			approvals: {
				decide: (
					request_id: string,
					decision: {
						revision: number;
						decision: 'approve' | 'reject' | 'request_changes' | 'withdraw';
						reason?: string;
					}
				) =>
					Effect.gen(function* () {
						const outcome = yield* command('approvals.decide', { request_id, ...decision });
						return outcome.kind === 'committed'
							? {
									...outcome,
									output: yield* declared(() => ApprovalDecided, outcome.output, config)
								}
							: outcome;
					}),
				get: (request_id: string) =>
					getValue(
						`${PATHS.approval}?id=${encodeURIComponent(request_id)}`,
						Schema.NullOr(Schema.Struct({ value: Schema.NullOr(ApprovalViewSchema) })),
						null
					).pipe(Effect.map((answer) => answer?.value ?? null)),
				list: (
					filter: {
						model?: string;
						records?: readonly string[];
						ids?: readonly string[];
						all?: boolean;
					} = {}
				) =>
					q(
						'approvals',
						[
							{
								...(filter.model === undefined ? {} : { model: filter.model }),
								...(filter.records === undefined ? {} : { records: filter.records }),
								...(filter.ids === undefined ? {} : { ids: filter.ids }),
								...(filter.all === undefined ? {} : { all: filter.all })
							}
						],
						() => Schema.Array(ApprovalViewSchema)
					)
			},
			session: {
				send_code: (address: string) => session(PATHS.session.code, { address }),
				verify: (address: string, code: string) =>
					session(PATHS.session.verify, { address, code }).pipe(
						Effect.tap(() =>
							Effect.sync(() => {
								if (typeof location !== 'undefined') location.reload();
							})
						)
					)
			},
			actor,
			policies: config.policies,
			locale: config.locale,
			t: (key: string, vars?: Readonly<Record<string, string | number>>) =>
				message_text(config.messages, key, vars),
			text: row_text(config.locale),
			get closed() {
				return connState._tag === 'closed' ? connState.release : null;
			},
			sync: SubscriptionRef.changes(status)
		};
	});
export type Fuselage = Effect.Success<ReturnType<typeof create_fuselage>>;
export type SyncStatus = 'idle' | 'connecting' | 'live' | 'closed';
