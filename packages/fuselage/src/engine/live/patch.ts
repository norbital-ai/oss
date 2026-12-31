import { Predicate } from 'effect';
import type { Catalog, SelectIR } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';
import type { Bindings, Captured, RowData } from '../contracts.ts';
import {
	passes,
	type CountView,
	type GetView,
	type Metadata,
	type ReadView,
	type SyncState,
	type ViewPlan,
	type ViewRow
} from '../query/view.ts';
import type { ReadSnapshot } from '../query/snapshot.ts';
import { touches, type Reads } from './fields.ts';
import { visibleIn } from './flush.kernel.ts';
import {
	countAfter,
	countMoved,
	diffRow,
	jsonEqual,
	nextAfter,
	ownChange,
	turnPage,
	turnRecord
} from './patch.kernel.ts';

type Leaf = GetView | ReadView;
/** What a change does to each of its page's counters (`total`, a count's `count`): judged from the commit's images. */
type Counts = readonly { readonly key: string; readonly by: number }[];
type Change = {
	readonly plan: Leaf;
	readonly path: readonly string[];
	readonly c: Captured;
	readonly id: string;
	readonly counts: Counts;
};
export type Resolved =
	| (Change & { readonly row: ViewRow | null; readonly before: ViewRow | null | undefined })
	/** The row is read again by id, with every other row of its leaf the flush reads again (`fetchAll`). */
	| (Change & { readonly fetch: true })
	| {
			readonly plan: ReadView;
			readonly path: readonly string[];
			readonly c: Captured;
			readonly metadata: Metadata;
	  }
	| {
			readonly plan: CountView;
			readonly path: readonly string[];
			readonly c: Captured;
			readonly counts: Counts;
	  };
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
	readonly probed: (
		plan: Leaf | CountView,
		image: RowData,
		sync?: SyncState
	) => boolean | undefined;
	/** A record's `$sync` at a capture, for a leaf whose filter tests it (`undefined`: not told, the view is read again). */
	readonly sync: (c: Captured) => SyncAt | undefined;
	/** Whether the reader's scope may hide a row of a layer (`orders.lines`) of a query: a hidden row reads as `null`. */
	readonly scoped: (path: string, query: string) => boolean;
	/** By each capture whose record an earlier one of this flush already changed for this view: every column changed since. */
	readonly earlier: ReadonlyMap<Captured, ReadonlySet<string> | 'all'>;
	/** Whether an earlier capture of this flush has a page's row read again by id. */
	readonly fetched: (plan: ReadView, id: string) => boolean;
};
export const recordKey = (c: Captured) => `${c.model}\u0000${c.id}`;
export type Snapshots = ReadonlyMap<string, ReadSnapshot>;
/** A view's answer as changes patch it; `whole`: a count changed, which no op carries (the answer goes whole). */
export type PatchWork = {
	value: Json;
	readonly ops: PatchOp[];
	/** What the ops add to the length of the answer's JSON. */
	bytes: number;
	whole: boolean;
	/** The pages whose count of every row moved: whether rows still follow them is told once all changes are in. */
	readonly counted: Map<ReadView, readonly string[]>;
};
export const patching = (value: Json): PatchWork => ({
	value,
	ops: [],
	bytes: 0,
	whole: false,
	counted: new Map()
});
type Patched = { readonly value: Json; readonly ops: readonly PatchOp[]; readonly bytes: number };
const size = (value: Json): number => Buffer.byteLength(JSON.stringify(value));
type Page = { readonly [key: string]: Json; readonly rows: readonly ViewRow[] };
const object = (value: Json | undefined): value is { readonly [key: string]: Json } =>
	Predicate.isObject(value) && !Array.isArray(value);
