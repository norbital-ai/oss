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
import {
	grantedArms,
	historyArms,
	operand_value,
	readPredicates,
	viewQuery
} from '../access/authority.ts';
import type { EngineManifest } from '../manifest.ts';
import { bindingsAt } from '../query/reader.ts';
import { readTargets } from '../query/engine.ts';
import { Live, Manifest, Reads, type LiveView, type RowJudge } from '../services.ts';
import { TenantDb } from '../db/tenant-db.ts';
import type { Json } from '../../decl/values.ts';
import {
	argument_list,
	DEFAULT_QUERY,
	type Catalog,
	type Pred,
	type SelectIR
} from '@norbital-ai/store';
import { canonical, sha256_hex } from '@norbital-ai/store/hash';
import { wire_error, type Frame, type LiveErrorCode, type PatchOp } from '../../protocol/wire.ts';
import { PatchOps } from '../../protocol/schema.ts';
import { JUDGED_ROWS, answered_rows, ids_by_root } from '../../protocol/record-contracts.ts';
import type { Authority, Bindings, Captured } from '../contracts.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { catalog_of } from '../access/pred.ts';
import { storedCaptures } from '../db/stored.ts';
import { ReadSnapshots, type ReadSnapshot } from '../query/snapshot.ts';
import {
	ViewCompiler,
	same,
	sourceKeys,
	type ReadView,
	type ViewPlan,
	type ViewRow
} from '../query/view.ts';
import * as patch from './patch.ts';
import { decidePatchStrategy, decideViewPut, selectWireDelivery } from './patch.kernel.ts';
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

/** A view's rows being judged: each row as it stood when last judged, and the queue waking its fiber. */
type Judging = RowJudge & {
	readonly judged: Map<string, Json>;
	readonly wake: Queue.Queue<void>;
};
type View = Omit<LiveView, 'known' | 'since_v' | 'epoch' | 'permissions'> & {
	id: string;
	known?: string | undefined;
	plan: ViewPlan;
	/** What each statement leaf reads (`fields.ts`), by plan key. */
	reads: ReadonlyMap<string, LeafReads>;
	/** The columns its statements read, by model, across them (`reach`): what routes an update to it. */
	columns: ReadonlyMap<string, Columns>;
	snapshots: patch.Snapshots;
	readVersion: number;
	bytes: number;
	valueBytes: number;
	value: Json | undefined;
	arrivalsAfter: number | undefined;
	permissions: Judging | undefined;
	conservative?: true;
};
type Conn = {
	id: string;
	authority: Authority;
	/** Queues the frame; `taken` runs once the connection's stream takes it, on its way to the client. */
	send(frame: Frame, taken?: () => void): Effect.Effect<void>;
	end(discard: boolean): void;
	/** The lane position its client last heard. */
	told: number;
	views: Map<string, View>;
	scope: Scope.Closeable;
};

type ReadAnswer = { ok: Json; snapshots: patch.Snapshots };
type Answer = ReadAnswer | { err: unknown };
type SharedAnswer = Answer | { readonly retry: true };
/** What a read depends on: the models it reads (`targets`), and those every answer may carry (`models`). */
type Depends = {
	readonly targets: ReadonlySet<string>;
	readonly models: ReadonlySet<string>;
};
type InflightEntry = Depends & {
	readonly deferred: Deferred.Deferred<SharedAnswer>;
};
type SharedMap = Map<string, InflightEntry>;
type SnapshotEntry = Depends & {
	readonly v: number;
	readonly answer: ReadAnswer;
	readonly bytes: number;
	readonly today: string;
};

