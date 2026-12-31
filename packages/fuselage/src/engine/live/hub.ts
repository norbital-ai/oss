import {
	Array as Arr,
	Cause,
	Clock,
	Context,
	Deferred,
	Effect,
	Exit,
	Latch,
	Layer,
	Option,
	Predicate,
	Queue,
	Result,
	Schema,
	Scope,
	Semaphore,
	Stream
} from 'effect';
import { actor_ref } from '../access/actor.ts';
import { membershipModels } from '../identity/teams.ts';
import { readPredicates } from '../access/authority.ts';
import { bindingsAt } from '../query/reader.ts';
import { readTargets } from '../query/engine.ts';
import { Live, Manifest, Reads, type LiveView, type RowJudge } from '../services.ts';
import { TenantDb } from '../db/tenant-db.ts';
import type { Json } from '../../decl/values.ts';
import type { Pred, SelectIR } from '@norbital-ai/store';
import { canonical, sha256_hex } from '@norbital-ai/store/hash';
import { wire_error, type Frame, type LiveErrorCode, type PatchOp } from '../../protocol/wire.ts';
import { DELTA, PatchOps } from '../../protocol/schema.ts';
import { JUDGED_ROWS, answered_rows, ids_by_root } from '../../protocol/record-contracts.ts';
import type { Authority, Bindings, Captured } from '../contracts.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { catalog_of } from '../access/pred.ts';
import { storedCaptures } from '../db/stored.ts';
import { ReadSnapshots, type ReadSnapshot } from '../query/snapshot.ts';
import {
	ViewCompiler,
	sourceKeys,
	type ReadView,
	type ViewPlan,
	type ViewRow
} from '../query/view.ts';
import * as patch from './patch.ts';
import {
	changedSince,
	decidePatchStrategy,
	decideViewPut,
	jsonEqual,
	ownBytes,
	rereadsWhole,
	selectWireDelivery,
	type HeldAnswer
} from './patch.kernel.ts';
import { heardAt, planFlush, takenLate, unheard, type Taken } from './flush.kernel.ts';
import { noRoutes, reaching, routeClosed, routeOpened } from './route.kernel.ts';
import {
	appendCommitLog,
	createCommitLog,
	invalidateCommitLog,
	planDeltaCatchUp,
	type CommitLogCapture,
	type CommitLogState
} from './commit-log.kernel.ts';
import { changedColumns, viewReads, type Columns, type Reads as LeafReads } from './fields.ts';
import { probe, type Ask } from './probe.ts';
import { syncAt, type Judged } from './deliveries.ts';

const MiB = 1024 * 1024;
const PRINCIPAL = ['email', 'phone', 'kind', 'active', 'admin', 'team', 'party', 'signup'] as const;
const SNAPSHOT_CACHE_MAX_ENTRIES = 512;
const SNAPSHOT_CACHE_MAX_BYTES = 16 * MiB;
export const LIVE = {
	subscriptionBytes: 2 * MiB,
	perConnection: 500,
	connectionFrames: 1_000,
	connectionQueueBytes: 16 * MiB,
	cellBytes: 128 * MiB,
	maxConnections: 500
} as const;

export type LiveHubOptions = {
	/** Optional cross-node broadcast hook fired on local `publish(captured)`, never on `ingestDelta`. */
	readonly onDelta?: ((captured: readonly Captured[]) => void) | undefined;
};
/** Optional ambient delta hook for `LiveHubLive` consumers that prefer layer-provided wiring. */
export const LiveHubDeltaHook = Context.Reference<
	((captured: readonly Captured[]) => void) | undefined
>('fuselage/LiveHubDeltaHook', { defaultValue: () => undefined });

const bytesOf = (text: string) => Buffer.byteLength(text);
const jsonBytes = (value: unknown) => bytesOf(JSON.stringify(value));
const add = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => {
	const held = map.get(key);
	if (held === undefined) map.set(key, new Set([value]));
	else held.add(value);
};
const remove = <K, V>(map: Map<K, Set<V>> | undefined, key: K, value: V) => {
	const held = map?.get(key);
	if (held?.delete(value) === true && held.size === 0) map?.delete(key);
};

/** What an answer's statements saw, and the length of that with their keys. */
type Seen = { readonly at: patch.Snapshots; readonly bytes: number };
const seen = (at: patch.Snapshots): Seen => {
	let bytes = 0;
	for (const [key, snapshot] of at) bytes += bytesOf(key) + snapshot.bytes;
	return { at, bytes };
};
/**
 * One answer, kept once: the snapshot cache, every view of its subject and the frames that carry it hold this. Its JSON
 * is written once for its length, and once more where a registration names the image it holds; a patched answer's length
 * is counted from the one it was made of (`size`).
 */
class Held {
	readonly value: Json;
	seen: Seen;
	private size: number | undefined;
	private digest: string | undefined;
	constructor(value: Json, seen: Seen, size?: number) {
		this.value = value;
		this.seen = seen;
		this.size = size;
	}
	/** The length of its JSON. */
	get valueBytes(): number {
		return (this.size ??= jsonBytes(this.value));
	}
	/** Its length with what its statements saw: what a view or the cache holding it counts. */
	get bytes(): number {
		return this.valueBytes + this.seen.bytes;
	}
	/** The SHA-256 of its JSON, as a registration names it (`known`). */
	get hash(): string {
		return (this.digest ??= sha256_hex(JSON.stringify(this.value)));
	}
}
type Row = ReturnType<typeof answered_rows>[number];
/** A view's rows being judged, and the queue waking its fiber. */
type Judging = RowJudge & {
	/** Each row as it stood when last judged: the answer's own list of them (`rowsOf`) once all are. */
	judged: ReadonlyMap<string, Row>;
	readonly wake: Queue.Queue<void>;
};
const UNJUDGED: ReadonlyMap<string, Row> = new Map();
/** What a read depends on: the models it reads (`targets`), and those every answer may carry (`models`). */
type Depends = {
	readonly targets: ReadonlySet<string>;
	readonly models: ReadonlySet<string>;
};
/** A read to make, by the key everyone who may share its answer asks for it under. */
type Want = {
	readonly read: ReadIR;
	readonly key: string;
	readonly depends: Depends;
	/** Whether its answer stands until a commit it depends on: no clock decides it, and another view may open with it. */
	readonly cacheable: boolean;
};
/**
 * One read as its readers share it, kept once for every view of it: a commit is told against it once, however many
 * connections watch. Readers share it where the read, compiling, asked each the same and was told the same
 * (`viewReads`).
 */
type Subject = Want & {
	/** Who shares it: what its read was told by its reader; the reader alone, where a part of it is no proved statement. */
	readonly scope: string;
	/** One of its readers. */
	readonly authority: Authority;
	readonly plan: ViewPlan;
	/** What each statement leaf reads (`fields.ts`), by plan key. */
	readonly reads: ReadonlyMap<string, LeafReads>;
	/** The columns its statements read, by model, across them (`reach`): what routes an update to it. */
	readonly columns: ReadonlyMap<string, Columns>;
	/** The length of its statements' keys, which each view of it counts. */
	readonly keyBytes: number;
	/** Whether a commit may bring its views arrivals. */
	readonly arrives: boolean;
	/** Whether its filter tests `$sync`. */
	readonly syncs: boolean;
	readonly views: Map<View, Conn>;
	/** Its distinct answers, each with the views holding it: a flush tells each once, and the cell counts each once. */
	readonly answers: Map<Held, Set<View>>;
	/** Its views that hold no answer here: one whose first read is on its way, one told that its client's image stands. */
	readonly unanswered: Set<View>;
};
type View = {
	readonly id: string;
	readonly subject: Subject;
	known: string | undefined;
	held: Held | undefined;
	readVersion: number;
	arrivalsAfter: number | undefined;
	readonly permissions: Judging | undefined;
	conservative?: true;
};
type Conn = {
	readonly id: string;
	authority: Authority;
	/**
	 * Queues the frame, `bytes` long; `taken` runs once the connection's stream takes it, on its way to the client. `false`:
	 * its queue is full. A skipped delta would invalidate every later one, so the connection must end (`sent`).
	 */
	readonly send: (frame: Frame, bytes: number, taken?: () => void) => boolean;
	end(discard: boolean): void;
	/** The lane position its client last heard. */
	told: number;
	readonly views: Map<string, View>;
	readonly scope: Scope.Closeable;
};