const list = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
/** The pages already told to be some: an answer is asked about by every change to it, and never altered. */
const pages = new WeakSet<object>();
const isPage = (value: Json | undefined): value is Page => {
	if (!object(value)) return false;
	if (pages.has(value)) return true;
	const rows = value['rows'],
		next = value['next'];
	const page =
		list(rows) &&
		rows.every(object) &&
		(next === undefined || next === null || typeof next === 'string');
	if (page) pages.add(value);
	return page;
};
const at = (value: Json, path: readonly string[]): Json | undefined => {
	let current: Json | undefined = value;
	for (const key of path) {
		if (!object(current) || !Object.hasOwn(current, key)) return undefined;
		current = current[key];
	}
	return current;
};
function replace(
	value: Json,
	path: readonly string[],
	depth: number,
	answer: Json
): Json | undefined {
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
	return (
		(plan.kind === 'read' || plan.kind === 'count') &&
		c.model === plan.model &&
		snapshot !== undefined &&
		visibleIn(c.transaction, snapshot)
	);
};
/** Whether `c` is a delivery (`sys_outbox`) of a record of the leaf's model. */
const delivers = (plan: Leaf | CountView, c: Captured): boolean =>
	c.model === 'sys_outbox' &&
	[c.old, c.new].some((image) => image !== null && image['model'] === plan.model);

