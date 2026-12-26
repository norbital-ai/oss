import { Predicate } from 'effect';
import type { Catalog, SelectIR } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';
import type { Bindings, Captured, RowData } from '../contracts.ts';
import { passes, same, type CountView, type GetView, type Metadata, type ReadView, type SyncState, type ViewPlan, type ViewRow } from '../query/view.ts';
import { visibleIn, type ReadSnapshot } from '../query/snapshot.ts';
import { touches, type Reads } from './fields.ts';

type Leaf = GetView | ReadView;
/** What a change does to each of its page's counters (`total`, a count's `count`): judged from the commit's images. */
type Counts = readonly { readonly key: string; readonly by: number }[];
type Change = { readonly plan: Leaf; readonly path: readonly string[]; readonly c: Captured; readonly id: string; readonly counts: Counts };
export type Resolved =
	| (Change & { readonly row: ViewRow | null; readonly before: ViewRow | null | undefined })
	/** The row is read again by id, with every other row of its leaf the flush reads again (`fetchAll`). */
	| (Change & { readonly fetch: true })
	| { readonly plan: ReadView; readonly path: readonly string[]; readonly c: Captured; readonly metadata: Metadata }
	| { readonly plan: CountView; readonly path: readonly string[]; readonly c: Captured; readonly counts: Counts };
/**
 * A record's `$sync` at one capture of its row or of one of its deliveries (`sys_outbox`), for a leaf whose filter tests
 * it: its state before and after the capture (alike for its row's), and for a delivery its row there (`null`: gone).
 */
export type SyncAt = {
	readonly record: string;
	readonly row: RowData | null;
	readonly before: SyncState;
	readonly after: SyncState;
};
/** What a flush knows of one view besides its plan and answer. */
export type Known = {
	readonly cat: Catalog;
	/** What each statement leaf reads (`fields.ts`), by its plan key; a leaf absent is reached by every commit on its models. */
	readonly reads: ReadonlyMap<string, Reads>;
	/** The columns a capture's images disagree on (`changedColumns`). */
	readonly changed: (c: Captured) => ReadonlySet<string>;
	/** Whether a leaf's filter and scope hold of an image its `matches` cannot judge (given `sync`), as the flush's probe judged it. */
	readonly probed: (key: string, image: RowData, sync?: SyncState) => boolean | undefined;
	/** A record's `$sync` at a capture, for a leaf whose filter tests it (`undefined`: not told, the view is read again). */
	readonly sync: (c: Captured) => SyncAt | undefined;
	/** Whether the reader's scope may hide a row of a layer (`orders.lines`) of a query: a hidden row reads as `null`. */
	readonly scoped: (path: string, query: string) => boolean;
	/** The records (`model\u0000id`) an earlier capture of this flush already changed for this view. */
	readonly earlier: ReadonlySet<string>;
};
export const recordKey = (c: Captured) => `${c.model}\u0000${c.id}`;
export type Snapshots = ReadonlyMap<string, ReadSnapshot>;
/** A view's answer as changes patch it; `whole`: a count changed, which no op carries (the answer goes whole). */
export type PatchWork = { value: Json; readonly ops: PatchOp[]; bytes: number; whole: boolean };
type Patched = { value: Json; ops: PatchOp[]; bytes: number };
const utf8 = new TextEncoder();
const size = (value: Json): number => utf8.encode(JSON.stringify(value)).byteLength;
type Page = { readonly [key: string]: Json; readonly rows: readonly ViewRow[] };
const object = (value: Json | undefined): value is { readonly [key: string]: Json } => Predicate.isObject(value) && !Array.isArray(value);
const list = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
const isPage = (value: Json | undefined): value is Page => {
	if (!object(value)) return false;
	const rows = value['rows'], next = value['next'];
	return list(rows) && rows.every(object) && (next === undefined || next === null || typeof next === 'string');
};
const at = (value: Json, path: readonly string[]): Json | undefined => {
	let current: Json | undefined = value;
	for (const key of path) {
		if (!object(current) || !Object.hasOwn(current, key)) return undefined;
		current = current[key];
	}
	return current;
};
function replace(value: Json, path: readonly string[], depth: number, answer: Json): Json | undefined {
	if (depth === path.length) return answer;
	const key = path[depth];
	if (key === undefined || !object(value)) return undefined;
	const child = value[key];
	if (child === undefined) return undefined;
	const next = replace(child, path, depth + 1, answer);
	return next === undefined ? undefined : { ...value, [key]: next };
}
const baselineContains = (plan: Leaf | CountView, c: Captured, snapshots: Snapshots): boolean => {
	const snapshot = snapshots.get(plan.key);
	return (plan.kind === 'read' || plan.kind === 'count') && c.model === plan.model &&
		snapshot !== undefined && visibleIn(c.transaction, snapshot);
};
/** Whether `c` is a delivery (`sys_outbox`) of a record of the leaf's model. */
const delivers = (plan: Leaf | CountView, c: Captured): boolean =>
	c.model === 'sys_outbox' && [c.old, c.new].some((image) => image !== null && image['model'] === plan.model);