const utf8 = new TextEncoder();
const bytesOf = (text: string) => utf8.encode(text).byteLength;
const carried = Schema.is(PatchOps);
/** The longest one of its statements waits for the reads in flight. */
const JUDGE_WAIT = '100 millis';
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
		return !same(c.old?.['name'], c.new?.['name']) || !same(c.old?.['email'], c.new?.['email']);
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
	const walk = (leaf: ViewPlan): void => {
		if (leaf.kind === 'request') {
			for (const root of leaf.roots) walk(root.plan);
			return;
		}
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
	};
	walk(plan);
	return out;
};
/** Whether the reader's scope may hide a row of a layer (`orders.lines`): an arm short of `true` filters it. */
const layerScoped = (authority: Authority, path: string, query: string): boolean => {
	const arms = readPredicates(authority, path, query);
	return (
		arms !== undefined && arms.length > 0 && !arms.some((arm) => arm.t === 'const' && arm.value)
	);
};
const isActorPrivate = (item: ReadIR): boolean => {
	if (item.kind === 'request')
		return item.roots.some((r) =>
			'read' in r ? isActorPrivate(r.read) : r.as_of.some(isActorPrivate)
		);
	if (
		item.kind === 'inbox' ||
		item.kind === 'approvals' ||
		item.kind === 'conversations' ||
		item.kind === 'transcript' ||
		item.kind === 'runs'
	)
		return true;
	return item.model === 'sys_user' && item.query === 'personal';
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
const collectPredVars = (p: Pred | undefined, out: Set<string>): void => {
	if (p === undefined) return;
	if (p.t === 'and' || p.t === 'or') {
		for (const part of p.of) collectPredVars(part, out);
	} else if (p.t === 'not') {
		collectPredVars(p.of, out);
	} else if (p.t === 'one' || p.t === 'many' || p.t === 'arm' || p.t === 'each') {
		collectPredVars(p.pred, out);
	} else if (p.t === 'cmp') {
		if (p.arg._tag === 'Var') out.add(p.arg.text);
	} else if (p.t === 'in') {
		if (!argument_list(p.args) && p.args._tag === 'Var') out.add(p.args.text);
	} else if (p.t === 'period') {
		if (p.op === 'contains') {
			if (p.arg._tag === 'Var') out.add(p.arg.text);
		} else {
			if (p.lo._tag === 'Var') out.add(p.lo.text);
			if (p.hi._tag === 'Var') out.add(p.hi.text);
		}
	}
};
const collectSelectVars = (s: SelectIR | undefined, out: Set<string>): void => {
	if (s === undefined) return;
	for (const r of Object.values(s.relations)) {
		collectPredVars(r.where, out);
		collectSelectVars(r.select, out);
		for (const ts of Object.values(r.targetSelects ?? {})) collectSelectVars(ts, out);
	}
};
const collectItemVars = (item: ReadIR, out: Set<string>): void => {
	if (item.kind === 'request') {
		for (const r of item.roots) if ('read' in r) collectItemVars(r.read, out);
		return;
	}
	if ('where' in item) collectPredVars(item.where, out);
	if ('select' in item) collectSelectVars(item.select, out);
};
const resolveVarValues = (
	authority: Authority,
	vars: ReadonlySet<string>
):
	| { readonly ok: true; readonly values: { readonly [k: string]: Json } }
	| { readonly ok: false } => {
	const values: { [k: string]: Json } = {};
	for (const text of [...vars].sort()) {
		// Dated scopes bypass the snapshot cache and share only within one read instant.
		if (text === 'today') continue;
		const res = operand_value({ _tag: 'Var', text }, authority);
		if (Result.isFailure(res)) return { ok: false };
		values[text] = res.success;
	}
	return { ok: true, values };
};
const historyQueryOf = (
	catalog: Catalog,
	authority: Authority,
	model: string,
	manifest?: EngineManifest
): string => {
	if (manifest !== undefined) return viewQuery(manifest, authority, model) ?? DEFAULT_QUERY;
	if (authority.admin) return DEFAULT_QUERY;
	const queries = [
		...(catalog.exposures.has(model) ? [DEFAULT_QUERY] : []),
		...(catalog.queries.get(model)?.keys() ?? [])
	];
	return queries.find((o) => grantedArms(authority, model, o) !== undefined) ?? DEFAULT_QUERY;
};
/**
 * Canonical read-scope key for sharing view snapshots and coalescing DB reads safely across subscribers:
 * - Actor-private reads (`inbox`, `conversations`, `transcript`, `runs`, `sys_user` `personal`) never share across users.
 * - Admins share `'admin'` unless the read IR itself references `actor.*` vars.
 * - Scoped callers share iff their effective `readPredicates` across `targets` (including any `withHeld` arms)
 *   AND the resolved values of ONLY the `actor.*` vars actually referenced by those predicates or `item` match.
 */
export function scopeKey(
	catalog: Catalog,
	authority: Authority,
	item: ReadIR,
	targets: ReadonlySet<string>,
	manifest?: EngineManifest
): string {
	if (isActorPrivate(item)) return `private\u0000${authority.key}`;
	const vars = new Set<string>();
	collectItemVars(item, vars);
	if (authority.admin) {
		if (vars.size === 0) return 'admin';
		const resolved = resolveVarValues(authority, vars);
		return resolved.ok
			? `admin\u0000${canonical(resolved.values)}`
			: `private\u0000${authority.key}`;
	}
	const labelTargets = new Set<string>();
	const roots: ReadIR[] = [];
	const gatherRoots = (ir: ReadIR): void => {
		if (ir.kind === 'request') {
			for (const r of ir.roots) {
				if ('read' in r) gatherRoots(r.read);
				else for (const h of r.as_of) roots.push(h);
			}
		} else {
			roots.push(ir);
		}
	};
	gatherRoots(item);
	for (const r of roots) {
		if ('model' in r) {
			for (const target of catalog.models.get(r.model)?.label_link?.targets ?? [])
				labelTargets.add(target);
		}
	}
	for (const m of targets) {
		for (const target of catalog.models.get(m)?.label_link?.targets ?? []) labelTargets.add(target);
	}
	const readPathsOf = (m: string, name: string) => {
		const paths = authority.models[m]?.read[name];
		if (paths === undefined) return null;
		return Object.fromEntries(
			Object.entries(paths)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([path, arms]) => {
					const preds = arms.map((arm) => {
						collectPredVars(arm.where, vars);
						return arm.where;
					});
					return [path, preds];
				})
		);
	};
	const allQueriesOf = (m: string) => {
		const queries = authority.models[m]?.read;
		if (queries === undefined) return null;
		return Object.fromEntries(
			Object.entries(queries)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([name, paths]) => [
					name,
					Object.fromEntries(
						Object.entries(paths)
							.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
							.map(([path, arms]) => {
								const preds = arms.map((arm) => {
									collectPredVars(arm.where, vars);
									return arm.where;
								});
								return [path, preds];
							})
					)
				])
		);
	};
	const scopeEntries: { [k: string]: unknown } = {};
	for (const r of roots) {
		if (!('model' in r)) continue;
		if (r.kind === 'history') {
			const name = r.query ?? historyQueryOf(catalog, authority, r.model, manifest);
			const arms = historyArms(authority, r.model, name);
			scopeEntries[`hist:${r.model}:${name}`] = arms.map((arm) => {
				collectPredVars(arm.where, vars);
				return arm.where;
			});
		} else {
			const name = 'query' in r && r.query !== undefined ? r.query : DEFAULT_QUERY;
			scopeEntries[`root:${r.model}:${name}`] = readPathsOf(r.model, name);
		}
	}
	for (const m of [...targets].sort()) {
		if (labelTargets.has(m)) scopeEntries[`all:${m}`] = allQueriesOf(m);
		else scopeEntries[`def:${m}`] = readPathsOf(m, DEFAULT_QUERY);
	}
	const resolved = resolveVarValues(authority, vars);
	if (!resolved.ok) return `private\u0000${authority.key}`;
	return `scoped\u0000${canonical({ scope: scopeEntries, vars: resolved.values })}`;
}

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
			// every view by each model it reads; those whose statements name a model's columns by them too, the rest as `wide`
			const byModel = new Map<string, Map<View, Conn>>();
			const byColumn = new Map<string, Map<string, Map<View, Conn>>>();
			const wide = new Map<string, Map<View, Conn>>();
			// the views whose rows are edited through a parent, by it
			const byParent = new Map<string, Map<View, Conn>>();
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
			const add = <K>(map: Map<K, Map<View, Conn>>, key: K, view: View, conn: Conn) => {
				const views = map.get(key) ?? new Map<View, Conn>();
				views.set(view, conn);
				map.set(key, views);
			};
			const remove = <K>(map: Map<K, Map<View, Conn>> | undefined, key: K, view: View) => {
				const views = map?.get(key);
				views?.delete(view);
				if (views?.size === 0) map?.delete(key);
			};
			const index = (conn: Conn, view: View) => {
				for (const model of view.plan.models) {
					add(byModel, model, view, conn);
					const columns = view.columns.get(model);
					if (columns === undefined || columns === 'all') add(wide, model, view, conn);
					else {
						const at = byColumn.get(model) ?? new Map<string, Map<View, Conn>>();
						byColumn.set(model, at);
						for (const column of columns) add(at, column, view, conn);
					}
				}
				const parent = parentOf(view);
				if (parent !== undefined) add(byParent, parent, view, conn);
			};
			const unindex = (view: View) => {
				for (const model of view.plan.models) {
					remove(byModel, model, view);
					const columns = view.columns.get(model);
					if (columns === undefined || columns === 'all') remove(wide, model, view);
					else {
						const at = byColumn.get(model);
						for (const column of columns) remove(at, column, view);
						if (at?.size === 0) byColumn.delete(model);
					}
				}
				const parent = parentOf(view);
				if (parent !== undefined) remove(byParent, parent, view);
			};
			/**
			 * The views a capture may change: every view of its model for a create, a delete, or images lacking a column some
			 * view reads; for an update, those reading a column it changes and those whose columns are not known.
			 */
			const reaching = (
				c: Captured,
				changed: (c: Captured) => ReadonlySet<string>
			): Iterable<readonly [View, Conn]> => {
				const all = byModel.get(c.model);
				const columns = byColumn.get(c.model);
				if (all === undefined) return [];
				if (c.old === null || c.new === null || columns === undefined) return all;
				for (const column of columns.keys())
					if (!Object.hasOwn(c.old, column) || !Object.hasOwn(c.new, column)) return all;
				const out = new Map(wide.get(c.model));
				for (const column of changed(c))
					for (const [view, conn] of columns.get(column) ?? []) out.set(view, conn);
				return out;
			};
			let v = 0,
				routed = 0,
				retained = 0,
				conservative = 0,
				n = 0,
				reads = 0;
			let pending: { captured: Captured; version: number }[] = [],
				queued = false;
			const inflight: SharedMap = new Map();
			// the records a flush judged a `$sync` of, each with its statement's snapshot (`deliveries.ts`)
			const judgedAt: Judged = new Map();
			const snapshotCache = new Map<string, SnapshotEntry>();
			let snapshotCacheBytes = 0;
			let lastToday: string | undefined;
			const hubEpoch = crypto.randomUUID();
			let commitLog: CommitLogState = createCommitLog(hubEpoch, '', 0);

			const cacheDelete = (key: string) => {
				const entry = snapshotCache.get(key);
				if (entry === undefined) return;
				snapshotCache.delete(key);
				snapshotCacheBytes -= entry.bytes;
			};
			const cacheClear = () => {
				snapshotCache.clear();
				snapshotCacheBytes = 0;
			};
			const syncToday = (today: string) => {
				if (lastToday === undefined) {
					commitLog = { ...commitLog, today };
				} else if (lastToday !== today) {
					cacheClear();
					inflight.clear();
					commitLog = invalidateCommitLog(commitLog, { today });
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
				snapshotCacheBytes += entry.bytes;
			};
			const answerBytes = (entry: ReadAnswer): number =>
				bytesOf(JSON.stringify(entry.ok)) +
				[...entry.snapshots].reduce(
					(sum, [key, snapshot]) => sum + bytesOf(key) + snapshot.bytes,
					0
				);
			const queue = () => {
				if (queued) return;
				queued = true;
				Queue.offerUnsafe(lane, { _tag: 'Flush' });
			};

			const put = Effect.fn('Live.put')(function* (
				conn: Conn,
				view: View,
				answer: {
					value: Json;
					expected: number;
					delta?: { readonly ops: readonly PatchOp[]; readonly bytes: number } | undefined;
					arrivals?: readonly Json[] | undefined;
					snapshots?: patch.Snapshots;
				}
			) {
				if (conn.views.get(view.id) !== view || view.readVersion !== answer.expected) return;
				const { value, delta, arrivals } = answer;
				const snapshots =
					delta === undefined
						? (answer.snapshots ?? new Map<string, ReadSnapshot>())
						: view.snapshots;
				const text = delta === undefined ? JSON.stringify(value) : null;
				const reusable =
					text !== null &&
					view.value === undefined &&
					!arrivals?.length &&
					view.known !== undefined &&
					view.known === sha256_hex(text);
				const unchanged =
					delta === undefined &&
					!arrivals?.length &&
					view.value !== undefined &&
					same(view.value, value);
				const bytes =
					text === null
						? view.bytes + (delta?.bytes ?? 0)
						: bytesOf(text) +
							patch.keys(view.plan).reduce((sum, key) => sum + bytesOf(key), 0) +
							[...snapshots].reduce(
								(sum, [key, snapshot]) => sum + bytesOf(key) + snapshot.bytes,
								0
							);
				const putDecision = decideViewPut({
					sameView: conn.views.get(view.id) === view,
					currentVersion: view.readVersion,
					expectedVersion: answer.expected,
					nextBytes: bytes,
					currentViewBytes: view.bytes,
					totalRetainedBytes: retained,
					maxSubscriptionBytes: LIVE.subscriptionBytes,
					maxCellBytes: LIVE.cellBytes
				});
				if (putDecision.kind === 'stale') return;
				if (putDecision.kind === 'drop_error') {
					const message =
						putDecision.code === 'subscription_too_large'
							? `the answer is ${bytes} bytes; a live view holds at most ${LIVE.subscriptionBytes}`
							: `the cell retains at most ${LIVE.cellBytes} bytes of live answers`;
					yield* drop(conn, view.id);
					yield* conn.send({ t: 'error', view: view.id, code: putDecision.code, message });
					return;
				}
				retained = putDecision.nextRetainedBytes;
				const previous = view.value;
				view.bytes = bytes;
				view.valueBytes =
					text === null ? Math.max(0, view.valueBytes + (delta?.bytes ?? 0)) : bytesOf(text);
				view.value = value;
				view.snapshots = snapshots;
				view.readVersion = putDecision.nextVersion;
				const known = view.known;
				view.known = undefined;
				// the rows go first: their permissions are judged once their frame is on its way
				const { permissions } = view;
				const send = (frame: Frame) =>
					conn.send(
						frame,
						permissions === undefined
							? undefined
							: () => void Queue.offerUnsafe(permissions.wake, undefined)
					);
				const deltaFrame =
					delta === undefined
						? undefined
						: {
								t: 'delta' as const,
								view: view.id,
								v: routed,
								ops: delta.ops,
								...(arrivals?.length ? { arrivals } : {})
							};
				const answerBound = view.valueBytes + bytesOf(view.id) + 40;
				const ops =
					!unchanged && !reusable && text !== null && previous !== undefined
						? patch.imageOps(previous, value)
						: undefined;
				const imageOpsCarried = ops !== undefined && carried(ops);
				const delivery = selectWireDelivery({
					isDelta: delta !== undefined,
					hasPreviousValue: previous !== undefined,
					unchanged,
					reusableKnownHash: reusable && known !== undefined,
					hasArrivals: Boolean(arrivals?.length),
					deltaFrameBytes:
						deltaFrame === undefined ? undefined : bytesOf(JSON.stringify(deltaFrame)),
					answerBoundBytes: answerBound,
					imageOpsCarried,
					imageOpsBytes: imageOpsCarried ? bytesOf(JSON.stringify(ops)) : undefined,
					fullTextBytes: text === null ? undefined : bytesOf(text)
				});
				if (delivery === 'skip') return;
				if (delivery === 'same' && known !== undefined) {
					yield* send({ t: 'same', view: view.id, v: routed, known });
					return;
				}
				if (delivery === 'delta' && deltaFrame !== undefined) {
					yield* send(deltaFrame);
					return;
				}
				if (delivery === 'image_delta' && ops !== undefined) {
					yield* send({
						t: 'delta',
						view: view.id,
						v: routed,
						ops,
						...(arrivals?.length ? { arrivals } : {})
					});
					return;
				}
				yield* send({
					t: 'answer',
					view: view.id,
					v: routed,
					value,
					...(arrivals?.length ? { arrivals } : {})
				});
			});
			const failed = (conn: Conn, view: View, err: unknown, expected: number) =>
				Effect.suspend(() =>
					conn.views.get(view.id) !== view || view.readVersion !== expected
						? Effect.void
						: drop(conn, view.id).pipe(
								Effect.andThen(
									conn.send({
										t: 'error',
										view: view.id,
										code: err instanceof FuselageError ? err.code : 'internal',
										message: err instanceof Error ? err.message : String(err)
									})
								)
							)
				);

			const readAll = Effect.fn('Live.readAll')(function* (
				conn: Conn,
				batch: readonly ReadIR[],
				b: Bindings,
				shared?: SharedMap,
				prefix?: string,
				batchModels?: readonly (ReadonlySet<string> | undefined)[],
				cacheAtVersion?: number
			): Effect.fn.Return<readonly Answer[]> {
				if (batch.length === 0) return [];
				const own: ReadIR[] = [],
					mine: {
						readonly key: string;
						readonly cacheKey: string;
						readonly depends: Depends;
						readonly cacheable: boolean;
						readonly made: Deferred.Deferred<SharedAnswer>;
					}[] = [];
				const slots = batch.map((item, idx) => {
					if (shared === undefined) return undefined;
					const targets = readTargets(catalog, item, conn.authority);
					const models = batchModels?.[idx] ?? new Set([...targets, 'fus_approvals', 'sys_user']);
					const cacheKey = `${scopeKey(catalog, conn.authority, item, models, manifest)}\u0000${canonical(item)}`;
					const key = `${prefix ?? ''}${cacheKey}`;
					const held = shared.get(key);
					if (held !== undefined) return held.deferred;
					const made = Deferred.makeUnsafe<SharedAnswer>();
					shared.set(key, { deferred: made, targets, models });
					own.push(item);
					mine.push({
						key,
						cacheKey,
						depends: { targets, models },
						cacheable: !hasClockPred(item, conn.authority, models),
						made
					});
					return made;
				});
				if (shared === undefined) own.push(...batch);
				reads += own.length;
				const read = Effect.fn('Live.read')(function* (items: readonly ReadIR[]) {
					const snapshots = new Map<string, ReadSnapshot>();
					const values = yield* reader
						.run(items, { as: 'caller', authority: conn.authority, i18n: true }, b)
						.pipe(Effect.provideService(ReadSnapshots, snapshots), read_first);
					if (values.length !== items.length)
						return yield* Effect.fail(
							FuselageError.make(
								'internal',
								'decode',
								'The live read returned the wrong number of answers.'
							)
						);
					const answers: ReadAnswer[] = [];
					for (const [index, item] of items.entries()) {
						const ok = values[index];
						if (ok === undefined)
							return yield* Effect.fail(
								FuselageError.make('internal', 'decode', 'The live read returned no answer.')
							);
						const requested = new Set(sourceKeys(item));
						answers.push({
							ok,
							snapshots: new Map([...snapshots].filter(([key]) => requested.has(key)))
						});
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
							(item) =>
								read([item]).pipe(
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
							for (const [index, entry] of mine.entries()) {
								if (!entry.cacheable) continue;
								const result = exit.value[index];
								if (result !== undefined && 'ok' in result) {
									cacheSet(entry.cacheKey, {
										...entry.depends,
										v: cacheAtVersion,
										answer: result,
										bytes: answerBytes(result),
										today: b.today
									});
								}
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
				const retryItems: ReadIR[] = [];
				const out: Answer[] = [];
				for (const [index, entry] of resolved.entries()) {
					if ('retry' in entry) {
						const item = batch[index];
						if (item !== undefined) {
							retryAt.push(index);
							retryItems.push(item);
						}
						out.push({
							err: FuselageError.make('internal', 'decode', 'The live read returned no answer.')
						});
					} else {
						out.push(entry);
					}
				}
				if (retryItems.length > 0) {
					const retried = yield* readAll(conn, retryItems, b);
					for (const [i, target] of retryAt.entries()) {
						const entry = retried[i];
						if (entry !== undefined) out[target] = entry;
					}
				}
				return out;
			});
			const answer = Effect.fn('Live.answer')(function* (
				conn: Conn,
				views: readonly View[],
				arrivals?: (view: View) => readonly Json[] | undefined,
				shared?: SharedMap,
				b?: Bindings,
				prefix?: string,
				cacheAtVersion?: number
			) {
				if (views.length === 0) return;
				const tickets = new Map(views.map((view) => [view, ++view.readVersion]));
				const resolved = b ?? (yield* bindings);
				const values = yield* readAll(
					conn,
					views.map((view) => view.read),
					resolved,
					shared,
					prefix,
					views.map((view) => view.plan.models),
					cacheAtVersion
				);
				for (const [i, view] of views.entries()) {
					if (conn.views.get(view.id) !== view) continue;
					const expected = tickets.get(view);
					if (expected === undefined || view.readVersion !== expected) continue;
					const result = values[i];
					if (result === undefined) continue;
					if ('ok' in result)
						yield* put(conn, view, {
							value: result.ok,
							expected,
							snapshots: result.snapshots,
							...(arrivals === undefined ? {} : { arrivals: arrivals(view) })
						});
					else yield* failed(conn, view, result.err, expected);
				}
			});
			const drop = (conn: Conn, id: string) =>
				Effect.sync(() => {
					const view = conn.views.get(id);
					if (view === undefined) return;
					unindex(view);
					retained -= view.bytes;
					conn.views.delete(id);
					if (view.permissions !== undefined) Queue.shutdownUnsafe(view.permissions.wake);
				});
			/** Judges the view's rows that changed since they were judged, and sends what each pass answers. */
			const judgeRows = Effect.fn('Live.judge')(function* (conn: Conn, id: string) {
				const view = conn.views.get(id);
				const asked = view?.permissions;
				if (view === undefined || asked === undefined) return;
				const { read } = view;
				const rows = answered_rows(
					view.value,
					read.kind === 'request' && read.one === true ? read.roots[0]?.root : undefined
				);
				const present = new Set(rows.map(({ key }) => key));
				for (const key of asked.judged.keys()) if (!present.has(key)) asked.judged.delete(key);
				const changed = rows.filter(({ key, row }) => {
					const before = asked.judged.get(key);
					return before === undefined || (before !== row && !same(before, row));
				});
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
						yield* conn.send({ t: 'unjudged', view: id, ...wire_error(judged.failure).body.error });
						return;
					}
					for (const { key, row } of pass) asked.judged.set(key, row);
					yield* conn.send({ t: 'permissions', view: id, rows: judged.success });
				}
			});
			const disconnect = Effect.fn('Live.disconnect')(function* (id: string, discard = false) {
				const conn = conns.get(id);
				if (conn === undefined) return;
				for (const view of conn.views.values()) {
					unindex(view);
					retained -= view.bytes;
					if (view.permissions !== undefined) Queue.shutdownUnsafe(view.permissions.wake);
				}
				conn.views.clear();
				conns.delete(id);
				conn.end(discard);
				yield* Scope.close(conn.scope, Exit.void);
			});

			/** Tells a connection the lane's position, unless it has heard it. */
			const hear = (conn: Conn) =>
				Effect.suspend(() => {
					if (conn.told === routed) return Effect.void;
					conn.told = routed;
					return conn.send({ t: 'v', v: routed });
				});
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
				for (const conn of [...conns.values()]) {
					const day = conn.authority.membershipDay;
					if (
						changed.has(actor_ref(conn.authority.actor)) ||
						(day !== undefined && (roleChange || day !== b.today))
					)
						yield* disconnect(conn.id);
				}
				type Work = { view: View; captured: typeof batch };
				const interested = new Map<Conn, Map<View, Work>>();
				const work = (conn: Conn, view: View): Work => {
					const views = interested.get(conn) ?? new Map<View, Work>();
					interested.set(conn, views);
					const current: Work = views.get(view) ?? { view, captured: [] };
					views.set(view, current);
					return current;
				};
				const changes = new Map<Captured, ReadonlySet<string>>();
				const changedOf = (c: Captured): ReadonlySet<string> => {
					let columns = changes.get(c);
					if (columns === undefined) changes.set(c, (columns = changedColumns(c)));
					return columns;
				};
				for (const entry of batch)
					for (const [view, conn] of reaching(entry.captured, changedOf))
						work(conn, view).captured.push(entry);
				for (const { captured } of batch)
					for (const { permissions } of byParent
						.get(`${captured.model}\u0000${captured.id}`)
						?.keys() ?? [])
						if (permissions !== undefined) {
							permissions.judged.clear();
							Queue.offerUnsafe(permissions.wake, undefined);
						}
				const arrivals = (view: View): readonly Json[] | undefined => {
					const after = view.arrivalsAfter;
					return after === undefined
						? undefined
						: batch.flatMap(({ captured, version }) =>
								version > after ? patch.arrivals(view.plan, captured) : []
							);
				};
				// the `$sync` of each record a delivery concerns, or a row change may move, in a view whose filter tests it: one
				// statement for the flush (a view it cannot tell is read again)
				const concerns = [...interested.values()].flatMap((views) =>
					[...views.values()].map(({ view, captured }) => ({
						plan: view.plan,
						reads: view.reads,
						captured: captured.map(({ captured: c }) => c)
					}))
				);
				const synced = yield* read_first(
					syncAt(
						db,
						manifest,
						catalog,
						batch.map(({ captured: c }) => c),
						concerns,
						changedOf,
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
				for (const [conn, views] of interested)
					for (const { view, captured } of views.values()) {
						const earlier = new Set<string>(),
							found: {
								readonly plan: Ask['plan'];
								readonly image: Ask['image'];
								readonly sync: Ask['sync'];
							}[] = [];
						for (const { captured: c } of captured) {
							patch.unjudged(
								view.plan,
								c,
								b,
								{ reads: view.reads, changed: changedOf, earlier, sync },
								found
							);
							earlier.add(patch.recordKey(c));
						}
						for (const { plan, image, sync } of found)
							asks.push({
								plan,
								image,
								sync,
								authority: conn.authority,
								columns: view.reads.get(plan.key)?.filter.get(plan.model)
							});
					}
				const probed =
					asks.length === 0 ? undefined : yield* read_first(probe(db, catalog, b, asks));
				let hit = 0,
					patched = 0;
				const fallback = new Set<View>();
				reads = (synced === undefined ? 0 : 1) + (asks.length === 0 ? 0 : 1);
				const shared: SharedMap = new Map();
				yield* Effect.forEach(
					[...interested],
					([conn, views]) =>
						Effect.gen(function* () {
							const full: View[] = [],
								deltas: {
									view: View;
									rows: patch.Resolved[];
									ids: ReadonlyMap<ReadView, ReadonlySet<string>>;
								}[] = [];
							for (const { view, captured } of views.values()) {
								if (conn.views.get(view.id) !== view) continue;
								const rows: patch.Resolved[] = [],
									value = view.value,
									earlier = new Set<string>();
								const known: patch.Known = {
									cat: catalog,
									reads: view.reads,
									changed: changedOf,
									probed: (key, image, state) => probed?.(conn.authority, key, image, state),
									sync,
									scoped: (path, query) => layerScoped(conn.authority, path, query),
									earlier
								};
								let unsure = value === undefined;
								if (!unsure && value !== undefined)
									for (const { captured: c } of captured) {
										const result = Result.try(() =>
											patch.resolve(view.plan, value, c, b, view.snapshots, known)
										);
										if (Result.isFailure(result) || result.success === undefined) {
											unsure = true;
											break;
										}
										rows.push(...result.success);
										earlier.add(patch.recordKey(c));
									}
								// the rows each page reads again by id, in one statement (`fetchAll`): a page is read whole past as many rows as
								// it holds, or past an eighth of it (four at least) where each row is read alone
								const ids = new Map<ReadView, Set<string>>();
								for (const change of rows)
									if ('fetch' in change && change.plan.kind === 'read') {
										const held = ids.get(change.plan) ?? new Set<string>();
										ids.set(change.plan, held.add(change.id));
									}
								const strategy = decidePatchStrategy({
									hasValue: value !== undefined,
									resolveFailed: unsure,
									changeCount: rows.length,
									pageRefetchCounts: [...ids].map(([plan, held]) => ({
										count: held.size,
										limit: plan.limit,
										hasFetchAll: plan.fetchAll !== undefined
									}))
								});
								if (strategy === 'noop') continue;
								hit++;
								if (strategy === 'refetch') full.push(view);
								else deltas.push({ view, rows, ids });
							}
							const gets = new Map<string, number>(),
								fetches: ReadIR[] = [];
							const slot = (read: ReadIR) => {
								const key = canonical(read);
								let at = gets.get(key);
								if (at === undefined) gets.set(key, (at = full.length + fetches.push(read) - 1));
								return at;
							};
							// where each change's row is read again: with its page's other rows in one statement (`fetchAll`), else alone
							type Refetch = {
								readonly slot: number;
								readonly row: (answer: Json) => ViewRow | null | undefined;
							};
							const refetches = deltas.map(({ rows, ids }) => {
								const pages = new Map<
									ReadView,
									{
										readonly slot: number;
										readonly row: (answer: Json, id: string) => ViewRow | null | undefined;
									}
								>();
								for (const [plan, held] of ids) {
									const all = plan.fetchAll?.([...held]);
									if (all === undefined) continue;
									// the page's one answer, decoded once for all its rows
									let answered: Json | undefined, byId: ReadonlyMap<string, ViewRow> | undefined;
									pages.set(plan, {
										slot: slot(all.read),
										row: (answer, id) => {
											if (answer !== answered) [answered, byId] = [answer, all.rows(answer)];
											return byId === undefined ? undefined : (byId.get(id) ?? null);
										}
									});
								}
								return rows.map((change): Refetch | null | undefined => {
									if (!('fetch' in change)) return null;
									const page = change.plan.kind === 'read' ? pages.get(change.plan) : undefined;
									if (page !== undefined)
										return { slot: page.slot, row: (answer) => page.row(answer, change.id) };
									const one = change.plan.fetch?.(change.id);
									return one === undefined ? undefined : { slot: slot(one.read), row: one.row };
								});
							});
							const tickets = new Map(full.map((view) => [view, ++view.readVersion]));
							const values = yield* readAll(
								conn,
								[...full.map((view) => view.read), ...fetches],
								b,
								shared,
								undefined,
								[...full.map((view) => view.plan.models), ...fetches.map(() => undefined)],
								flushV
							);
							for (const [i, view] of full.entries()) {
								const result = values[i],
									expected = tickets.get(view);
								if (
									result === undefined ||
									expected === undefined ||
									conn.views.get(view.id) !== view ||
									view.readVersion !== expected
								)
									continue;
								if ('ok' in result)
									yield* put(conn, view, {
										value: result.ok,
										expected,
										snapshots: result.snapshots,
										arrivals: arrivals(view)
									});
								else yield* failed(conn, view, result.err, expected);
							}
							const again: View[] = [];
							for (const [d, { view, rows }] of deltas.entries()) {
								const refetch = refetches[d] ?? [];
								if (conn.views.get(view.id) !== view) continue;
								if (refetch.some((at) => at !== null)) fallback.add(view);
								if (view.value === undefined) {
									again.push(view);
									continue;
								}
								const work: patch.PatchWork = {
									value: view.value,
									ops: [],
									bytes: 0,
									whole: false
								};
								const expected = view.readVersion;
								let exact = true;
								for (const [i, change] of rows.entries()) {
									const at = refetch[i],
										answer = at === null || at === undefined ? undefined : values[at.slot];
									if ('fetch' in change && (answer === undefined || 'err' in answer)) {
										exact = false;
										break;
									}
									const result = Result.try(() => {
										const row =
											'row' in change
												? change.row
												: at !== null && at !== undefined && answer !== undefined && 'ok' in answer
													? at.row(answer.ok)
													: undefined;
										return patch.apply(work, change, row, view.snapshots);
									});
									if (Result.isFailure(result) || !result.success) {
										exact = false;
										break;
									}
								}
								if (!exact) {
									again.push(view);
									continue;
								}
								const { value, ops, bytes, whole } = work,
									incoming = arrivals(view);
								const effectiveOps =
									ops.length > 0 && same(view.value, value) ? [] : patch.coalesceOps(ops);
								// a count changed: no op carries it, so the answer goes whole
								const counted = whole && !same(view.value, value);
								if (effectiveOps.length === 0 && !incoming?.length && !counted) continue;
								patched++;
								yield* put(
									conn,
									view,
									carried(effectiveOps) && !counted
										? {
												value: effectiveOps.length === 0 ? view.value : value,
												expected,
												delta: { ops: effectiveOps, bytes: effectiveOps.length === 0 ? 0 : bytes },
												arrivals: incoming
											}
										: { value, expected, snapshots: view.snapshots, arrivals: incoming }
								);
							}
							for (const view of [...full, ...again]) fallback.add(view);
							yield* answer(conn, again, arrivals, shared, b, undefined, flushV);
						}),
					{ concurrency: 'unbounded', discard: true }
				);
				// Only the connections these models' views are on hear of the version, so an idle one sleeps; whoever wrote hears
				// of it by `reached`.
				yield* Effect.forEach(interested.keys(), hear, {
					concurrency: 'unbounded',
					discard: true
				});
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
					else if (work._tag === 'Reached')
						yield* Effect.forEach(
							[...conns.values()].filter((conn) => actor_ref(conn.authority.actor) === work.actor),
							hear,
							{ concurrency: 'unbounded', discard: true }
						);
					else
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
					commitLog = invalidateCommitLog(commitLog, { identityEpoch });
				} else {
					const logCaptures: CommitLogCapture[] = [];
					let allInvalidated = false;
					for (const row of stored) {
						const changed = changedColumns(row);
						if (
							row.model === 'sys_user' &&
							(!same(row.old?.['name'], row.new?.['name']) ||
								!same(row.old?.['email'], row.new?.['email']))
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
						commitLog = invalidateCommitLog(commitLog);
					} else {
						commitLog = appendCommitLog(commitLog, v, logCaptures);
					}
				}
				const rows = Map.groupBy(stored, (row) => row.model);
				const stale = (on: Depends) =>
					[...on.models].some((model) => rows.get(model)?.some((row) => touches(on, row)) === true);
				for (const [key, entry] of snapshotCache) if (stale(entry)) cacheDelete(key);
				for (const [key, entry] of inflight) if (stale(entry)) inflight.delete(key);
				pending.push(...stored.map((row) => ({ captured: row, version: v })));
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
								send: (frame, taken) =>
									Effect.suspend(() => {
										const bytes = bytesOf(JSON.stringify(frame));
										if (
											queuedBytes + bytes > LIVE.connectionQueueBytes ||
											!Queue.offerUnsafe(frames, { frame, bytes, taken })
										)
											// A skipped delta would invalidate every later one. Reconnect for a new snapshot.
											return disconnect(id, true);
										queuedBytes += bytes;
										return Effect.void;
									}),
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
							yield* conn.send({ t: 'hello', conn: id, v: routed, epoch: hubEpoch });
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
					const plan = yield* compiler.compile(view.read, conn.authority);
					const b = yield* bindings;
					const reads = yield* viewReads(catalog, view.read, conn.authority, b);
					if (!conn.views.has(id) && conn.views.size >= LIVE.perConnection)
						return yield* Effect.fail(
							FuselageError.make(
								'too_many_subscriptions',
								'admission',
								`a connection holds at most ${LIVE.perConnection} live views`
							)
						);
					yield* drop(conn, id);
					const asked = view.permissions;
					const state: View = {
						read: view.read,
						known: view.known,
						permissions:
							asked === undefined
								? undefined
								: {
										...asked,
										judged: new Map<string, Json>(),
										wake: yield* Queue.sliding<void>(1)
									},
						id,
						plan,
						reads,
						columns: reach(plan, reads),
						snapshots: new Map<string, ReadSnapshot>(),
						readVersion: 0,
						bytes: 0,
						valueBytes: 0,
						value: undefined,
						arrivalsAfter: undefined
					};
					conn.views.set(id, state);
					index(conn, state);
					const { permissions } = state;
					if (permissions !== undefined)
						yield* Stream.fromQueue(permissions.wake).pipe(
							Stream.runForEach(() => Effect.andThen(written, judgeRows(conn, id))),
							Effect.forkIn(conn.scope)
						);
					const at = v;
					syncToday(b.today);
					// a registration naming the image it holds is answered from the cache too: `put` says `same` when it still is
					const cacheable = !hasClockPred(view.read, conn.authority, plan.models);
					if (cacheable) {
						const sKey = scopeKey(catalog, conn.authority, view.read, plan.models, manifest);
						const cached = cacheGet(`${sKey}\u0000${canonical(view.read)}`, b.today);
						if (cached !== undefined) {
							const expected = ++state.readVersion;
							yield* put(conn, state, {
								value: cached.answer.ok,
								expected,
								snapshots: cached.answer.snapshots
							});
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
								models: plan.models,
								columns: state.columns
							});
							if (catchUp.kind === 'unchanged') {
								state.known = undefined;
								yield* conn.send({
									t: 'same',
									view: state.id,
									v: Math.max(routed, at),
									known: view.known
								});
								state.arrivalsAfter = v;
								return;
							}
						}
					}
					const prefix = cacheable ? `${at}\u0000${b.today}\u0000` : `${at}\u0000${b.now}\u0000`;
					yield* answer(conn, [state], undefined, inflight, b, prefix, cacheable ? at : undefined);
					state.arrivalsAfter = v;
				}),
				drop: (connId, id) => {
					const conn = conns.get(connId);
					return conn === undefined ? Effect.void : drop(conn, id);
				},

				publish(captured: readonly Captured[]): number {
					if (captured.length === 0) return v;
					const nextV = applyCaptured(captured);
					onDelta?.(captured);
					return nextV;
				},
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
					commitLog = invalidateCommitLog(commitLog);
					conn.authority = authority;
					const views: View[] = [];
					const b = yield* bindings;
					for (const previous of [...conn.views.values()]) {
						const plan = yield* compiler.compile(previous.read, authority);
						const reads = yield* viewReads(catalog, previous.read, authority, b);
						unindex(previous);
						const view: View = {
							...previous,
							reads,
							columns: reach(plan, reads),
							permissions:
								previous.permissions === undefined
									? undefined
									: { ...previous.permissions, judged: new Map<string, Json>() },
							value: undefined,
							known: undefined,
							snapshots: new Map<string, ReadSnapshot>(),
							plan
						};
						conn.views.set(view.id, view);
						index(conn, view);
						views.push(view);
					}
					yield* answer(conn, views, undefined, new Map());
				}),
				close: Effect.fn('Live.close')(function* (release: string) {
					cacheClear();
					inflight.clear();
					commitLog = invalidateCommitLog(commitLog, { epoch: `closed:${release}` });
					for (const conn of [...conns.values()]) {
						yield* conn.send({ t: 'close', release });
						yield* disconnect(conn.id);
					}
				})
			});
		})
	);

export const LiveHubLive: Layer.Layer<Live, never, Manifest | Reads | TenantDb> = liveHub();