/** A page's ops from one image to the next: its keys beside `rows`, then its rows by id (`undefined`: ids not unique). */
function pageOps(before: Page, after: Page, path: readonly string[]): PatchOp[] | undefined {
	const ops: PatchOp[] = [];
	for (const [key, value] of Object.entries(after))
		if (key !== 'rows' && !jsonEqual(before[key], value))
			ops.push({ op: 'meta', path, key, value });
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
		const id = String(row['id']),
			current = rows[index];
		if (current?.['id'] === id) {
			if (!jsonEqual(current, row)) {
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
export function imageOps(
	before: Json,
	after: Json,
	path: readonly string[] = []
): PatchOp[] | undefined {
	if (jsonEqual(before, after)) return [];
	if (isPage(before) && isPage(after)) return pageOps(before, after, path);
	if (!object(before) || !object(after) || isPage(before) || isPage(after)) return undefined;
	const keys = Object.keys(after);
	if (keys.length !== Object.keys(before).length) return undefined;
	const ops: PatchOp[] = [];
	for (const key of keys) {
		const from = before[key],
			to = after[key];
		if (from === undefined || to === undefined) return undefined;
		const nested = imageOps(from, to, [...path, key]);
		if (nested === undefined) return undefined;
		ops.push(...nested);
	}
	return ops;
}

export { coalesceOps, diffRow } from './patch.kernel.ts';

/** The selection of a leaf's read. */
const selectOf = (plan: Leaf): SelectIR | undefined =>
	plan.source.kind === 'read' || plan.source.kind === 'get' ? plan.source.select : undefined;
/** Whether a leaf shows its own model in a layer too, told once for each. */
const nested = new WeakMap<Leaf, boolean>();
const showsItself = (plan: Leaf, select: SelectIR): boolean => {
	let shows = nested.get(plan);
	if (shows === undefined) nested.set(plan, (shows = layered(select, plan.model)));
	return shows;
};
/** Whether a selection reads `model` in a layer. */
const layered = (s: SelectIR, model: string): boolean =>
	Object.values(s.relations).some(
		(r) =>
			[r.target, ...(r.targets ?? [])].includes(model) ||
			layered(r.select, model) ||
			Object.values(r.targetSelects ?? {}).some((t) => layered(t, model))
	);
/** Whether an image matches a leaf's filter and scope: in JavaScript where it can tell, else as the flush's probe judged it. */
const judged = (
	plan: Leaf | CountView,
	image: RowData,
	bindings: Bindings,
	known: Known,
	sync?: SyncState
): boolean | undefined => plan.matches(image, bindings, sync) ?? known.probed(plan, image, sync);
/** The `$sync` a leaf whose filter tests it judges an own capture by: its record's state there (`undefined`: not told). */
const stateAt = (
	plan: Leaf | CountView,
	c: Captured,
	known: Pick<Known, 'sync'>
): SyncState | undefined => (plan.syncs.length === 0 ? undefined : known.sync(c)?.before);
/** Whether a delivery changed what a `$sync` test of the leaf's filter says: only then may it move the record in or out. */
const moved = (plan: Leaf | CountView, at: SyncAt): boolean =>
	plan.syncs.some((test) => passes(test, at.before) !== passes(test, at.after));
/** The images a leaf needs the probe to judge: those its `matches` cannot, of a commit that may move a row in or out. */
export function unjudged(
	plan: ViewPlan,
	c: Captured,
	bindings: Bindings,
	known: Pick<Known, 'reads' | 'changed' | 'earlier' | 'sync'>,
	out: {
		readonly plan: Leaf | CountView;
		readonly image: RowData;
		readonly sync: SyncState | undefined;
	}[]
): void {
	if (!plan.models.has(c.model)) return;
	if (plan.kind === 'request') {
		for (const root of plan.roots) unjudged(root.plan, c, bindings, known, out);
		return;
	}
	if (plan.kind !== 'read' && plan.kind !== 'get' && plan.kind !== 'count') return;
	const reads = known.reads.get(plan.key),
		changed = known.changed(c);
	if (reads !== undefined && !touches(c, changed, reads.all.get(c.model))) return;
	// a delivery of a record whose state with a tested sync it changed: the record's row there, before and after
	if (plan.syncs.length > 0 && delivers(plan, c)) {
		const at = known.sync(c);
		if (at === undefined || at.row === null || !moved(plan, at)) return;
		for (const sync of [at.before, at.after])
			if (plan.matches(at.row, bindings, sync) === undefined)
				out.push({ plan, image: at.row, sync });
		return;
	}
	if (plan.model !== c.model || (plan.kind === 'get' && plan.id !== c.id)) return;
	if (plan.source.kind === 'read' && plan.source.search !== undefined) return;
	if (
		reads !== undefined &&
		!touches(c, changed, reads.filter.get(c.model)) &&
		!known.earlier.has(c)
	)
		return;
	const sync = stateAt(plan, c, known);
	if (plan.syncs.length > 0 && sync === undefined) return;
	for (const image of [c.old, c.new])
		if (image !== null && plan.matches(image, bindings, sync) === undefined)
			out.push({ plan, image, sync });
}
/**
 * The rows of a leaf's answer whose layers hold `c`'s record or held it, by id. `'all'` when that cannot be told: the
 * rows the leaf holds may depend on `c`'s model (its filter, scope or order reads it; of its own model, a relation back
 * to it does, which `invalidates` answers), or a layer reads as `null` where the reader's scope or the layer's own `where`
 * may be hiding the record.
 */
function holders(
	plan: Leaf,
	value: Json,
	c: Captured,
	reads: Reads,
	known: Known
): readonly string[] | 'all' {
	const select = selectOf(plan);
	const rows =
		plan.kind === 'get' ? (object(value) ? [value] : []) : isPage(value) ? value.rows : undefined;
	// rows are found by `id`: a model keyed by its fields is not
	const byId = (model: string) => known.cat.models.get(model)?.key.join() === 'id';
	if (
		(c.model !== plan.model && reads.filter.has(c.model)) ||
		select === undefined ||
		rows === undefined ||
		!byId(c.model)
	)
		return 'all';
	const query =
		plan.source.kind === 'read' || plan.source.kind === 'get'
			? (plan.source.query ?? 'default')
			: 'default';
	const found = new Set<string>();
	const walk = (
		model: string,
		at: string,
		s: SelectIR,
		items: readonly (readonly [ViewRow, string])[]
	): boolean => {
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
						else if (held['id'] === c.id && (r.targets === undefined || held['model'] === c.model))
							found.add(root);
					}
			}
			if (r.aggregate !== undefined) continue;
			for (const target of r.targets ?? [r.target]) {
				const below: (readonly [ViewRow, string])[] = [];
				for (const [row, root] of items) {
					const held = row[rel];
					for (const child of list(held)
						? held
						: held === null || held === undefined
							? []
							: [held]) {
						if (!object(child)) return false;
						if (r.targets === undefined || child['model'] === target) below.push([child, root]);
					}
				}
				if (!walk(target, layer, r.targetSelects?.[target] ?? r.select, below)) return false;
			}
		}
		return true;
	};
	return walk(
		plan.model,
		plan.model,
		select,
		rows.map((row) => [row, String(row['id'])] as const)
	)
		? [...found]
		: 'all';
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
			if (!root.plan.models.has(c.model)) continue;
			const changes = resolve(
				root.plan,
				child,
				c,
				bindings,
				snapshots,
				known,
				plan.one === true ? path : [...path, root.key]
			);
			if (changes === undefined) return undefined;
			out.push(...changes);
		}
		return out;
	}
	const reads = known.reads.get(plan.key),
		changed = known.changed(c);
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
		if (
			reads !== undefined &&
			!touches(c, changed, reads.filter.get(c.model)) &&
			!known.earlier.has(c)
		)
			return [];
		if (snapshots.get(plan.key) === undefined) return undefined;
		const sync = stateAt(plan, c, known);
		if (plan.syncs.length > 0 && sync === undefined) return undefined;
		const was = c.old === null ? false : judged(plan, c.old, bindings, known, sync),
			is = c.new === null ? false : judged(plan, c.new, bindings, known, sync);
		return counted(plan, path, c, countMoved(was, is));
	}
	if (c.model !== plan.model) {
		if (plan.kind === 'read') {
			const metadata = plan.metadata.find((field) => field.model === c.model && field.id === c.id);
			if (metadata !== undefined) return c.new === null ? undefined : [{ plan, path, c, metadata }];
		}
		const related = plan.related?.(c, value) ?? 'all';
		// a model the statement itself reads (a layer's) is found in the rows; one read beside it (`$approval`, `$sync`) is not
		return again(
			plan,
			path,
			c,
			related === 'all' && reads !== undefined && reads.all.has(c.model)
				? holders(plan, value, c, reads, known)
				: related
		);
	}
	const own = ownRow(plan, value, c, bindings, snapshots, known, path);
	// a row shown in a layer of its own model changes there too: the rows holding it are read again
	const select = selectOf(plan);
	if (own === undefined || select === undefined || !showsItself(plan, select)) return own;
	const held = again(
		plan,
		path,
		c,
		reads === undefined ? 'all' : holders(plan, value, c, reads, known)
	);
	return held === undefined ? undefined : [...own, ...held];
}
/** A commit to a row of a leaf's own model: the row as its images tell it, or read again by id where they do not. */
function ownRow(
	plan: Leaf,
	value: Json,
	c: Captured,
	bindings: Bindings,
	snapshots: Snapshots,
	known: Known,
	path: readonly string[]
): readonly Resolved[] | undefined {
	if (plan.kind === 'get' && c.id !== plan.id) return [];
	const reads = known.reads.get(plan.key),
		changed = known.changed(c),
		since = known.earlier.get(c);
	// a commit that changed nothing deciding whether or where the row is read leaves the counts, and a row the view lacks
	// out of it
	const moves =
		reads === undefined || since !== undefined || touches(c, changed, reads.filter.get(c.model));
	const counters = moves && plan.kind === 'read' ? plan.counters : [];
	if (counters.length > 0 && snapshots.get(plan.key) === undefined) return undefined;
	const sync = moves ? stateAt(plan, c, known) : undefined;
	if (moves && plan.syncs.length > 0 && sync === undefined) return undefined;
	// a row just created is none the view holds
	const retained =
		c.old === null
			? undefined
			: plan.kind === 'get'
				? object(value)
					? value
					: undefined
				: isPage(value)
					? value.rows.find((row) => row['id'] === c.id)
					: undefined;
	// the columns changed since the page was read, beside which the row keeps its layers as the page holds them; a create
	// or a delete changes the row whole
	const columns =
		c.old === null || c.new === null || since === 'all' ? undefined : (since ?? changed);
	const holds = (image: RowData | null) =>
		image === null ? false : judged(plan, image, bindings, known, sync);
	const was = moves && holds(c.old),
		is = moves && holds(c.new);
	const change = ownChange<Counts>({
		moves,
		held: retained !== undefined,
		updated: c.old !== null && c.new !== null,
		fetched: plan.kind === 'read' && known.fetched(plan, c.id),
		counts: () => {
			const counts: { key: string; by: number }[] = [];
			for (const { key, includes } of counters) {
				// the page's own count (`total`) counts what it matches, which the probe judges where JavaScript cannot
				const own = includes === plan.matches;
				const by = countMoved(
					own ? was : c.old !== null && includes(c.old, bindings, sync),
					own ? is : c.new !== null && includes(c.new, bindings, sync)
				);
				if (by === undefined) return undefined;
				counts.push({ key, by });
			}
			return counts;
		},
		shown: (which) => {
			const image = c[which],
				matches = which === 'old' ? was : is;
			if (image === null || (moves && matches === false)) return null;
			return moves && matches === undefined
				? undefined
				: plan.project(image, bindings, retained, columns);
		}
	});
	switch (change.kind) {
		case 'none':
			return [];
		case 'reread':
			return undefined;
		case 'fetch':
			return plan.fetch === undefined
				? undefined
				: [{ plan, path, c, id: c.id, fetch: true, counts: change.counts ?? [] }];
		case 'image':
			return [
				{
					plan,
					path,
					c,
					id: c.id,
					row: change.row,
					before: change.before,
					counts: change.counts ?? []
				}
			];
	}
}
/** A count's change: `by` rows more (or fewer) matched; `undefined`: not told. */
const counted = (
	plan: CountView,
	path: readonly string[],
	c: Captured,
	by: number | undefined
): readonly Resolved[] | undefined =>
	by === undefined
		? undefined
		: by === 0
			? []
			: [{ plan, path, c, counts: plan.counters.map(({ key }) => ({ key, by })) }];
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
	if (
		counters.some((counter) => counter.includes !== plan.matches) ||
		(counters.length > 0 && snapshot === undefined)
	)
		return undefined;
	const held =
		plan.kind === 'read' && isPage(value) && value.rows.some((row) => row['id'] === at.record);
	if (!moved(plan, at))
		return plan.kind === 'read' && held ? again(plan, path, c, [at.record]) : [];
	const was = at.row === null ? false : judged(plan, at.row, bindings, known, at.before),
		is = at.row === null ? false : judged(plan, at.row, bindings, known, at.after);
	const by = countMoved(was, is);
	if (by === undefined) return undefined;
	if (plan.kind === 'count') return counted(plan, path, c, by);
	if (by === 0) return held ? again(plan, path, c, [at.record]) : [];
	// the record's own change, as its row stood: its order and cursor place it, never a related record's
	const own: Captured = {
		...c,
		model: plan.model,
		id: at.record,
		op: 'update',
		old: at.row,
		new: at.row
	};
	const counts = counters.map(({ key }) => ({ key, by }));
	return is
		? [{ plan, path, c: own, id: at.record, fetch: true, counts }]
		: [{ plan, path, c: own, id: at.record, row: null, before: undefined, counts }];
}
/** The rows of a leaf `ids` names, read again by id (`'all'`: the leaf is read whole); a record's view is read whole. */
function again(
	plan: Leaf,
	path: readonly string[],
	c: Captured,
	ids: readonly string[] | 'all'
): readonly Resolved[] | undefined {
	if (plan.kind === 'get') return ids === 'all' || ids.includes(plan.id) ? undefined : [];
	if (ids === 'all' || plan.fetch === undefined)
		return ids !== 'all' && ids.length === 0 ? [] : undefined;
	return ids.map((id) => ({ plan, path, c, id, fetch: true, counts: [] }));
}