/** Computes minimal field-level diff between `previous` and `next` row objects (`diffRow`). */
export function diffRow(
	previous: ViewRow,
	next: ViewRow
): { readonly set: { readonly [key: string]: Json }; readonly unset: readonly string[] } {
	const set: Record<string, Json> = {};
	const unset: string[] = [];
	for (const key of Object.keys(next)) {
		const val = next[key];
		if (val !== undefined && (!Object.hasOwn(previous, key) || !same(previous[key], val)))
			set[key] = val;
	}
	for (const key of Object.keys(previous)) {
		if (!Object.hasOwn(next, key) || next[key] === undefined) unset.push(key);
	}
	return { set, unset };
}

/** A page's ops from one image to the next: its keys beside `rows`, then its rows by id (`undefined`: ids not unique). */
function pageOps(before: Page, after: Page, path: readonly string[]): PatchOp[] | undefined {
	const ops: PatchOp[] = [];
	for (const [key, value] of Object.entries(after))
		if (key !== 'rows' && !same(before[key], value)) ops.push({ op: 'meta', path, key, value });
	for (const key of Object.keys(before))
		if (key !== 'rows' && !Object.hasOwn(after, key)) ops.push({ op: 'unset', path, key });
	const unique = (rows: readonly ViewRow[]) => {
		const ids = new Set<string>();
		for (const row of rows) {
			const id = row['id'];
			if (typeof id !== 'string' || ids.has(id)) return undefined;
			ids.add(id);
		}
		return ids;
	};
	const kept = unique(after.rows);
	if (kept === undefined || unique(before.rows) === undefined) return undefined;
	const rows: ViewRow[] = [];
	for (const row of before.rows) {
		const id = String(row['id']);
		if (kept.has(id)) rows.push(row);
		else ops.push({ op: 'remove', path, id });
	}
	for (const [index, row] of after.rows.entries()) {
		const id = String(row['id']), current = rows[index];
		if (current?.['id'] === id) {
			if (!same(current, row)) {
				const { set, unset } = diffRow(current, row);
				ops.push({ op: 'patch', path, id, set, ...(unset.length > 0 ? { unset } : {}) });
			}
			continue;
		}
		const at = rows.findIndex((other) => other['id'] === id);
		if (at >= 0) rows.splice(at, 1);
		rows.splice(index, 0, row);
		ops.push({ op: 'upsert', path, index, row });
	}
	return ops;
}
/**
 * The ops that turn a view's whole image into a re-read one: each page by row id, a request root by root
 * (`undefined`: no delta expresses the change, as for a changed record or aggregate).
 */
export function imageOps(before: Json, after: Json, path: readonly string[] = []): PatchOp[] | undefined {
	if (same(before, after)) return [];
	if (isPage(before) && isPage(after)) return pageOps(before, after, path);
	if (!object(before) || !object(after) || isPage(before) || isPage(after)) return undefined;
	const keys = Object.keys(after);
	if (keys.length !== Object.keys(before).length) return undefined;
	const ops: PatchOp[] = [];
	for (const key of keys) {
		const from = before[key], to = after[key];
		if (from === undefined || to === undefined) return undefined;
		const nested = imageOps(from, to, [...path, key]);
		if (nested === undefined) return undefined;
		ops.push(...nested);
	}
	return ops;
}

/**
 * Coalesces a flush batch of PatchOps so repeated field patches, metadata updates, or patch-then-remove
 * on the same `(path, id/key)` collapse to at most 1 net op while preserving index-sensitive order.
 */