type Answer = Held | { readonly err: unknown };
type SharedAnswer = Answer | { readonly retry: true };
type InflightEntry = Depends & {
	readonly deferred: Deferred.Deferred<SharedAnswer>;
};
type SharedMap = Map<string, InflightEntry>;
type SnapshotEntry = Depends & {
	readonly v: number;
	answer: Held;
	readonly bytes: number;
	readonly today: string;
};
/** Ops as every frame of one delta carries them, and the length of their JSON. */
type Ops = { readonly list: readonly PatchOp[]; readonly bytes: number };
const NO_OPS: Ops = { list: [], bytes: 2 };
/** Where a change's row is read again, and the row in that answer. */
type Refetch = { readonly want: Want; readonly row: (answer: Held) => ViewRow | null | undefined };
/** What a batch makes of an answer: nothing it shows, another (by `ops`, or whole), or one only a read tells. */
type Outcome =
	| { readonly _tag: 'Same' }
	| { readonly _tag: 'Moved'; readonly held: Held; readonly ops: Ops | undefined }
	| { readonly _tag: 'Reread' };
type Patch = {
	readonly _tag: 'Patch';
	readonly held: Held;
	readonly rows: readonly patch.Resolved[];
	/** By change: where its row is read again; `null`: its images tell it; `undefined`: it cannot be. */
	readonly refetches: readonly (Refetch | null | undefined)[];
	/** The reads its rows wait for. */
	readonly fetch: readonly Want[];
	outcome: Outcome | undefined;
};
/** What a batch asks of an answer: nothing, a read of the whole, or the patch the commits themselves tell. */
type Told = { readonly _tag: 'Nothing' } | { readonly _tag: 'Reread' } | Patch;
const NONE_EARLIER: patch.Known['earlier'] = new Map();
const NOTHING: Told = { _tag: 'Nothing' },
	REREAD = { _tag: 'Reread' } as const;

const valid = Schema.is(PatchOps);
/** Ops one delta may carry; `undefined`: the answer goes whole. */
const carried = (list: readonly PatchOp[] | undefined): Ops | undefined =>
	list === undefined || list.length > DELTA.ops || !valid(list)
		? undefined
		: { list, bytes: jsonBytes(list) };
/** What a frame's JSON adds to its view and version, and to what it carries. */
const DELTA_FRAME = bytesOf('"t":"delta",,"ops":'),
	ANSWER_FRAME = bytesOf('"t":"answer",,"value":'),
	ARRIVALS = bytesOf(',"arrivals":');
/** The longest one of its statements waits for the reads in flight. */
const JUDGE_WAIT = '100 millis';
/** How many records' latest commits the lane keeps, and how many positions apart two commits may be published (`takenLate`). */
const TAKEN = { room: 10_000, span: 64 };
/** A few turns of the event loop: the frame a pass follows is written to its connection before the pass starts. */
const written = Effect.repeat(Effect.yieldNow, { times: 5 });

/** The models an approval holds rows of while it is open: their `$approval` changes with it, though no row does. */
const heldModels = (c: Captured): ReadonlySet<string> | 'all' => {
	const held = new Set<string>();
	for (const image of [c.old, c.new]) {
		if (image === null || (image['state'] !== 'Pending' && image['state'] !== 'ChangesRequested'))
			continue;
		const records = image['records'];
		if (!Array.isArray(records)) return 'all';
		for (const record of records) {
			if (!Predicate.isObject(record) || typeof record['collection'] !== 'string') return 'all';
			held.add(record['collection']);
		}
	}
	return held;
};
/**
 * Whether a stored write can change an answer that depends on `on`. A model the read reads always can; of what every answer
 * carries, a person changes it only by their name or email (the names it shows), and an approval only while open on a
 * record of a model the read reads (its `$approval`), as a live view routes them (`query/view.ts`).
 */