function metadata(
	value: Json,
	path: readonly string[],
	c: Captured,
	field: Metadata
): Patched | undefined {
	if (!object(value) || c.new === null) return undefined;
	const before = c.old === null ? {} : field.project(c.old),
		after = field.project(c.new);
	let answer = value,
		bytes = 0;
	const ops: PatchOp[] = [];
	for (const key of field.keys) {
		const previous = answer[key],
			next = after[key];
		if (jsonEqual(previous, next)) continue;
		if (!jsonEqual(previous, before[key])) return undefined;
		if (next !== undefined) {
			bytes +=
				previous === undefined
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

/** What changed fields add to the length of a row's JSON. */
const grown = (row: ViewRow, op: Extract<PatchOp, { readonly op: 'patch' }>): number => {
	let bytes = 0;
	for (const [key, value] of Object.entries(op.set)) {
		const previous = row[key];
		bytes += size(value) + (previous === undefined ? size(key) + 2 : -size(previous));
	}
	for (const key of op.unset ?? []) {
		const previous = row[key];
		if (previous !== undefined) bytes -= size(key) + 2 + size(previous);
	}
	return bytes;
};
/** A list's commas. */
const commas = (rows: readonly ViewRow[]) => Math.max(0, rows.length - 1);

/** A record's view after a change to it (`row`; `null`: gone). */
function record(
	value: Json,
	change: Extract<Resolved, Change>,
	row: ViewRow | null
): Patched | undefined {
	const before = 'before' in change ? change.before : undefined;
	const ops = turnRecord(value, { id: change.id, row, before }, change.path);
	if (ops === undefined) return undefined;
	const [op] = ops;
	const bytes =
		op === undefined
			? 0
			: op.op === 'patch' && object(value)
				? grown(value, op)
				: size(row) - size(value);
	return { value: op === undefined ? value : row, ops, bytes };
}

/** A page after a change to one of its rows (`row` as it is now; `null`: out of the read), its counts moved with it. */
function paged(
	plan: ReadView,
	value: Json,
	change: Extract<Resolved, Change>,
	row: ViewRow | null
): Patched | undefined {
	if (!isPage(value)) return undefined;
	const { c, id, path } = change;
	let answer: Page = value,
		bytes = 0;
	const ops: PatchOp[] = [];
	for (const { key, by } of change.counts) {
		const current = answer[key],
			count = countAfter(current, by);
		if (count === undefined || current === undefined) return undefined;
		if (count === current) continue;
		bytes += size(count) - size(current);
		answer = { ...answer, [key]: count };
		ops.push({ op: 'meta', path, key, value: count });
	}
	const next = value['next'];
	const { after } = plan;
	const turn = turnPage(
		{ rows: value.rows, next, limit: plan.limit, bounded: plan.bounded, cursor: plan.cursor },
		{
			id,
			row,
			before: 'before' in change ? change.before : undefined,
			// another record (of any model) changes what a row's layers show, never whether or where the row is read
			related: c.model !== plan.model || c.id !== id,
			kept: (held) => row !== null && plan.kept(held, row, c),
			sorts: (other) => {
				const place = row === null ? undefined : plan.place([other], row);
				return place === undefined ? undefined : place === 0;
			},
			follows:
				after === undefined
					? undefined
					: () => (c.model === plan.model && c.new !== null ? after(c.new) : undefined)
		},
		path
	);
	if (turn === undefined) return undefined;
	const [op] = turn.ops,
		[held] = turn.went;
	if (op?.op === 'patch' && held !== undefined) bytes += grown(held, op);
	else {
		bytes += commas(turn.rows) - commas(value.rows);
		if (turn.came !== undefined) bytes += size(turn.came);
		for (const gone of turn.went) bytes -= size(gone);
	}
	if (turn.rows !== value.rows) answer = { ...answer, rows: turn.rows };
	if (turn.next !== undefined && turn.next !== next) {
		bytes += size(turn.next) - (next === undefined ? -size('next') - 2 : size(next));
		answer = { ...answer, next: turn.next };
	}
	ops.push(...turn.ops);
	pages.add(answer);
	return { value: answer, ops, bytes };
}

/** Puts a leaf's answer where the view holds it. */
const put = (work: PatchWork, path: readonly string[], answer: Json): boolean => {
	const next = replace(work.value, path, 0, answer);
	if (next === undefined) return false;
	work.value = next;
	return true;
};
/** Takes a resolved change into the work (`row`: read again, where it was); `false`: the view is read again whole. */
export function apply(
	work: PatchWork,
	change: Resolved,
	row: ViewRow | null | undefined,
	snapshots: Snapshots
): boolean {
	if (baselineContains(change.plan, change.c, snapshots)) return true;
	const value = at(work.value, change.path);
	if (value === undefined) return false;
	if (!('id' in change) && !('metadata' in change)) {
		// a count's answer (`{ count }`) changes whole: no op carries it
		let answer = value;
		for (const { key, by } of change.counts) {
			const count = object(answer) ? countAfter(answer[key], by) : undefined;
			if (count === undefined || !object(answer)) return false;
			answer = { ...answer, [key]: count };
		}
		work.whole = true;
		return put(work, change.path, answer);
	}
	const patched =
		'metadata' in change
			? metadata(value, change.path, change.c, change.metadata)
			: row === undefined
				? undefined
				: change.plan.kind === 'get'
					? record(value, change, row)
					: paged(change.plan, value, change, row);
	if (patched === undefined) return false;
	if (patched.ops.length === 0) return true;
	if (
		'id' in change &&
		change.plan.kind === 'read' &&
		change.plan.after === undefined &&
		change.counts.some(({ key, by }) => key === 'total' && by !== 0)
	)
		work.counted.set(change.plan, change.path);
	work.ops.push(...patched.ops);
	work.bytes += patched.bytes;
	return put(work, change.path, patched.value);
}
/** Once every change of a flush is in: a page now holding every row its read counts names none after it. */
export function settle(work: PatchWork): void {
	for (const path of work.counted.values()) {
		const value = at(work.value, path);
		if (!isPage(value)) continue;
		const next = value['next'],
			after = nextAfter(next, value['total'], value.rows.length);
		if (after === next || after === undefined || next === undefined) continue;
		if (!put(work, path, { ...value, next: after })) continue;
		work.ops.push({ op: 'meta', path, key: 'next', value: after });
		work.bytes += size(after) - size(next);
	}
}
/** Whether a view's answer holds a row, by the path to its page (or record) and its id. */
export const holds =
	(value: Json) =>
	(path: readonly string[], id: string): boolean => {
		const leaf = at(value, path);
		return isPage(leaf)
			? leaf.rows.some((row) => row['id'] === id)
			: object(leaf) && leaf['id'] === id;
	};
/** A plan's statement leaves: a request's roots, or itself. */
export function leaves(plan: ViewPlan): readonly Exclude<ViewPlan, { readonly kind: 'request' }>[] {
	return plan.kind === 'request' ? plan.roots.flatMap((root) => leaves(root.plan)) : [plan];
}
export function arrivals(plan: ViewPlan, c: Captured): readonly Json[] {
	if (!plan.models.has(c.model) || c.op !== 'create' || c.new === null) return [];
	if (plan.kind === 'request') return plan.roots.flatMap((root) => arrivals(root.plan, c));
	if (plan.kind !== 'read' || c.model !== plan.model) return [];
	const row = plan.arrivals?.(c.new);
	return row === undefined ? [] : [row];
}
export function keys(plan: ViewPlan): readonly string[] {
	return [
		plan.key,
		...(plan.kind === 'request' ? plan.roots.flatMap((root) => keys(root.plan)) : [])
	];
}