export function coalesceOps(ops: readonly PatchOp[]): readonly PatchOp[] {
	if (ops.length === 0) return ops;
	const out: PatchOp[] = [];
	const pathKey = (p: readonly string[]) => p.join('\u0000');
	const rowIdOf = (op: PatchOp): string | undefined => {
		if (op.op === 'patch' || op.op === 'remove') return op.id;
		if (op.op === 'upsert' && object(op.row) && typeof op.row['id'] === 'string') return op.row['id'];
		return undefined;
	};
	for (const op of ops) {
		const pk = pathKey(op.path);
		if (op.op === 'patch') {
			if (Object.keys(op.set).length === 0 && (op.unset?.length ?? 0) === 0) continue;
			let merged = false;
			for (let j = out.length - 1; j >= 0; j--) {
				const prev = out[j];
				if (prev === undefined || pathKey(prev.path) !== pk) continue;
				if (prev.op === 'patch' && prev.id === op.id) {
					const set: Record<string, Json> = { ...prev.set };
					const unsetSet = new Set(prev.unset ?? []);
					for (const [k, v] of Object.entries(op.set)) {
						set[k] = v;
						unsetSet.delete(k);
					}
					for (const k of op.unset ?? []) {
						delete set[k];
						unsetSet.add(k);
					}
					const unset = [...unsetSet];
					if (Object.keys(set).length === 0 && unset.length === 0) {
						out.splice(j, 1);
					} else {
						out[j] = {
							op: 'patch',
							path: prev.path,
							id: prev.id,
							set,
							...(unset.length > 0 ? { unset } : {})
						};
					}
					merged = true;
					break;
				}
				if (prev.op === 'upsert' && object(prev.row) && prev.row['id'] === op.id) {
					const nextRow: Record<string, Json> = { ...prev.row, ...op.set };
					for (const k of op.unset ?? []) delete nextRow[k];
					out[j] = { ...prev, row: nextRow };
					merged = true;
					break;
				}
				if (prev.op === 'remove' && prev.id === op.id) break;
			}
			if (!merged) out.push(op);
			continue;
		}
		if (op.op === 'upsert') {
			const id = rowIdOf(op);
			if (id !== undefined) {
				for (let j = out.length - 1; j >= 0; j--) {
					const prev = out[j];
					if (
						prev !== undefined &&
						pathKey(prev.path) === pk &&
						(prev.op === 'patch' || prev.op === 'upsert' || prev.op === 'remove') &&
						rowIdOf(prev) === id
					)
						out.splice(j, 1);
				}
			}
			out.push(op);
			continue;
		}
		if (op.op === 'remove') {
			// Drop any earlier patch, upsert, or duplicate remove for this `(path, id)` since the row is being removed.
			for (let j = out.length - 1; j >= 0; j--) {
				const prev = out[j];
				if (
					prev !== undefined &&
					pathKey(prev.path) === pk &&
					(prev.op === 'patch' || prev.op === 'upsert' || prev.op === 'remove') &&
					rowIdOf(prev) === op.id
				)
					out.splice(j, 1);
			}
			out.push(op);
			continue;
		}
		if (op.op === 'meta' || op.op === 'unset') {
			for (let j = out.length - 1; j >= 0; j--) {
				const prev = out[j];
				if (prev !== undefined && pathKey(prev.path) === pk && (prev.op === 'meta' || prev.op === 'unset') && prev.key === op.key)
					out.splice(j, 1);
			}
			out.push(op);
			continue;
		}
		out.push(op);
	}
	return out;
}

/** The selection of a leaf's read. */
const selectOf = (plan: Leaf): SelectIR | undefined =>
	plan.source.kind === 'read' || plan.source.kind === 'get' ? plan.source.select : undefined;
/** Whether a selection reads `model` in a layer. */
const layered = (s: SelectIR, model: string): boolean =>
	Object.values(s.relations).some((r) => [r.target, ...(r.targets ?? [])].includes(model) || layered(r.select, model) ||
		Object.values(r.targetSelects ?? {}).some((t) => layered(t, model)));
/** Whether an image matches a leaf's filter and scope: in JavaScript where it can tell, else as the flush's probe judged it. */
const judged = (plan: Leaf | CountView, image: RowData, bindings: Bindings, known: Known, sync?: SyncState): boolean | undefined =>
	plan.matches(image, bindings, sync) ?? known.probed(plan.key, image, sync);
/** The `$sync` a leaf whose filter tests it judges an own capture by: its record's state there (`undefined`: not told). */
const stateAt = (plan: Leaf | CountView, c: Captured, known: Pick<Known, 'sync'>): SyncState | undefined =>
	plan.syncs.length === 0 ? undefined : known.sync(c)?.before;