const touches = (on: Depends, c: Captured): boolean => {
	if (!on.models.has(c.model)) return false;
	if (on.targets.has(c.model)) return true;
	if (c.model === 'sys_user')
		return (
			!jsonEqual(c.old?.['name'], c.new?.['name']) || !jsonEqual(c.old?.['email'], c.new?.['email'])
		);
	if (c.model === 'fus_approvals') {
		const held = heldModels(c);
		return held === 'all' || [...held].some((model) => on.targets.has(model));
	}
	return true;
};
/** A view's columns by model across its statements: `'all'` where one reads the model and the compiler names no columns. */
const reach = (
	plan: ViewPlan,
	reads: ReadonlyMap<string, LeafReads>
): ReadonlyMap<string, Columns> => {
	const out = new Map<string, Columns>();
	for (const leaf of patch.leaves(plan)) {
		const proved = reads.get(leaf.key);
		for (const model of leaf.models) {
			const held = out.get(model),
				columns = proved?.all.get(model);
			if (held === 'all') continue;
			out.set(
				model,
				columns === undefined || columns === 'all' ? 'all' : new Set([...(held ?? []), ...columns])
			);
		}
	}
	return out;
};
/** Whether the reader's scope may hide a row of a layer (`orders.lines`): an arm short of `true` filters it. */
const layerScoped = (authority: Authority, path: string, query: string): boolean => {
	const arms = readPredicates(authority, path, query);
	return (
		arms !== undefined && arms.length > 0 && !arms.some((arm) => arm.t === 'const' && arm.value)
	);
};
const predHasAge = (p: Pred | undefined): boolean => {
	if (p === undefined) return false;
	if (p.t === 'age') return true;
	if (p.t === 'period' && p.op === 'contains' && p.arg._tag === 'Var' && p.arg.text === 'today')
		return true;
	if (p.t === 'and' || p.t === 'or') return p.of.some(predHasAge);
	if (p.t === 'not') return predHasAge(p.of);
	if (p.t === 'one' || p.t === 'many' || p.t === 'arm' || p.t === 'each') return predHasAge(p.pred);
	return false;
};
const selectHasAge = (s: SelectIR | undefined): boolean => {
	if (s === undefined) return false;
	for (const r of Object.values(s.relations)) {
		if (predHasAge(r.where) || selectHasAge(r.select)) return true;
		for (const ts of Object.values(r.targetSelects ?? {})) if (selectHasAge(ts)) return true;
	}
	return false;
};
const authorityHasAge = (authority: Authority, targets: ReadonlySet<string>): boolean => {
	if (authority.admin) return false;
	for (const model of targets) {
		const read = authority.models[model]?.read;
		if (read === undefined) continue;
		for (const paths of Object.values(read)) {
			for (const arms of Object.values(paths)) {
				if (arms.some((arm) => predHasAge(arm.where))) return true;
			}
		}
	}
	return false;
};
const hasClockPred = (
	item: ReadIR,
	authority?: Authority,
	targets?: ReadonlySet<string>
): boolean => {
	if (authority !== undefined && targets !== undefined && authorityHasAge(authority, targets))
		return true;
	if (item.kind === 'request')
		return item.roots.some((r) => ('read' in r ? hasClockPred(r.read) : false));
	if ('where' in item && predHasAge(item.where)) return true;
	if ('select' in item && selectHasAge(item.select)) return true;
	return false;
};
export const liveHub = (
	options?: LiveHubOptions
): Layer.Layer<Live, never, Manifest | Reads | TenantDb> =>
	Layer.effect(
		Live,
		Effect.gen(function* () {
			const manifest = yield* Manifest;
			const reader = yield* Reads;
			const db = yield* TenantDb;
			const generation = yield* Scope.Scope;
			const contextHook = yield* LiveHubDeltaHook;
			const onDelta = options?.onDelta ?? contextHook;
			const bindings = Clock.currentTimeMillis.pipe(
				Effect.map((at) => bindingsAt(at, manifest.workspace.tz))
			);
			const catalog = catalog_of(manifest),
				compiler = new ViewCompiler(catalog, manifest);
			const lane = yield* Queue.unbounded<
				| { readonly _tag: 'Flush' }
				| { readonly _tag: 'Barrier'; readonly done: Deferred.Deferred<void> }
				| { readonly _tag: 'Reached'; readonly actor: string }
			>();
			const conns = new Map<string, Conn>();
			// the connections of each actor, and those whose grants stand for one workspace day, by it
			const byActor = new Map<string, Set<Conn>>();
			const byDay = new Map<string, Set<Conn>>();
			// every open read, by its key, and by what a commit must change to reach it (`route.kernel.ts`)
			const subjects = new Map<string, Subject>();
			const routes = noRoutes<Subject>();
			// the views whose rows are edited through a parent, by it
			const byParent = new Map<string, Set<View>>();
			const parentOf = (view: View) => {
				const parent = view.permissions?.parent;
				return parent === undefined ? undefined : `${parent.model}\u0000${parent.id}`;
			};
			// Judging is background work: one pass at a time, each of its statements waiting until no view's read
			// is in flight (or `JUDGE_WAIT`, under reads that never pause).
			const judging = yield* Semaphore.make(1);
			const quiet = yield* Latch.make(true);
			const give_way = Effect.asVoid(Effect.timeoutOption(quiet.await, JUDGE_WAIT));
			let reading = 0;
			const read_first = <A, E, R>(read: Effect.Effect<A, E, R>) =>
				Effect.acquireUseRelease(
					Effect.sync(() => {
						reading++;
						quiet.closeUnsafe();
					}),
					() => read,
					() =>
						Effect.sync(() => {
							if (--reading === 0) quiet.openUnsafe();
						})
				);
			const enlist = (conn: Conn) => {
				const { actor, membershipDay } = conn.authority;
				add(byActor, actor_ref(actor), conn);
				if (membershipDay !== undefined) add(byDay, membershipDay, conn);
			};
			const delist = (conn: Conn) => {
				const { actor, membershipDay } = conn.authority;
				remove(byActor, actor_ref(actor), conn);
				if (membershipDay !== undefined) remove(byDay, membershipDay, conn);
			};
			const index = (subject: Subject) => {
				subjects.set(subject.key, subject);
				routeOpened(routes, subject, subject.plan.models, subject.columns);
			};
			const unindex = (subject: Subject) => {
				subjects.delete(subject.key);
				routeClosed(routes, subject, subject.plan.models, subject.columns);
				// what was judged of `$sync` serves the views that test it: a later one reads after all of it
				if (subject.syncs && ![...subjects.values()].some(({ syncs }) => syncs)) judgedAt.clear();
			};
			/** An answer as the cell counts it for one view of its read: each distinct answer once (`ownBytes`). */
			const countedFor = (view: View, answer: Held): HeldAnswer => ({
				bytes: answer.bytes + view.subject.keyBytes,
				others: (view.subject.answers.get(answer)?.size ?? 0) - (view.held === answer ? 1 : 0)
			});
			/** Takes a view from among those holding its answer, or holding none. */
			const unhold = (view: View) => {
				const { subject, held } = view;
				if (held === undefined) subject.unanswered.delete(view);
				else remove(subject.answers, held, view);
			};
			const hold = (conn: Conn, view: View) => {
				const { subject } = view;
				if (subject.views.size === 0) index(subject);
				subject.views.set(view, conn);
				subject.unanswered.add(view);
				conn.views.set(view.id, view);
				const parent = parentOf(view);
				if (parent !== undefined) add(byParent, parent, view);
			};
			const release = (view: View) => {
				const { subject, held } = view;
				if (held !== undefined) retained -= ownBytes(countedFor(view, held));
				unhold(view);
				subject.views.delete(view);
				if (subject.views.size === 0) unindex(subject);
				const parent = parentOf(view);
				if (parent !== undefined) remove(byParent, parent, view);
			};
			/** A read's subject for a reader: the open one its read shares, else one `hold` opens. */
			const subjectOf = Effect.fnUntraced(function* (
				read: ReadIR,
				authority: Authority,
				b: Bindings
			): Effect.fn.Return<Subject, FuselageError> {
				const { reads, share } = yield* viewReads(catalog, read, authority, b);
				const scope = sha256_hex(share),
					key = `${scope}\u0000${canonical(read)}`;
				const open = subjects.get(key);
				if (open !== undefined) return open;
				const plan = yield* compiler.compile(read, authority);
				const leaves = patch.leaves(plan);
				return {
					read,
					scope,
					key,
					authority,
					plan,
					reads,
					columns: reach(plan, reads),
					depends: { targets: readTargets(catalog, read, authority), models: plan.models },
					cacheable: !hasClockPred(read, authority, plan.models),
					keyBytes: patch.keys(plan).reduce((sum, name) => sum + bytesOf(name), 0),
					arrives: leaves.some((leaf) => leaf.kind === 'read' && leaf.arrivals !== undefined),
					syncs: leaves.some(
						(leaf) => (leaf.kind === 'read' || leaf.kind === 'count') && leaf.syncs.length > 0
					),
					views: new Map(),
					answers: new Map(),
					unanswered: new Set()
				};
			});
			let v = 0,
				routed = 0,
				retained = 0,
				conservative = 0,
				n = 0,
				reads = 0;
			// the commits the lane has taken and not flushed; `late`: after a later commit of the same record (`takenLate`)
			let pending: { captured: Captured; version: number; late: boolean }[] = [],
				queued = false;
			const latest: Taken = { records: new Map(), dropped: undefined };
			const inflight: SharedMap = new Map();
			// the records a flush judged a `$sync` of, each with its statement's snapshot (`deliveries.ts`)
			const judgedAt: Judged = new Map();
			const snapshotCache = new Map<string, SnapshotEntry>();
			// the cache's keys by each model an answer depends on: a commit asks only those of its models
			const cachedBy = new Map<string, Set<string>>();
			let snapshotCacheBytes = 0;
			let lastToday: string | undefined;
			const hubEpoch = crypto.randomUUID();
			let commitLog: CommitLogState = createCommitLog(hubEpoch, '', 0);

			const cacheDelete = (key: string) => {
				const entry = snapshotCache.get(key);
				if (entry === undefined) return;
				snapshotCache.delete(key);
				for (const model of entry.models) remove(cachedBy, model, key);
				snapshotCacheBytes -= entry.bytes;
			};
			const cacheClear = () => {
				snapshotCache.clear();
				cachedBy.clear();
				snapshotCacheBytes = 0;
			};
			const syncToday = (today: string) => {
				if (lastToday === undefined) {
					commitLog = { ...commitLog, today };
				} else if (lastToday !== today) {
					cacheClear();
					inflight.clear();
					commitLog = invalidateCommitLog(commitLog, v, { today });
				}
				lastToday = today;
			};
			const cacheGet = (key: string, today: string): SnapshotEntry | undefined => {
				const entry = snapshotCache.get(key);
				if (entry === undefined) return undefined;
				if (entry.today !== today) {
					cacheClear();
					inflight.clear();
					lastToday = today;
					return undefined;
				}
				snapshotCache.delete(key);
				snapshotCache.set(key, entry);
				return entry;
			};
			const cacheSet = (key: string, entry: SnapshotEntry) => {
				if (entry.bytes > LIVE.subscriptionBytes || entry.bytes > SNAPSHOT_CACHE_MAX_BYTES) return;
				if (snapshotCache.has(key)) cacheDelete(key);
				while (
					snapshotCache.size >= SNAPSHOT_CACHE_MAX_ENTRIES ||
					snapshotCacheBytes + entry.bytes > SNAPSHOT_CACHE_MAX_BYTES
				) {
					const oldest = snapshotCache.keys().next();
					if (oldest.done) break;
					cacheDelete(oldest.value);
				}
				snapshotCache.set(key, entry);
				for (const model of entry.models) add(cachedBy, model, key);
				snapshotCacheBytes += entry.bytes;
			};
			const queue = () => {
				if (queued) return;
				queued = true;
				Queue.offerUnsafe(lane, { _tag: 'Flush' });
			};

			const dropView = (conn: Conn, id: string) => {
				const view = conn.views.get(id);
				if (view === undefined) return;
				release(view);
				conn.views.delete(id);
				if (view.permissions !== undefined) Queue.shutdownUnsafe(view.permissions.wake);
			};
			const disconnect = Effect.fn('Live.disconnect')(function* (id: string, discard = false) {
				const conn = conns.get(id);
				if (conn === undefined) return;
				for (const view of conn.views.keys()) dropView(conn, view);
				conns.delete(id);
				delist(conn);
				conn.end(discard);
				yield* Scope.close(conn.scope, Exit.void);
			});
			/** Ends a connection whose queue was full: it reconnects for a new snapshot. */
			const sent = (conn: Conn, queued: boolean) =>
				queued ? Effect.void : disconnect(conn.id, true);
			const say = (conn: Conn, frame: Frame) => conn.send(frame, jsonBytes(frame));

			/**
			 * An answer as a view of its subject already holds it, where one holds the same: one copy for them all. A read saw
			 * every commit the lane has routed (`fresh`), so the copy goes on from what it saw. A patched answer did not see the
			 * commits patched into it: the copy keeps its own.
			 */
			const kept = (subject: Subject, answer: Held, fresh: boolean): Held => {
				if (subject.answers.has(answer)) return answer;
				for (const held of subject.answers.keys()) {
					if (held.valueBytes !== answer.valueBytes || !jsonEqual(held.value, answer.value))
						continue;
					if (fresh) {
						// the cell counts what the copy's statements saw with it
						retained += answer.seen.bytes - held.seen.bytes;
						held.seen = answer.seen;
					}
					return held;
				}
				return answer;
			};
			// the ops from one answer to the re-read one after it, told once for every view that moves from it
			const imaged = new WeakMap<Held, { readonly to: Held; readonly ops: Ops | undefined }>();
			const imageOf = (from: Held, to: Held): Ops | undefined => {
				const known = imaged.get(from);
				if (known?.to === to) return known.ops;
				const ops = carried(patch.imageOps(from.value, to.value));
				imaged.set(from, { to, ops });
				return ops;
			};
			/**
			 * Moves a view to an answer and queues the frame saying so: a read's, or what a patch made of the one it holds, with
			 * its ops where one delta carries them. `false`: its connection's queue is full.
			 */
			const put = (
				conn: Conn,
				view: View,
				answer:
					| { readonly _tag: 'Read'; readonly held: Held }
					| { readonly _tag: 'Moved'; readonly held: Held; readonly ops: Ops | undefined },
				expected: number,
				arrivals: readonly Json[] | undefined
			): boolean => {
				if (conn.views.get(view.id) !== view || view.readVersion !== expected) return true;
				const { subject, known, permissions, held: previous } = view;
				const ops = answer._tag === 'Moved' ? answer.ops : undefined,
					held = kept(subject, answer.held, answer._tag === 'Read');
				const cached = snapshotCache.get(subject.key);
				if (cached?.answer === answer.held) cached.answer = held;
				const arrived = arrivals !== undefined && arrivals.length > 0 ? { arrivals } : undefined;
				const same =
					previous === undefined &&
					arrived === undefined &&
					known !== undefined &&
					known === held.hash;
				const next = countedFor(view, held),
					{ bytes } = next;
				const decision = decideViewPut({
					sameView: true,
					currentVersion: view.readVersion,
					expectedVersion: expected,
					next,
					current: previous === undefined ? undefined : countedFor(view, previous),
					totalRetainedBytes: retained,
					maxSubscriptionBytes: LIVE.subscriptionBytes,
					maxCellBytes: LIVE.cellBytes
				});
				if (decision.kind === 'stale') return true;
				if (decision.kind === 'drop_error') {
					dropView(conn, view.id);
					return say(conn, {
						t: 'error',
						view: view.id,
						code: decision.code,
						message:
							decision.code === 'subscription_too_large'
								? `the answer is ${bytes} bytes; a live view holds at most ${LIVE.subscriptionBytes}`
								: `the cell retains at most ${LIVE.cellBytes} bytes of live answers`
					});
				}
				retained = decision.nextRetainedBytes;
				if (previous !== held) {
					unhold(view);
					view.held = held;
					add(subject.answers, held, view);
				}
				view.readVersion = decision.nextVersion;
				view.known = undefined;
				// the rows go first: their permissions are judged once their frame is on its way
				const taken =
					permissions === undefined
						? undefined
						: () => void Queue.offerUnsafe(permissions.wake, undefined);
				const unchanged = ops === undefined && previous === held && arrived === undefined;
				const image =
					ops !== undefined || unchanged || previous === undefined
						? undefined
						: imageOf(previous, held);
				// the answer's own length, or its ops', and the little that is this view's: no frame is written to be measured
				const at = { view: view.id, v: routed };
				const own =
					jsonBytes(at) + (arrived === undefined ? 0 : ARRIVALS + jsonBytes(arrived.arrivals));
				const frameOf = (carried: Ops) => own + DELTA_FRAME + carried.bytes,
					answerBytes = own + ANSWER_FRAME + held.valueBytes;
				// its frame carries the lane's position: the connection has heard it, and no frame need repeat it
				const send = (frame: Frame, length: number) => {
					const queued = conn.send(frame, length, taken);
					if (queued) conn.told = heardAt(conn.told, at.v);
					return queued;
				};
				const delta = (carried: Ops) =>
					send({ t: 'delta', ...at, ops: carried.list, ...arrived }, frameOf(carried));
				const delivery = selectWireDelivery({
					isDelta: ops !== undefined,
					hasPreviousValue: previous !== undefined,
					unchanged,
					reusableKnownHash: same,
					hasArrivals: arrived !== undefined,
					deltaFrameBytes: ops === undefined ? undefined : frameOf(ops),
					imageFrameBytes: image === undefined ? undefined : frameOf(image),
					answerFrameBytes: answerBytes
				});
				if (delivery === 'skip') return true;
				if (delivery === 'same' && known !== undefined) {
					const frame: Frame = { t: 'same', ...at, known };
					return send(frame, jsonBytes(frame));
				}
				if (delivery === 'delta' && ops !== undefined) return delta(ops);
				if (delivery === 'image_delta' && image !== undefined) return delta(image);
				return send({ t: 'answer', ...at, value: held.value, ...arrived }, answerBytes);
			};
			/** Moves a view to what its read answered, or drops it with the error it gave. */
			const answered = (
				conn: Conn,
				view: View,
				answer: Answer | undefined,
				expected: number | undefined,
				arrivals: readonly Json[] | undefined
			): boolean => {
				if (answer === undefined || expected === undefined) return true;
				if (answer instanceof Held)
					return put(conn, view, { _tag: 'Read', held: answer }, expected, arrivals);
				if (conn.views.get(view.id) !== view || view.readVersion !== expected) return true;
				dropView(conn, view.id);
				const { err } = answer;
				return say(conn, {
					t: 'error',
					view: view.id,
					code: err instanceof FuselageError ? err.code : 'internal',
					message: err instanceof Error ? err.message : String(err)
				});
			};

			/** Reads `batch` as `authority`, one of the readers who share each of its answers. */
			const readAll = Effect.fn('Live.readAll')(function* (
				authority: Authority,
				batch: readonly Want[],
				b: Bindings,
				shared?: SharedMap,
				prefix?: string,
				cacheAtVersion?: number
			): Effect.fn.Return<readonly Answer[]> {
				if (batch.length === 0) return [];
				const own: Want[] = [],
					mine: {
						readonly key: string;
						readonly want: Want;
						readonly made: Deferred.Deferred<SharedAnswer>;
					}[] = [];
				const slots = batch.map((want) => {
					if (shared === undefined) return undefined;
					const key = prefix === undefined ? want.key : `${prefix}${want.key}`;
					const held = shared.get(key);
					if (held !== undefined) return held.deferred;
					const made = Deferred.makeUnsafe<SharedAnswer>();
					shared.set(key, { ...want.depends, deferred: made });
					own.push(want);
					mine.push({ key, want, made });
					return made;
				});
				if (shared === undefined) own.push(...batch);
				reads += own.length;
				const read = Effect.fn('Live.read')(function* (wants: readonly Want[]) {
					const snapshots = new Map<string, ReadSnapshot>();
					const values = yield* reader
						.run(
							wants.map((want) => want.read),
							{ as: 'caller', authority, i18n: true },
							b
						)
						.pipe(Effect.provideService(ReadSnapshots, snapshots), read_first);
					if (values.length !== wants.length)
						return yield* Effect.fail(
							FuselageError.make(
								'internal',
								'decode',
								'The live read returned the wrong number of answers.'
							)
						);
					const answers: Held[] = [];
					for (const [index, want] of wants.entries()) {
						const ok = values[index];
						if (ok === undefined)
							return yield* Effect.fail(
								FuselageError.make('internal', 'decode', 'The live read returned no answer.')
							);
						const at = new Map<string, ReadSnapshot>();
						for (const key of sourceKeys(want.read)) {
							const snapshot = snapshots.get(key);
							if (snapshot !== undefined) at.set(key, snapshot);
						}
						answers.push(new Held(ok, seen(at)));
					}
					return answers;
				});
				const answers = read(own).pipe(
					Effect.tapError((error) =>
						Effect.logWarning(
							'A batched live read failed; each of its reads is retried alone',
							error
						)
					),
					Effect.catch(() =>
						Effect.forEach(
							own,
							(want) =>
								read([want]).pipe(
									Effect.match({
										onSuccess: (values): Answer =>
											values[0] ?? {
												err: FuselageError.make(
													'internal',
													'decode',
													'The live read returned no answer.'
												)
											},
										onFailure: (err): Answer => ({ err })
									})
								),
							{ concurrency: 'unbounded' }
						)
					)
				);
				if (shared === undefined) return yield* answers;
				yield* (own.length === 0 ? Effect.succeed([]) : answers).pipe(
					Effect.onExit((exit) => {
						if (prefix !== undefined)
							for (const { key, made } of mine)
								if (shared.get(key)?.deferred === made) shared.delete(key);
						const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
						const fallback: SharedAnswer = interrupted
							? { retry: true }
							: {
									err: FuselageError.make('internal', 'decode', 'The live read returned no answer.')
								};
						if (Exit.isSuccess(exit) && cacheAtVersion !== undefined && v === cacheAtVersion) {
							for (const [index, { want }] of mine.entries()) {
								const answer = exit.value[index];
								if (want.cacheable && answer instanceof Held)
									cacheSet(want.key, {
										...want.depends,
										v: cacheAtVersion,
										answer,
										bytes: answer.bytes,
										today: b.today
									});
							}
						}
						return Effect.forEach(
							mine,
							({ made }, index) =>
								Deferred.succeed(
									made,
									(Exit.isSuccess(exit) ? exit.value[index] : undefined) ?? fallback
								),
							{ discard: true }
						);
					})
				);
				const resolved = yield* Effect.forEach(slots, (slot) =>
					slot === undefined
						? Effect.succeed<SharedAnswer>({
								err: FuselageError.make('internal', 'decode', 'The live read returned no answer.')
							})
						: Deferred.await(slot)
				);
				const retryAt: number[] = [];
				const retried: Want[] = [];
				const out: Answer[] = [];
				for (const [index, entry] of resolved.entries()) {
					if ('retry' in entry) {
						const want = batch[index];
						if (want !== undefined) {
							retryAt.push(index);
							retried.push(want);
						}
						out.push({
							err: FuselageError.make('internal', 'decode', 'The live read returned no answer.')
						});
					} else {
						out.push(entry);
					}
				}
				if (retried.length > 0) {
					const again = yield* readAll(authority, retried, b);
					for (const [i, target] of retryAt.entries()) {
						const entry = again[i];
						if (entry !== undefined) out[target] = entry;
					}
				}
				return out;
			});
			const answer = Effect.fn('Live.answer')(function* (
				conn: Conn,
				views: readonly View[],
				b: Bindings,
				shared: SharedMap,
				options: {
					readonly arrivals?: (view: View) => readonly Json[] | undefined;
					readonly prefix?: string;
					readonly cacheAtVersion?: number | undefined;
				} = {}
			) {
				if (views.length === 0) return;
				const tickets = views.map((view) => ++view.readVersion);
				const values = yield* readAll(
					conn.authority,
					views.map((view) => view.subject),
					b,
					shared,
					options.prefix,
					options.cacheAtVersion
				);
				for (const [i, view] of views.entries())
					yield* sent(conn, answered(conn, view, values[i], tickets[i], options.arrivals?.(view)));
			});
			// an answer's rows by key, one list for every view judged by it
			const listed = new WeakMap<Held, ReadonlyMap<string, Row>>();
			const rowsOf = ({ held, subject: { read } }: View): ReadonlyMap<string, Row> => {
				if (held === undefined) return UNJUDGED;
				let rows = listed.get(held);
				if (rows === undefined) {
					const root =
						read.kind === 'request' && read.one === true ? read.roots[0]?.root : undefined;
					rows = new Map(answered_rows(held.value, root).map((row) => [row.key, row]));
					listed.set(held, rows);
				}
				return rows;
			};
			/** Judges the view's rows that changed since they were judged, and sends what each pass answers. */
			const judgeRows = Effect.fn('Live.judge')(function* (conn: Conn, id: string) {
				const view = conn.views.get(id);
				const asked = view?.permissions;
				if (view === undefined || asked === undefined) return;
				const rows = rowsOf(view);
				const changed: Row[] = [];
				let standing = new Map<string, Row>();
				for (const [key, at] of rows) {
					const before = asked.judged.get(key);
					if (before !== undefined && jsonEqual(before.row, at.row)) standing.set(key, at);
					else changed.push(at);
				}
				asked.judged = standing;
				for (const pass of Arr.chunksOf(changed, JUDGED_ROWS)) {
					const judged = yield* judging.withPermit(
						Effect.result(asked.judge(ids_by_root(pass), conn.authority, give_way))
					);
					if (conn.views.get(id)?.permissions !== asked) return;
					if (Result.isFailure(judged)) {
						// the rows stay unjudged: the view's next change judges them again
						yield* Effect.logWarning(
							'A view’s record permissions could not be judged.',
							judged.failure
						);
						yield* sent(
							conn,
							say(conn, { t: 'unjudged', view: id, ...wire_error(judged.failure).body.error })
						);
						return;
					}
					// the parent they are edited through changed meanwhile: what stood before is judged again
					if (asked.judged !== standing) asked.judged = standing = new Map();
					for (const at of pass) standing.set(at.key, at);
					yield* sent(conn, say(conn, { t: 'permissions', view: id, rows: judged.success }));
				}
				if (asked.judged === standing && standing.size === rows.size) asked.judged = rows;
			});

			/** Tells a connection the lane's position, unless a frame of its own has carried it. */
			const hear = (conn: Conn, position: Frame, bytes: number): boolean => {
				if (!unheard(conn.told, routed)) return true;
				conn.told = heardAt(conn.told, routed);
				return conn.send(position, bytes);
			};
			const flush = Effect.fn('Live.flush')(function* () {
				queued = false;
				routed = v;
				const flushV = routed;
				const batch = pending;
				pending = [];
				const b = yield* bindings;
				syncToday(b.today);
				const memberships = manifest.workspace.memberships;
				const roleChange =
					memberships?.bundles !== undefined &&
					batch.some(({ captured }) => captured.model === memberships.bundles?.levels);
				const changed = new Set(
					batch.flatMap(({ captured: c }) =>
						memberships !== undefined &&
						(c.model === memberships.model || c.model === memberships.bundles?.assignments)
							? [c.old?.['member'], c.new?.['member']]
									.filter((id): id is string => typeof id === 'string')
									.map((id) => 'member:' + id)
							: c.model === 'sys_session' &&
								  c.op === 'delete' &&
								  typeof c.old?.['user'] === 'string'
								? [`member:${c.old['user']}`]
								: c.model === 'sys_user' &&
									  PRINCIPAL.some(
											(field) => JSON.stringify(c.old?.[field]) !== JSON.stringify(c.new?.[field])
									  )
									? [`member:${c.id}`]
									: c.model === 'sys_api_key' && c.old?.['revision'] !== c.new?.['revision']
										? [`api_key:${c.id}`]
										: []
					)
				);
				const revoked = new Set<Conn>();
				for (const [day, dated] of byDay)
					if (roleChange || day !== b.today) for (const conn of dated) revoked.add(conn);
				for (const actor of changed) for (const conn of byActor.get(actor) ?? []) revoked.add(conn);
				for (const conn of revoked) yield* disconnect(conn.id);

				// each open read the batch reaches, with its captures; a read a late capture reaches is told by a read alone
				const captures = batch.map(({ captured }) => captured);
				const reached = new Map<Subject, Captured[]>();
				const outrun = new Set<Subject>();
				for (const { captured: c, late } of batch)
					for (const subject of reaching(routes, c.model, c.old, c.new, () => changedColumns(c))) {
						const own = reached.get(subject);
						if (own === undefined) reached.set(subject, [c]);
						else own.push(c);
						if (late) outrun.add(subject);
					}
				for (const { model, id } of captures)
					for (const { permissions } of byParent.get(`${model}\u0000${id}`) ?? [])
						if (permissions !== undefined) {
							permissions.judged = UNJUDGED;
							Queue.offerUnsafe(permissions.wake, undefined);
						}
				const arrivals = ({ arrivalsAfter: after, subject }: View): readonly Json[] | undefined =>
					after === undefined || !subject.arrives
						? undefined
						: batch.flatMap(({ captured, version }) =>
								version > after ? patch.arrivals(subject.plan, captured) : []
							);
				/** Whether the batch brings a read's views arrivals: news to each, though its answer stands. */
				const arriving = ({ arrives, plan }: Subject): boolean =>
					arrives && captures.some((c) => patch.arrivals(plan, c).length > 0);
				// by read, each capture whose record an earlier one changed: a batch rarely holds a record twice
				const again = (own: readonly Captured[]): patch.Known['earlier'] =>
					changedSince(own, patch.recordKey, (c) =>
						c.old === null || c.new === null ? 'all' : changedColumns(c)
					);
				const twice = again(captures).size > 0;
				const earlier = new Map<Subject, patch.Known['earlier']>();
				if (twice) for (const [subject, own] of reached) earlier.set(subject, again(own));
				const earlierOf = (subject: Subject) => earlier.get(subject) ?? NONE_EARLIER;
				// the `$sync` of each record a delivery concerns, or a row change may move, in a view whose filter tests it: one
				// statement for the flush (a view it cannot tell is read again)
				const synced = yield* read_first(
					syncAt(
						db,
						manifest,
						catalog,
						captures,
						[...reached].map(([{ plan, reads }, captured]) => ({ plan, reads, captured })),
						changedColumns,
						judgedAt
					)
				).pipe(
					Effect.catch((error) =>
						Effect.logWarning(
							'The live `$sync` statement failed; the views it would judge are read again',
							error
						).pipe(Effect.as(new Map<Captured, patch.SyncAt>()))
					)
				);
				const sync = (c: Captured) => synced?.get(c);
				// what no view's JavaScript can judge of the commit's images, judged together in one statement
				const asks: Ask[] = [];
				for (const [subject, own] of reached) {
					const { plan, reads, authority } = subject;
					const found: Pick<Ask, 'plan' | 'image' | 'sync'>[] = [];
					const known = { reads, changed: changedColumns, earlier: earlierOf(subject), sync };
					for (const c of own) patch.unjudged(plan, c, b, known, found);
					for (const ask of found)
						asks.push({
							...ask,
							authority,
							columns: reads.get(ask.plan.key)?.filter.get(ask.plan.model)
						});
				}
				const probed =
					asks.length === 0 ? undefined : yield* read_first(probe(db, catalog, b, asks));
				let hit = 0,
					patched = 0;
				const fallback = new Set<View>();
				reads = (synced === undefined ? 0 : 1) + (asks.length === 0 ? 0 : 1);
				const shared: SharedMap = new Map();

				/** What the batch asks of an answer to a read it reaches. */
				const resolve = (subject: Subject, held: Held): Told => {
					const { plan, reads, authority, depends, scope } = subject;
					const ids = new Map<ReadView, Set<string>>();
					const known: patch.Known = {
						cat: catalog,
						reads,
						changed: changedColumns,
						probed: (leaf, image, state) => probed?.(leaf, image, state),
						sync,
						scoped: (path, query) => layerScoped(authority, path, query),
						earlier: earlierOf(subject),
						fetched: (leaf, id) => ids.get(leaf)?.has(id) === true
					};
					const load = (leaf: ReadView, count: number) => ({
						count,
						limit: leaf.limit,
						hasFetchAll: leaf.fetchAll !== undefined
					});
					const rows: patch.Resolved[] = [];
					for (const c of reached.get(subject) ?? []) {
						const changes = patch.resolve(plan, held.value, c, b, held.seen.at, known);
						if (changes === undefined) return REREAD;
						for (const change of changes) {
							rows.push(change);
							if (!('fetch' in change) || change.plan.kind !== 'read') continue;
							const own = ids.get(change.plan) ?? new Set<string>();
							ids.set(change.plan, own.add(change.id));
							// past what the page is worth, the rest of the batch need not be told
							if (rereadsWhole(load(change.plan, own.size))) return REREAD;
						}
					}
					const strategy = decidePatchStrategy({
						hasValue: true,
						resolveFailed: false,
						changeCount: rows.length,
						pageRefetchCounts: [...ids].map(([leaf, own]) => load(leaf, own.size))
					});
					if (strategy === 'noop') return NOTHING;
					if (strategy === 'refetch') return REREAD;
					// where each change's row is read again: with its page's other rows in one statement (`fetchAll`), else alone
					const want = (read: ReadIR): Want => ({
						read,
						key: `${scope}\u0000${canonical(read)}`,
						depends,
						cacheable: false
					});
					const pages = new Map<ReadView, (id: string) => Refetch>();
					for (const [leaf, own] of ids) {
						const all = leaf.fetchAll?.([...own]);
						if (all === undefined) continue;
						const page = want(all.read);
						// the page's one answer, decoded once for all its rows
						let told: Held | undefined, byId: ReadonlyMap<string, ViewRow> | undefined;
						pages.set(leaf, (id) => ({
							want: page,
							row: (answer) => {
								if (answer !== told) [told, byId] = [answer, all.rows(answer.value)];
								return byId === undefined ? undefined : (byId.get(id) ?? null);
							}
						}));
					}
					const refetches = rows.map((change): Refetch | null | undefined => {
						if (!('fetch' in change)) return null;
						const page = change.plan.kind === 'read' ? pages.get(change.plan) : undefined;
						if (page !== undefined) return page(change.id);
						const one = change.plan.fetch?.(change.id);
						return one === undefined
							? undefined
							: { want: want(one.read), row: (answer) => one.row(answer.value) };
					});
					return {
						_tag: 'Patch',
						held,
						rows,
						refetches,
						fetch: refetches.flatMap((at) => (at == null ? [] : [at.want])),
						outcome: undefined
					};
				};
				/**
				 * What the batch asks of an answer of a read it reaches: `planFlush` asks once an answer, however many views
				 * hold it. An answer the batch leaves as it was is still a patch of nothing where its views have arrivals to hear.
				 */
				const tell = (subject: Subject, held: Held): Told => {
					if (outrun.has(subject)) return REREAD;
					const result = Result.try(() => resolve(subject, held));
					const told = Result.isFailure(result) ? REREAD : result.success;
					return told._tag === 'Nothing' && arriving(subject)
						? { _tag: 'Patch', held, rows: [], refetches: [], fetch: [], outcome: { _tag: 'Same' } }
						: told;
				};
				const outcomeOf = (
					{ held, rows, refetches }: Patch,
					answers: ReadonlyMap<string, Answer | undefined>
				): Outcome => {
					const work = patch.patching(held.value);
					for (const [i, change] of rows.entries()) {
						const refetch = refetches[i];
						let row = 'row' in change ? change.row : undefined;
						if ('fetch' in change) {
							const answer = refetch == null ? undefined : answers.get(refetch.want.key);
							if (refetch == null || !(answer instanceof Held)) return REREAD;
							row = refetch.row(answer);
						}
						if (!patch.apply(work, change, row, held.seen.at)) return REREAD;
					}
					patch.settle(work);
					const { value, ops, bytes, whole } = work;
					if ((ops.length === 0 && !whole) || jsonEqual(held.value, value)) return { _tag: 'Same' };
					// a count changed: no op carries it, so the answer goes whole
					return whole
						? { _tag: 'Moved', held: new Held(value, held.seen), ops: undefined }
						: {
								_tag: 'Moved',
								held: new Held(value, held.seen, held.valueBytes + bytes),
								ops: carried(patch.coalesceOps(ops, patch.holds(held.value)))
							};
				};
				const plan = planFlush(reached.keys(), {
					answers: (subject: Subject) => subject.answers,
					unanswered: (subject: Subject) => subject.unanswered,
					tell,
					key: (want: Want) => want.key
				});
				const push = (into: Map<Subject, View[]>, view: View) => {
					const own = into.get(view.subject);
					if (own === undefined) into.set(view.subject, [view]);
					else own.push(view);
				};
				// the views that take their read's whole answer; and the connections with a read to wait for, which take this
				// flush's frames together once it is in
				const rereading = new Map<Subject, View[]>();
				const waiting = new Set<Conn>();
				const awaits = (view: View) => {
					const conn = view.subject.views.get(view);
					if (conn !== undefined) waiting.add(conn);
				};
				for (const { views } of plan.rereads)
					for (const view of views) {
						hit++;
						push(rereading, view);
						awaits(view);
					}
				for (const { views, told } of plan.patches) {
					hit += views.size;
					if (told.fetch.length === 0) continue;
					for (const view of views) {
						fallback.add(view);
						awaits(view);
					}
				}
				/** What a patch makes of its answer, told once for every view holding it. */
				const settle = (by: Patch, answers: ReadonlyMap<string, Answer | undefined>): Outcome => {
					if (by.outcome === undefined) {
						const result = Result.try(() => outcomeOf(by, answers));
						by.outcome = Result.isFailure(result) ? REREAD : result.success;
					}
					return by.outcome;
				};
				/** Whether a patch leaves its answer as it was and brings its views nothing: they are not visited. */
				const idle = (subject: Subject, outcome: Outcome) =>
					outcome._tag === 'Same' && !arriving(subject);
				/** Moves views by the patch their answer takes; one it does not hold for takes its read's whole answer (`into`). */
				const move = Effect.fnUntraced(function* (
					subject: Subject,
					views: Iterable<View>,
					by: Patch,
					outcome: Outcome,
					into: Map<Subject, View[]>
				) {
					for (const view of views) {
						const conn = subject.views.get(view);
						if (conn === undefined) continue;
						if (outcome._tag === 'Reread' || view.held !== by.held) {
							push(into, view);
							continue;
						}
						const incoming = arrivals(view);
						if (outcome._tag === 'Same' && !incoming?.length) continue;
						patched++;
						yield* sent(
							conn,
							put(
								conn,
								view,
								outcome._tag === 'Same' ? { _tag: 'Moved', held: by.held, ops: NO_OPS } : outcome,
								view.readVersion,
								incoming
							)
						);
					}
				});
				// the patches the commits' own images tell are sent at once; those of a connection waiting for a read, and those
				// that read rows again, once the reads are in
				const none = new Map<string, Answer>();
				const later: {
					readonly subject: Subject;
					readonly views: readonly View[];
					readonly by: Patch;
				}[] = [];
				for (const { read: subject, views, told: by } of plan.patches) {
					if (by.fetch.length > 0) {
						later.push({ subject, views: [...views], by });
						continue;
					}
					const outcome = settle(by, none);
					if (idle(subject, outcome)) continue;
					if (outcome._tag === 'Reread') {
						for (const view of views) {
							push(rereading, view);
							awaits(view);
						}
						continue;
					}
					const now: View[] = [],
						held: View[] = [];
					for (const view of views) {
						const conn = subject.views.get(view);
						(conn !== undefined && waiting.has(conn) ? held : now).push(view);
					}
					yield* move(subject, now, by, outcome, rereading);
					if (held.length > 0) later.push({ subject, views: held, by });
				}
				/** Runs reads the flush lacks, each once under a reader of its read: one batch a reader. */
				const readEach = Effect.fnUntraced(function* (wants: Iterable<readonly [Authority, Want]>) {
					const byReader = new Map<Authority, Want[]>();
					for (const [authority, want] of wants) {
						const own = byReader.get(authority);
						if (own === undefined) byReader.set(authority, [want]);
						else own.push(want);
					}
					const answers = new Map<string, Answer | undefined>();
					yield* Effect.forEach(
						byReader,
						([authority, own]) =>
							Effect.map(readAll(authority, own, b, shared, undefined, flushV), (values) => {
								for (const [i, want] of own.entries()) answers.set(want.key, values[i]);
							}),
						{ concurrency: 'unbounded', discard: true }
					);
					return answers;
				});
				/** Reads each of `asked` again, once for all its views, with the rows `fetches` names; each view is sent the answer. */
				const answerWhole = Effect.fnUntraced(function* (
					asked: ReadonlyMap<Subject, readonly View[]>,
					fetches: Iterable<readonly [Authority, Want]>
				) {
					const tickets = new Map<View, number>();
					for (const views of asked.values())
						for (const view of views) tickets.set(view, ++view.readVersion);
					const answers = yield* readEach([
						...[...asked.keys()].map((subject) => [subject.authority, subject] as const),
						...fetches
					]);
					for (const [subject, views] of asked)
						for (const view of views) {
							const conn = subject.views.get(view);
							if (conn === undefined) continue;
							fallback.add(view);
							yield* sent(
								conn,
								answered(conn, view, answers.get(subject.key), tickets.get(view), arrivals(view))
							);
						}
					return answers;
				});
				if (rereading.size > 0 || later.length > 0) {
					const answers = yield* answerWhole(
						rereading,
						[...plan.fetches.values()].map(({ want, read }) => [read.authority, want] as const)
					);
					const failed = new Map<Subject, View[]>();
					for (const { subject, views, by } of later) {
						const outcome = settle(by, answers);
						if (!idle(subject, outcome)) yield* move(subject, views, by, outcome, failed);
					}
					// a patch that did not hold once its rows were read: its read's whole answer, read at most once in the flush
					if (failed.size > 0) yield* answerWhole(failed, []);
				}
				for (const view of fallback) view.conservative = true;
				conservative += fallback.size;
				yield* Effect.logDebug(
					`live v=${routed} rows=${batch.length} views=${hit} patched=${patched} conservative=${fallback.size} reads=${reads}`
				);
			});

			yield* Effect.gen(function* () {
				while (true) {
					const work = yield* Queue.take(lane);
					if (work._tag === 'Barrier') yield* Deferred.succeed(work.done, undefined);
					else if (work._tag === 'Reached') {
						const position: Frame = { t: 'v', v: routed },
							bytes = jsonBytes(position);
						for (const conn of [...(byActor.get(work.actor) ?? [])])
							yield* sent(conn, hear(conn, position, bytes));
					} else
						yield* flush().pipe(
							Effect.catchDefect((defect) =>
								Effect.logError('Live routing failed. Clients will reconnect.', defect).pipe(
									Effect.andThen(
										Effect.forEach([...conns.keys()], (id) => disconnect(id, true), {
											discard: true
										})
									)
								)
							)
						);
				}
			}).pipe(Effect.forkScoped);
			yield* Effect.addFinalizer(() =>
				Effect.forEach([...conns.keys()], (id) => disconnect(id), { discard: true })
			);
			const identityModels = new Set([
				'sys_user',
				'sys_team',
				...membershipModels(manifest.workspace)
			]);
			let identityEpoch = 0;
			/** An instance's `status` is the engine's own account of its reads: writing it is no news to them. */
			const ownStatus = (c: Captured) => {
				if (c.model !== 'sys_integration' || c.old === null || c.new === null) return false;
				const changed = changedColumns(c);
				return (
					changed.has('status') &&
					[...changed].every((column) => column === 'status' || column === 'revision')
				);
			};
			/**
			 * Each model's last commit, a decision on its held rows included, so a reader of one can tell whether it still stands
			 * without asking the database.
			 */
			const writtenAt = new Map<string, number>();
			/** The last commit that may have concerned any of them. */
			let writtenAll = 0;
			const applyCaptured = (captured: readonly Captured[]): number => {
				if (captured.length === 0) return v;
				v++;
				const stored = storedCaptures(catalog, captured);
				const mutated = new Set<string>();
				for (const row of stored) mutated.add(row.model);
				for (const row of stored) {
					if (!ownStatus(row)) writtenAt.set(row.model, v);
					const held = row.model === 'fus_approvals' ? heldModels(row) : [];
					if (held === 'all') writtenAll = v;
					else for (const model of held) writtenAt.set(model, v);
				}
				let identityChanged = false;
				for (const model of mutated) {
					if (identityModels.has(model)) {
						identityEpoch++;
						identityChanged = true;
						break;
					}
				}
				if (identityChanged) {
					commitLog = invalidateCommitLog(commitLog, v, { identityEpoch });
				} else {
					const logCaptures: CommitLogCapture[] = [];
					let allInvalidated = false;
					for (const row of stored) {
						const changed = changedColumns(row);
						if (
							row.model === 'sys_user' &&
							(!jsonEqual(row.old?.['name'], row.new?.['name']) ||
								!jsonEqual(row.old?.['email'], row.new?.['email']))
						) {
							// Any view may render user display names or emails; fail-closed by invalidating commit log.
							allInvalidated = true;
							break;
						}
						if (row.model === 'fus_approvals') {
							const held = heldModels(row);
							if (held === 'all') {
								allInvalidated = true;
								break;
							}
							for (const heldModel of held) {
								logCaptures.push({
									model: heldModel,
									old: null,
									new: null,
									changed: new Set()
								});
							}
						}
						logCaptures.push({
							model: row.model,
							old: row.old,
							new: row.new,
							changed
						});
					}
					if (allInvalidated) {
						commitLog = invalidateCommitLog(commitLog, v);
					} else {
						commitLog = appendCommitLog(commitLog, v, logCaptures);
					}
				}
				for (const [model, rows] of Map.groupBy(stored, (row) => row.model)) {
					const stale = (on: Depends | undefined) =>
						on !== undefined && rows.some((row) => touches(on, row));
					for (const key of cachedBy.get(model) ?? [])
						if (stale(snapshotCache.get(key))) cacheDelete(key);
					for (const [key, entry] of inflight) if (stale(entry)) inflight.delete(key);
				}
				for (const row of stored)
					pending.push({
						captured: row,
						version: v,
						late: takenLate(latest, patch.recordKey(row), row.op, row.revision, v, TAKEN)
					});
				queue();
				return v;
			};

			return Live.of({
				v: Effect.sync(() => v),
				written: (model) => Math.max(writtenAt.get(model) ?? 0, writtenAll),
				connect: (authority) =>
					Stream.unwrap(
						Effect.gen(function* () {
							const frames = yield* Queue.dropping<
								{ frame: Frame; bytes: number; taken: (() => void) | undefined },
								Cause.Done
							>(LIVE.connectionFrames);
							let queuedBytes = 0;
							const scope = yield* Scope.fork(generation);
							const id = `c${++n}`;
							const conn: Conn = {
								id,
								authority,
								told: routed,
								views: new Map(),
								scope,
								send: (frame, bytes, taken) => {
									if (
										queuedBytes + bytes > LIVE.connectionQueueBytes ||
										!Queue.offerUnsafe(frames, { frame, bytes, taken })
									)
										return false;
									queuedBytes += bytes;
									return true;
								},
								end: (discard) => {
									Queue.endUnsafe(frames);
									if (discard) Queue.shutdownUnsafe(frames);
								}
							};
							if (conns.size >= LIVE.maxConnections) {
								const oldest = conns.keys().next().value;
								if (oldest !== undefined) yield* disconnect(oldest, true);
							}
							conns.set(id, conn);
							enlist(conn);
							yield* sent(conn, say(conn, { t: 'hello', conn: id, v: routed, epoch: hubEpoch }));
							yield* Effect.addFinalizer(() => disconnect(id));
							return Stream.fromQueue(frames).pipe(
								Stream.map(({ frame, bytes, taken }) => {
									queuedBytes -= bytes;
									taken?.();
									return frame;
								})
							);
						})
					),
				authorityOf: (id) => Effect.sync(() => Option.fromNullishOr(conns.get(id)?.authority)),
				register: Effect.fn('Live.register')(function* (
					connId: string,
					id: string,
					view: LiveView
				) {
					const conn = conns.get(connId);
					if (conn === undefined)
						return yield* Effect.fail(
							FuselageError.make('not_found', 'admission', 'the live connection is gone')
						);
					if (
						conn.authority.membershipDay !== undefined &&
						conn.authority.membershipDay !== (yield* bindings).today
					) {
						yield* disconnect(connId, true);
						return yield* Effect.fail(
							FuselageError.make('not_found', 'admission', 'the live connection is gone')
						);
					}
					const b = yield* bindings;
					const made = yield* subjectOf(view.read, conn.authority, b);
					const asked = view.permissions;
					const permissions: Judging | undefined =
						asked === undefined
							? undefined
							: { ...asked, judged: UNJUDGED, wake: yield* Queue.sliding<void>(1) };
					// it may have ended while its read was compiled: a view held for it would never be released
					if (conns.get(connId) !== conn)
						return yield* Effect.fail(
							FuselageError.make('not_found', 'admission', 'the live connection is gone')
						);
					if (!conn.views.has(id) && conn.views.size >= LIVE.perConnection)
						return yield* Effect.fail(
							FuselageError.make(
								'too_many_subscriptions',
								'admission',
								`a connection holds at most ${LIVE.perConnection} live views`
							)
						);
					dropView(conn, id);
					const subject = subjects.get(made.key) ?? made;
					const state: View = {
						id,
						subject,
						known: view.known,
						held: undefined,
						readVersion: 0,
						arrivalsAfter: undefined,
						permissions
					};
					hold(conn, state);
					if (permissions !== undefined)
						yield* Stream.fromQueue(permissions.wake).pipe(
							Stream.runForEach(() => Effect.andThen(written, judgeRows(conn, id))),
							Effect.forkIn(conn.scope)
						);
					const at = v;
					syncToday(b.today);
					// a registration naming the image it holds is answered from the cache too: `put` says `same` when it still is
					const { cacheable } = subject;
					if (cacheable) {
						const cached = cacheGet(subject.key, b.today);
						if (cached !== undefined) {
							const read = { _tag: 'Read', held: cached.answer } as const;
							yield* sent(conn, put(conn, state, read, ++state.readVersion, undefined));
							state.arrivalsAfter = v;
							return;
						}
						if (
							view.permissions === undefined &&
							view.known !== undefined &&
							view.since_v !== undefined &&
							view.epoch !== undefined
						) {
							const catchUp = planDeltaCatchUp(commitLog, {
								epoch: view.epoch,
								sinceV: view.since_v,
								today: b.today,
								identityEpoch,
								models: subject.plan.models,
								columns: subject.columns
							});
							if (catchUp.kind === 'unchanged') {
								state.known = undefined;
								const position = Math.max(routed, at);
								const queued = say(conn, {
									t: 'same',
									view: state.id,
									v: position,
									known: view.known
								});
								if (queued) conn.told = heardAt(conn.told, position);
								yield* sent(conn, queued);
								state.arrivalsAfter = v;
								return;
							}
						}
					}
					yield* answer(conn, [state], b, inflight, {
						prefix: `${at}\u0000${cacheable ? b.today : b.now}\u0000`,
						cacheAtVersion: cacheable ? at : undefined
					});
					state.arrivalsAfter = v;
				}),
				drop: (connId, id) =>
					Effect.sync(() => {
						const conn = conns.get(connId);
						if (conn !== undefined) dropView(conn, id);
					}),

				publish(captured: readonly Captured[]): number {
					if (captured.length === 0) return v;
					const nextV = applyCaptured(captured);
					onDelta?.(captured);
					return nextV;
				},
				/**
				 * A commit may have landed whose answer never arrived (`write/publication.kernel.ts`). Only that answer named the
				 * rows it changed, so nothing held of any model stands: the answer cache and the catch-up log go, and every
				 * connection ends for its client to open again, its views read anew by an identity resolved anew.
				 */
				lost: Effect.suspend(() => {
					writtenAll = ++v;
					identityEpoch++;
					cacheClear();
					inflight.clear();
					commitLog = invalidateCommitLog(commitLog, v, { identityEpoch });
					queue();
					return Effect.forEach([...conns.keys()], (id) => disconnect(id, true), { discard: true });
				}),
				identityEpoch: () => identityEpoch,
				ingestDelta: (captured) =>
					Effect.sync(() => {
						applyCaptured(captured);
					}),
				sweep: Effect.sync(() => ({
					conservative,
					views: [...conns.values()].flatMap((conn) =>
						[...conn.views.values()]
							.filter((view) => view.conservative)
							.map((view) => `${conn.id}/${view.id}`)
					)
				})),
				retained: Effect.sync(() => retained),

				reached: (authority) =>
					Effect.asVoid(Queue.offer(lane, { _tag: 'Reached', actor: actor_ref(authority.actor) })),
				settled: Effect.gen(function* () {
					const done = yield* Deferred.make<void>();
					yield* Queue.offer(lane, { _tag: 'Barrier', done });
					yield* Deferred.await(done);
				}),
				authorize: Effect.fn('Live.authorize')(function* (connId: string, authority: Authority) {
					const conn = conns.get(connId);
					if (conn === undefined) return;
					commitLog = invalidateCommitLog(commitLog, v);
					delist(conn);
					conn.authority = authority;
					enlist(conn);
					const views: View[] = [];
					const b = yield* bindings;
					for (const previous of [...conn.views.values()]) {
						const made = yield* subjectOf(previous.subject.read, authority, b);
						if (conn.views.get(previous.id) !== previous) continue;
						release(previous);
						const view: View = {
							...previous,
							subject: subjects.get(made.key) ?? made,
							permissions:
								previous.permissions === undefined
									? undefined
									: { ...previous.permissions, judged: UNJUDGED },
							held: undefined,
							known: undefined
						};
						hold(conn, view);
						views.push(view);
					}
					yield* answer(conn, views, b, new Map());
				}),
				close: Effect.fn('Live.close')(function* (release: string) {
					cacheClear();
					inflight.clear();
					commitLog = invalidateCommitLog(commitLog, v, { epoch: `closed:${release}` });
					for (const conn of [...conns.values()]) {
						yield* sent(conn, say(conn, { t: 'close', release }));
						yield* disconnect(conn.id);
					}
				})
			});
		})
	);

export const LiveHubLive: Layer.Layer<Live, never, Manifest | Reads | TenantDb> = liveHub();