/** Whether a delivery changed what a `$sync` test of the leaf's filter says: only then may it move the record in or out. */
const moved = (plan: Leaf | CountView, at: SyncAt): boolean => plan.syncs.some((test) => passes(test, at.before) !== passes(test, at.after));
/** The images a leaf needs the probe to judge: those its `matches` cannot, of a commit that may move a row in or out. */
export function unjudged(
	plan: ViewPlan,
	c: Captured,
	bindings: Bindings,
	known: Pick<Known, 'reads' | 'changed' | 'earlier' | 'sync'>,
	out: { readonly plan: Leaf | CountView; readonly image: RowData; readonly sync: SyncState | undefined }[]
): void {
	if (!plan.models.has(c.model)) return;
	if (plan.kind === 'request') {
		for (const root of plan.roots) unjudged(root.plan, c, bindings, known, out);
		return;
	}
	if (plan.kind !== 'read' && plan.kind !== 'get' && plan.kind !== 'count') return;
	const reads = known.reads.get(plan.key), changed = known.changed(c);
	if (reads !== undefined && !touches(c, changed, reads.all.get(c.model))) return;
	// a delivery of a record whose state with a tested sync it changed: the record's row there, before and after
	if (plan.syncs.length > 0 && delivers(plan, c)) {
		const at = known.sync(c);
		if (at === undefined || at.row === null || !moved(plan, at)) return;
		for (const sync of [at.before, at.after])
			if (plan.matches(at.row, bindings, sync) === undefined) out.push({ plan, image: at.row, sync });
		return;
	}
	if (plan.model !== c.model || (plan.kind === 'get' && plan.id !== c.id)) return;
	if (plan.source.kind === 'read' && plan.source.search !== undefined) return;
	if (reads !== undefined && !touches(c, changed, reads.filter.get(c.model)) && !known.earlier.has(recordKey(c))) return;
	const sync = stateAt(plan, c, known);
	if (plan.syncs.length > 0 && sync === undefined) return;
	for (const image of [c.old, c.new])
		if (image !== null && plan.matches(image, bindings, sync) === undefined) out.push({ plan, image, sync });
}
/**
 * The rows of a leaf's answer whose layers hold `c`'s record or held it, by id. `'all'` when that cannot be told: the
 * rows the leaf holds may depend on `c`'s model (its filter, scope or order reads it; of its own model, a relation back
 * to it does, which `invalidates` answers), or a layer reads as `null` where the reader's scope or the layer's own `where`
 * may be hiding the record.
 */
function holders(plan: Leaf, value: Json, c: Captured, reads: Reads, known: Known): readonly string[] | 'all' {
	const select = selectOf(plan);
	const rows = plan.kind === 'get' ? (object(value) ? [value] : []) : isPage(value) ? value.rows : undefined;
	// rows are found by `id`: a model keyed by its fields is not
	const byId = (model: string) => known.cat.models.get(model)?.key.join() === 'id';
	if ((c.model !== plan.model && reads.filter.has(c.model)) || select === undefined || rows === undefined || !byId(c.model))
		return 'all';
	const query = plan.source.kind === 'read' || plan.source.kind === 'get' ? plan.source.query ?? 'default' : 'default';
	const found = new Set<string>();
	const walk = (model: string, at: string, s: SelectIR, items: readonly (readonly [ViewRow, string])[]): boolean => {
		for (const [rel, r] of Object.entries(s.relations)) {
			const layer = `${at}.${rel}`;
			if ([r.target, ...(r.targets ?? [])].includes(c.model)) {
				if (r.many) {
					const many = known.cat.models.get(model)?.many.get(rel);
					if (many === undefined || many.through !== undefined || !byId(model)) return false;
					const parents = [c.old?.[many.column], c.new?.[many.column]];
					for (const [row, root] of items) if (parents.includes(row['id'])) found.add(root);
				} else
					for (const [row, root] of items) {
						const held = row[rel];
						if (held === null) {
							if (r.where !== undefined || known.scoped(layer, query)) return false;
						} else if (!object(held)) return false;
						else if (held['id'] === c.id && (r.targets === undefined || held['model'] === c.model)) found.add(root);
					}
			}
			if (r.aggregate !== undefined) continue;
			for (const target of r.targets ?? [r.target]) {
				const below: (readonly [ViewRow, string])[] = [];
				for (const [row, root] of items) {
					const held = row[rel];
					for (const child of list(held) ? held : held === null || held === undefined ? [] : [held]) {
						if (!object(child)) return false;
						if (r.targets === undefined || child['model'] === target) below.push([child, root]);
					}
				}
				if (!walk(target, layer, r.targetSelects?.[target] ?? r.select, below)) return false;
			}
		}
		return true;
	};
	return walk(plan.model, plan.model, select, rows.map((row) => [row, String(row['id'])] as const)) ? [...found] : 'all';
}

export function resolve(
	plan: ViewPlan,
	value: Json,
	c: Captured,
	bindings: Bindings,
	snapshots: Snapshots,
	known: Known,
	path: readonly string[] = []
): readonly Resolved[] | undefined {
	if (!plan.models.has(c.model)) return [];
	if (plan.kind === 'request') {
		if (!object(value)) return undefined;
		const out: Resolved[] = [];
		for (const root of plan.roots) {
			const child = plan.one === true ? value : value[root.key];
			if (child === undefined) return undefined;
			const changes = resolve(root.plan, child, c, bindings, snapshots, known, plan.one === true ? path : [...path, root.key]);
			if (changes === undefined) return undefined;
			out.push(...changes);
		}
		return out;
	}
	const reads = known.reads.get(plan.key), changed = known.changed(c);
	// a commit that changes no column the statement reads leaves its answer as it was
	if (reads !== undefined && !touches(c, changed, reads.all.get(c.model))) return [];
	if (plan.kind === 'opaque') return undefined;
	if (plan.kind === 'history')
		return plan.target.model === c.model && plan.target.id !== c.id ? [] : undefined;
	if (plan.kind !== 'get' && plan.syncs.length > 0 && delivers(plan, c))
		return delivery(plan, value, c, bindings, snapshots, known, path);
	if (baselineContains(plan, c, snapshots)) return [];
	if (plan.invalidates?.(c)) return undefined;
	if (plan.kind === 'count') {
		// another model it reads (a scope's relation) or another model's delivery: read again, unless it changed nothing read
		if (c.model !== plan.model) return c.model === 'sys_outbox' ? [] : undefined;
		if (reads !== undefined && !touches(c, changed, reads.filter.get(c.model)) && !known.earlier.has(recordKey(c))) return [];
		if (snapshots.get(plan.key) === undefined) return undefined;
		const sync = stateAt(plan, c, known);
		if (plan.syncs.length > 0 && sync === undefined) return undefined;
		const was = c.old === null ? false : judged(plan, c.old, bindings, known, sync),
			is = c.new === null ? false : judged(plan, c.new, bindings, known, sync);
		if (was === undefined || is === undefined) return undefined;
		return counted(plan, path, c, Number(is) - Number(was));
	}
	if (c.model !== plan.model) {
		if (plan.kind === 'read') {
			const metadata = plan.metadata.find((field) => field.model === c.model && field.id === c.id);
			if (metadata !== undefined) return c.new === null ? undefined : [{ plan, path, c, metadata }];
		}
		const related = plan.related?.(c, value) ?? 'all';
		// a model the statement itself reads (a layer's) is found in the rows; one read beside it (`$approval`, `$sync`) is not
		return again(plan, path, c, related === 'all' && reads !== undefined && reads.all.has(c.model) ? holders(plan, value, c, reads, known) : related);
	}
	const own = ((): readonly Resolved[] | undefined => {
		if (plan.kind === 'get' && c.id !== plan.id) return [];
		const retained = plan.kind === 'get' ? object(value) ? value : undefined :
			isPage(value) ? value.rows.find((row) => row['id'] === c.id) : undefined;
		// the columns an update changed, beside which the row keeps its layers as the page holds them; a create or a delete
		// changes the row whole
		const columns = c.old === null || c.new === null ? undefined : changed;
		// nothing that decides whether or where the row is read changed: the counts stay, a row the view lacks stays out, and
		// one it holds still matches
		if (reads !== undefined && !touches(c, changed, reads.filter.get(c.model)) && !known.earlier.has(recordKey(c))) {
			if (retained === undefined || c.old === null || c.new === null) return [];
			const row = plan.project(c.new, bindings, retained, columns);
			if (row === undefined) return plan.fetch === undefined ? undefined : [{ plan, path, c, id: c.id, fetch: true, counts: [] }];
			return [{ plan, path, c, id: c.id, row, before: plan.project(c.old, bindings, retained, columns), counts: [] }];
		}
		const counters = plan.kind === 'read' ? plan.counters : [];
		if (counters.length > 0 && snapshots.get(plan.key) === undefined) return undefined;
		const sync = stateAt(plan, c, known);
		if (plan.syncs.length > 0 && sync === undefined) return undefined;
		const counts: { key: string; by: number }[] = [];
		for (const counter of counters) {
			// the page's own count (`total`) counts what it matches, which the probe judges where JavaScript cannot
			const includes = (image: RowData | null) => image === null ? false
				: counter.includes === plan.matches ? judged(plan, image, bindings, known, sync) : counter.includes(image, bindings, sync);
			const was = includes(c.old), is = includes(c.new);
			if (was === undefined || is === undefined) return undefined;
			counts.push({ key: counter.key, by: Number(is) - Number(was) });
		}
		const project = (image: RowData | null): ViewRow | null | undefined => {
			if (image === null) return null;
			const matches = judged(plan, image, bindings, known, sync);
			return matches === false ? null : matches === undefined ? undefined : plan.project(image, bindings, retained, columns);
		};
		const before = project(c.old), row = project(c.new);
		if (before === null && row === null && counts.every(({ by }) => by === 0)) return [];
		if (row === undefined) return plan.fetch === undefined ? undefined : [{ plan, path, c, id: c.id, fetch: true, counts }];
		return [{ plan, path, c, id: c.id, row, before, counts }];
	})();
	// a row shown in a layer of its own model changes there too: the rows holding it are read again
	const select = selectOf(plan);
	if (own === undefined || select === undefined || !layered(select, plan.model)) return own;
	const held = again(plan, path, c, reads === undefined ? 'all' : holders(plan, value, c, reads, known));
	return held === undefined ? undefined : [...own, ...held];
}
/** A count's change: `by` rows more (or fewer) matched. */
const counted = (plan: CountView, path: readonly string[], c: Captured, by: number): readonly Resolved[] =>
	by === 0 ? [] : [{ plan, path, c, counts: plan.counters.map(({ key }) => ({ key, by })) }];
/**
 * A delivery of a record of a leaf whose filter tests its `$sync`: one that leaves the state its filter tests as it was
 * moves no row (a held row shows its state again, by id); one that changes it moves the record in or out as its row
 * there, judged under the state before and after, says. Its row is placed as its own change would place it: read again
 * by id when it comes in, removed when it goes. A count moves by the difference.
 */
function delivery(
	plan: ReadView | CountView,
	value: Json,
	c: Captured,
	bindings: Bindings,
	snapshots: Snapshots,
	known: Known,
	path: readonly string[]
): readonly Resolved[] | undefined {
	const snapshot = snapshots.get(plan.key);
	if (snapshot !== undefined && visibleIn(c.transaction, snapshot)) return [];
	const at = known.sync(c);
	if (at === undefined) return undefined;
	const counters = plan.counters;
	if (counters.some((counter) => counter.includes !== plan.matches) || (counters.length > 0 && snapshot === undefined))
		return undefined;
	const held = plan.kind === 'read' && isPage(value) && value.rows.some((row) => row['id'] === at.record);
	if (!moved(plan, at)) return plan.kind === 'read' && held ? again(plan, path, c, [at.record]) : [];
	const was = at.row === null ? false : judged(plan, at.row, bindings, known, at.before),
		is = at.row === null ? false : judged(plan, at.row, bindings, known, at.after);
	if (was === undefined || is === undefined) return undefined;
	const by = Number(is) - Number(was);
	if (plan.kind === 'count') return counted(plan, path, c, by);
	if (by === 0) return held ? again(plan, path, c, [at.record]) : [];
	// the record's own change, as its row stood: its order and cursor place it, never a related record's
	const own: Captured = { ...c, model: plan.model, id: at.record, op: 'update', old: at.row, new: at.row };
	const counts = counters.map(({ key }) => ({ key, by }));
	return is ? [{ plan, path, c: own, id: at.record, fetch: true, counts }]
		: [{ plan, path, c: own, id: at.record, row: null, before: undefined, counts }];
}
/** The rows of a leaf `ids` names, read again by id (`'all'`: the leaf is read whole); a record's view is read whole. */
function again(plan: Leaf, path: readonly string[], c: Captured, ids: readonly string[] | 'all'): readonly Resolved[] | undefined {
	if (plan.kind === 'get') return ids === 'all' || ids.includes(plan.id) ? undefined : [];
	if (ids === 'all' || plan.fetch === undefined) return ids !== 'all' && ids.length === 0 ? [] : undefined;
	return ids.map((id) => ({ plan, path, c, id, fetch: true, counts: [] }));
}

function metadata(value: Json, path: readonly string[], c: Captured, field: Metadata): Patched | undefined {
	if (!object(value) || c.new === null) return undefined;
	const before = c.old === null ? {} : field.project(c.old), after = field.project(c.new);
	let answer = value,
		bytes = 0;
	const ops: PatchOp[] = [];
	for (const key of field.keys) {
		const previous = answer[key], next = after[key];
		if (same(previous, next)) continue;
		if (!same(previous, before[key])) return undefined;
		if (next !== undefined) {
			bytes += previous === undefined
				? size(key) + 1 + size(next) + (Object.keys(answer).length > 0 ? 1 : 0)
				: size(next) - size(previous);
			answer = { ...answer, [key]: next };
			ops.push({ op: 'meta', path, key, value: next });
		} else if (previous !== undefined) {
			const { [key]: _removed, ...rest } = answer;
			bytes -= size(key) + 1 + size(previous) + (Object.keys(rest).length > 0 ? 1 : 0);
			answer = rest;
			ops.push({ op: 'unset', path, key });
		}
	}
	return { value: answer, ops, bytes };
}

function rows(
	plan: Leaf,
	value: Json,
	path: readonly string[],
	id: string,
	c: Captured,
	row: ViewRow | null,
	before: ViewRow | null | undefined,
	counts: Counts
): Patched | undefined {
	if (plan.kind === 'get') {
		if (same(value, row)) return { value, ops: [], bytes: 0 };
		if (before !== undefined && !same(value, before)) return undefined;
		if (row === null) {
			return { value: null, ops: [{ op: 'remove', path, id }], bytes: size(null) - size(value) };
		}
		if (object(value) && value['id'] === id) {
			const { set, unset } = diffRow(value, row);
			return {
				value: row,
				ops: [{ op: 'patch', path, id, set, ...(unset.length > 0 ? { unset } : {}) }],
				bytes: size(row) - size(value)
			};
		}
		return {
			value: row,
			ops: [{ op: 'upsert', path, index: 0, row }],
			bytes: size(row) - size(value)
		};
	}
	if (!isPage(value)) return undefined;
	const items = [...value.rows], i = items.findIndex((item) => item['id'] === id), previous = items[i];
	// another record (of any model) changes what a row's layers show, never whether or where the row is read
	const related = c.model !== plan.model || c.id !== id;
	if (previous !== undefined && row !== null && same(previous, row) && counts.every(({ by }) => by === 0) &&
		(related || plan.kept(previous, row, c)))
		return { value, ops: [], bytes: 0 };
	if (previous !== undefined && before !== undefined && !same(previous, row) && (before === null || !same(previous, before))) return undefined;
	if (related && previous === undefined && row !== null) return undefined;
	let answer = value,
		bytes = 0;
	const ops: PatchOp[] = [];
	const insert = (at: number, added: ViewRow) => {
		bytes += size(added) + (items.length > 0 ? 1 : 0);
		items.splice(at, 0, added);
	};
	const remove = (gone: ViewRow, at: number) => {
		items.splice(at, 1);
		bytes -= size(gone) + (items.length > 0 ? 1 : 0);
	};
	for (const { key, by } of counts) {
		const current = answer[key];
		if (typeof current !== 'number') return undefined;
		const count = current + by;
		if (count < 0) return undefined;
		if (count !== current) {
			bytes += size(count) - size(current);
			answer = { ...answer, [key]: count };
			ops.push({ op: 'meta', path, key, value: count });
		}
	}
	const more = value['next'] != null || (plan.bounded && items.length >= plan.limit);
	answer = { ...answer, rows: items };
	if (row === null) {
		if (previous === undefined) return { value: answer, ops, bytes };
		if (more) return undefined;
		remove(previous, i);
		return { value: answer, ops: [...ops, { op: 'remove', path, id }], bytes };
	}
	if (previous !== undefined && (related || plan.kept(previous, row, c))) {
		if (!same(previous, row)) {
			items[i] = row;
			bytes += size(row) - size(previous);
			const { set, unset } = diffRow(previous, row);
			ops.push({ op: 'patch', path, id, set, ...(unset.length > 0 ? { unset } : {}) });
		}
		return { value: answer, ops, bytes };
	}
	if (plan.bounded && more && i >= 0) return undefined;
	const last = items.at(-1)?.['id'];
	if (previous !== undefined) remove(previous, i);
	const index = plan.place(items, row);
	if (index === undefined) return undefined;
	// before a cursor page's first row: on this page only if it sorts after the cursor, else an earlier page's
	if (index === 0 && plan.after !== undefined) {
		const later = c.model === plan.model && c.new !== null ? plan.after(c.new) : undefined;
		if (later === undefined) return undefined;
		if (!later) {
			if (previous === undefined) return { value: answer, ops, bytes };
			if (more) return undefined;
			return { value: answer, ops: [...ops, { op: 'remove', path, id }], bytes };
		}
	}
	const identicalAtSameIndex = previous !== undefined && index === i && same(previous, row);
	if (plan.bounded) {
		/** The page as it stands where rows follow its last one, its `next` from there. */
		const followed = (): Patched | undefined => {
			const end = items.at(-1);
			if (plan.cursor === undefined || end === undefined) return { value: answer, ops, bytes };
			const next = plan.cursor(end);
			if (next === undefined) return undefined;
			if (next !== value['next']) {
				bytes += size(next) - size(value['next'] ?? null);
				answer = { ...answer, next };
				ops.push({ op: 'meta', path, key: 'next', value: next });
			}
			return { value: answer, ops, bytes };
		};
		if (index >= plan.limit) return followed();
		insert(index, identicalAtSameIndex ? previous : row);
		if (!identicalAtSameIndex) ops.push({ op: 'upsert', path, index, row });
		const overflow = items.length > plan.limit ? items.at(-1) : undefined;
		if (overflow !== undefined) {
			const removed = overflow['id'];
			if (typeof removed !== 'string') return undefined;
			remove(overflow, items.length - 1);
			ops.push({ op: 'remove', path, id: removed });
		}
		return overflow === undefined && !more ? { value: answer, ops, bytes } : followed();
	}
	if (more) {
		if (index === items.length) return i < 0 ? { value: answer, ops, bytes } : undefined;
		if (i < 0) return undefined;
		insert(index, identicalAtSameIndex ? previous : row);
		if (items.at(-1)?.['id'] !== last) return undefined;
		if (!identicalAtSameIndex) ops.push({ op: 'upsert', path, index, row });
		return { value: answer, ops, bytes };
	}
	if (items.length + 1 > plan.limit) return undefined;
	insert(index, identicalAtSameIndex ? previous : row);
	if (!identicalAtSameIndex) ops.push({ op: 'upsert', path, index, row });
	return { value: answer, ops, bytes };
}

export function apply(work: PatchWork, change: Resolved, row: ViewRow | null | undefined, snapshots: Snapshots): boolean {
	if (baselineContains(change.plan, change.c, snapshots)) return true;
	const value = at(work.value, change.path);
	if (value === undefined) return false;
	if (!('id' in change) && !('metadata' in change)) {
		// a count's answer (`{ count }`) changes whole: no op carries it
		let answer = value;
		for (const { key, by } of change.counts) {
			const count = object(answer) ? answer[key] : undefined;
			if (typeof count !== 'number' || count + by < 0) return false;
			answer = { ...(object(answer) ? answer : {}), [key]: count + by };
		}
		const next = replace(work.value, change.path, 0, answer);
		if (next === undefined) return false;
		work.value = next;
		work.whole = true;
		return true;
	}
	const patched = 'metadata' in change ? metadata(value, change.path, change.c, change.metadata) : row === undefined ? undefined :
		rows(change.plan, value, change.path, change.id, change.c, row, 'before' in change ? change.before : undefined, change.counts);
	if (patched === undefined) return false;
	if (patched.ops.length === 0) return true;
	const next = replace(work.value, change.path, 0, patched.value);
	if (next === undefined) return false;
	work.value = next;
	work.ops.push(...patched.ops);
	work.bytes += patched.bytes;
	return true;
}
export function arrivals(plan: ViewPlan, c: Captured): readonly Json[] {
	if (!plan.models.has(c.model) || c.op !== 'create' || c.new === null) return [];
	if (plan.kind === 'request') return plan.roots.flatMap((root) => arrivals(root.plan, c));
	if (plan.kind !== 'read' || c.model !== plan.model) return [];
	const row = plan.arrivals?.(c.new);
	return row === undefined ? [] : [row];
}
export function keys(plan: ViewPlan): readonly string[] {
	return [plan.key, ...(plan.kind === 'request' ? plan.roots.flatMap((root) => keys(root.plan)) : [])];
}
