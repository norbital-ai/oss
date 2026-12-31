// Pure zero-dependency LiveHub kernel: column diffs, what a commit does to a row, a page and its counters, when a patch
// is impossible and a view is read again, readVersion CAS, budgets, op coalescing, and the image a page makes of a
// delta's ops (`fields.ts`, `patch.ts`, `hub.ts`, `page/fuselage.ts`, and `patch.verify.tla.ts`).
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';

const isJsonObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const isJsonList = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);

/** Whether two JSON values are equal, whatever the order of their keys. */
export const jsonEqual = (a: Json | undefined, b: Json | undefined): boolean => {
	if (a === b) return true;
	if (a === undefined || b === undefined || a === null || b === null) return false;
	if (typeof a !== typeof b) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!jsonEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (isJsonObject(a) && isJsonObject(b)) {
		const ka = Object.keys(a);
		const kb = Object.keys(b);
		if (ka.length !== kb.length) return false;
		for (const key of ka) {
			if (!Object.hasOwn(b, key) || !jsonEqual(a[key], b[key])) return false;
		}
		return true;
	}
	return false;
};

/** Physical columns where an update capture's old and new images disagree (including missing keys on either side). */
export function diffImageColumns(
	oldImage: Readonly<Record<string, Json>> | null,
	newImage: Readonly<Record<string, Json>> | null
): ReadonlySet<string> {
	const out = new Set<string>();
	if (oldImage === null || newImage === null) return out;
	for (const column of Object.keys(newImage)) {
		if (!jsonEqual(oldImage[column], newImage[column])) out.add(column);
	}
	for (const column of Object.keys(oldImage)) {
		if (!Object.hasOwn(newImage, column)) out.add(column);
	}
	return out;
}

/**
 * Whether a capture may affect a statement reading `columns`:
 * creates/deletes and wildcard/`undefined` column sets always match; updates match if any watched column
 * changed OR is absent from either image (fail-closed against partial images).
 */
export function captureTouchesColumns(
	oldImage: Readonly<Record<string, Json>> | null,
	newImage: Readonly<Record<string, Json>> | null,
	changed: ReadonlySet<string>,
	columns: ReadonlySet<string> | 'all' | undefined
): boolean {
	if (columns === undefined || columns === 'all' || oldImage === null || newImage === null) {
		return true;
	}
	for (const column of columns) {
		if (
			changed.has(column) ||
			!Object.hasOwn(newImage, column) ||
			!Object.hasOwn(oldImage, column)
		) {
			return true;
		}
	}
	return false;
}

export type PageRefetchLoad = Readonly<{
	readonly count: number;
	readonly limit: number;
	readonly hasFetchAll: boolean;
}>;

/**
 * Whether a page is read whole rather than its changed rows by id: past as many as it holds where one statement reads
 * them all (`hasFetchAll`), past an eighth of it (four at least) where each is read alone.
 */
export const rereadsWhole = ({ count, limit, hasFetchAll }: PageRefetchLoad): boolean =>
	count > (hasFetchAll ? limit : Math.max(4, limit / 8));

/**
 * Decides whether a live view flush is a no-op, applies an incremental patch, or falls back to a full re-read:
 * missing baseline, failed resolution, or more rows to read again by id than a page is worth (`rereadsWhole`).
 */
export function decidePatchStrategy(input: {
	readonly hasValue: boolean;
	readonly resolveFailed: boolean;
	readonly changeCount: number;
	readonly pageRefetchCounts: readonly PageRefetchLoad[];
}): 'noop' | 'patch' | 'refetch' {
	if (!input.hasValue || input.resolveFailed) return 'refetch';
	if (input.changeCount === 0) return 'noop';
	return input.pageRefetchCounts.some(rereadsWhole) ? 'refetch' : 'patch';
}

/** A record as a view shows it: a page's row, or a `get` view's whole answer. */
export type Row = { readonly [field: string]: Json };

/** Computes minimal field-level diff between `previous` and `next` row objects (`diffRow`). */
export function diffRow(
	previous: Row,
	next: Row
): { readonly set: { readonly [key: string]: Json }; readonly unset: readonly string[] } {
	const set: Record<string, Json> = {};
	const unset: string[] = [];
	for (const key of Object.keys(next)) {
		const val = next[key];
		if (val !== undefined && (!Object.hasOwn(previous, key) || !jsonEqual(previous[key], val)))
			set[key] = val;
	}
	for (const key of Object.keys(previous)) {
		if (!Object.hasOwn(next, key) || next[key] === undefined) unset.push(key);
	}
	return { set, unset };
}

/** How a commit moves a count of the rows a read holds, from whether it held the row before and after (`undefined`: not told). */
export const countMoved = (
	was: boolean | undefined,
	is: boolean | undefined
): number | undefined =>
	was === undefined || is === undefined ? undefined : Number(is) - Number(was);

/** A count `by` rows on; `undefined` where the answer holds no such count, or one the commit cannot have left. */
export const countAfter = (count: Json | undefined, by: number): number | undefined =>
	typeof count === 'number' && count + by >= 0 ? count + by : undefined;

/**
 * The columns changed of a record since a flush began, by each of its commits that follows another to the same record
 * (`'all'`: the record came or went): what the page holds of it is as old as the first.
 */
export function changedSince<C>(
	commits: Iterable<C>,
	record: (commit: C) => string,
	changed: (commit: C) => ReadonlySet<string> | 'all'
): ReadonlyMap<C, ReadonlySet<string> | 'all'> {
	const since = new Map<string, ReadonlySet<string> | 'all'>();
	const out = new Map<C, ReadonlySet<string> | 'all'>();
	for (const commit of commits) {
		const key = record(commit),
			before = since.get(key),
			own = changed(commit);
		if (before === undefined) {
			since.set(key, own);
			continue;
		}
		const both = before === 'all' || own === 'all' ? 'all' : new Set([...before, ...own]);
		since.set(key, both);
		out.set(commit, both);
	}
	return out;
}

/** What a commit to a row of a read's own model asks of the view (`ownChange`). */
export type RowChange<Counts> =
	/** Nothing: the view shows neither the row nor a count of it. */
	| { readonly kind: 'none' }
	/** The images tell the row as the commit left it (`null`: out of the read) and found it (`undefined`: not told). */
	| {
			readonly kind: 'image';
			readonly row: Row | null;
			readonly before: Row | null | undefined;
			readonly counts: Counts | undefined;
	  }
	/** The read holds the row, or may, and no image tells how it shows it: the row is read again by id. */
	| { readonly kind: 'fetch'; readonly counts: Counts | undefined }
	/** A count cannot be told: the view is read again. */
	| { readonly kind: 'reread' };

/**
 * What a commit to a row of a read's own model asks of the view. One that changed nothing deciding which rows the read
 * holds, or where (`moves`), changes only how a row the page holds is shown; any other brings the row in, takes it out,
 * moves it along or moves a count.
 */
export function ownChange<Counts extends readonly { readonly by: number }[]>(commit: {
	readonly moves: boolean;
	/** Whether the page holds the row. */
	readonly held: boolean;
	/** Whether the commit updated the row: a create or a delete has one image. */
	readonly updated: boolean;
	/** Whether the flush reads the row again already, for an earlier commit: the page's layers of it no longer stand. */
	readonly fetched: boolean;
	/** How each of the view's counts moves; `undefined`: one cannot be told. */
	readonly counts: () => Counts | undefined;
	/** The row as the view shows it by an image: `null` out of the read, `undefined` not told. */
	readonly shown: (image: 'old' | 'new') => Row | null | undefined;
}): RowChange<Counts> {
	/** The row as the commit left it, where its image and the page's layers still tell it. */
	const left = () => {
		const row = commit.shown('new');
		return row !== null && commit.fetched ? undefined : row;
	};
	if (!commit.moves) {
		if (!commit.held || !commit.updated) return { kind: 'none' };
		const row = left();
		return row === undefined
			? { kind: 'fetch', counts: undefined }
			: { kind: 'image', row, before: commit.shown('old'), counts: undefined };
	}
	const counts = commit.counts();
	if (counts === undefined) return { kind: 'reread' };
	const row = left();
	if (row === undefined) return { kind: 'fetch', counts };
	const before = commit.shown('old');
	return row === null && before === null && counts.every(({ by }) => by === 0)
		? { kind: 'none' }
		: { kind: 'image', row, before, counts };
}

/**
 * Where a row goes among a page's others, which stand in the read's order: the first it sorts before. `from`: where the
 * page holds the row itself (-1: nowhere), which is no other; `sorts`: whether it sorts before the row at an index
 * (`undefined`: not told). The order halves the search; where it meets a row it is not told of, every row before the
 * place must tell.
 */
export function rowPlace(
	count: number,
	from: number,
	sorts: (at: number) => boolean | undefined
): number | undefined {
	const others = from < 0 ? count : count - 1;
	const before = (other: number) => sorts(from >= 0 && other >= from ? other + 1 : other);
	let low = 0,
		high = others;
	while (low < high) {
		const middle = (low + high) >>> 1,
			first = before(middle);
		if (first === undefined) {
			for (let other = 0; other < others; other++) {
				const here = before(other);
				if (here === undefined) return undefined;
				if (here) return other;
			}
			return others;
		}
		if (first) high = middle;
		else low = middle + 1;
	}
	return low;
}

/** A page and what bounds it. */
export type Page = {
	readonly rows: readonly Row[];
	/** What opens the rows after its last; none follow where it is absent or `null`. */
	readonly next: Json | undefined;
	readonly limit: number;
	/** A page of the newest rows: a full one may have rows beyond it unsaid, and drops its last for one that comes in. */
	readonly bounded: boolean;
	/** The `next` of a bounded page whose last row this is, where rows follow it. */
	readonly cursor?: ((last: Row) => string | undefined) | undefined;
};
/** A changed row as a page takes it in (`turnPage`). */
export type PageChange = {
	readonly id: string;
	/** The row after the commit; `null`: the read holds it no more. */
	readonly row: Row | null;
	/** The row as the commit found it; `null`: the read did not hold it; `undefined`: not told. */
	readonly before: Row | null | undefined;
	/** Another record's commit: it changes what the row shows, never whether or where the read holds it. */
	readonly related: boolean;
	/** Whether the commit left the row, as the page holds it, where it stands in the read's order. */
	readonly kept: (held: Row) => boolean;
	/** Whether the row sorts before another of the page (`undefined`: not told). */
	readonly sorts: (other: Row) => boolean | undefined;
	/** On a page after a cursor, whether the row sorts after it (`undefined`: not told). */
	readonly follows?: (() => boolean | undefined) | undefined;
};
/** A page as a change leaves it, the ops that say so, and the rows it took in and lost (one patched in place is both). */
export type PageTurn = {
	readonly rows: readonly Row[];
	readonly next: Json | undefined;
	readonly ops: readonly PatchOp[];
	readonly came: Row | undefined;
	readonly went: readonly Row[];
};

/**
 * A page after a commit to one row, exactly as a fresh read of it would answer, from the page and the row alone:
 * patched in place, put where it goes, or taken out. `undefined`: the page cannot tell, and is read again. It cannot
 * where a row must come in from beyond it, where its last row or its `next` would be another it does not know, or where
 * it does not hold the row as the commit found it.
 *
 * One thing a page alone never tells: whether a row leaving beyond it was the last there (`nextAfter`).
 */
export function turnPage(
	page: Page,
	change: PageChange,
	path: readonly string[]
): PageTurn | undefined {
	const { rows, next, limit, bounded, cursor } = page,
		{ id, row, before, related } = change;
	const from = rows.findIndex((other) => other['id'] === id),
		held = rows[from];
	const alike = held !== undefined && row !== null && jsonEqual(held, row);
	if (
		held !== undefined &&
		!alike &&
		before !== undefined &&
		(before === null || !jsonEqual(held, before))
	)
		return undefined;
	const still: PageTurn = { rows, next, ops: [], came: undefined, went: [] };
	const more = (next !== undefined && next !== null) || (bounded && rows.length >= limit);
	const out = (): PageTurn | undefined =>
		held === undefined
			? still
			: more
				? undefined
				: {
						rows: rows.toSpliced(from, 1),
						next,
						ops: [{ op: 'remove', path, id }],
						came: undefined,
						went: [held]
					};
	if (row === null) return out();
	if (held === undefined) {
		if (related) return undefined;
	} else if (related || change.kept(held)) {
		if (alike) return still;
		const { set, unset } = diffRow(held, row);
		return {
			rows: rows.with(from, row),
			next,
			ops: [{ op: 'patch', path, id, set, ...(unset.length > 0 ? { unset } : {}) }],
			came: row,
			went: [held]
		};
	} else if (bounded && more) return undefined;
	const at = rowPlace(rows.length, from, (other) => {
		const against = rows[other];
		return against === undefined ? undefined : change.sorts(against);
	});
	if (at === undefined) return undefined;
	// before a cursor page's first row: on this page only if it sorts after the cursor, else an earlier page's
	if (at === 0 && change.follows !== undefined) {
		const follows = change.follows();
		if (follows === undefined) return undefined;
		if (!follows) return out();
	}
	/** The page with rows beyond its last one, its `next` from there. */
	const followed = (turn: PageTurn): PageTurn | undefined => {
		const last = turn.rows.at(-1);
		if (cursor === undefined || last === undefined) return turn;
		const from_last = cursor(last);
		return from_last === undefined
			? undefined
			: from_last === next
				? turn
				: {
						...turn,
						next: from_last,
						ops: [...turn.ops, { op: 'meta', path, key: 'next', value: from_last }]
					};
	};
	const others = held === undefined ? rows.length : rows.length - 1;
	if (bounded) {
		if (at >= limit) return followed(still);
	} else if (more) {
		// past the last row: one that was not on the page stays beyond it, one that was may be anywhere beyond
		if (at === others) return held === undefined ? still : undefined;
		if (held === undefined) return undefined;
	} else if (others >= limit) return undefined;
	if (alike && at === from) return still;
	const placed = held === undefined ? [...rows] : rows.toSpliced(from, 1);
	placed.splice(at, 0, row);
	// `next` goes on from the last row: with another last row, only a read tells it
	if (!bounded && more && placed.at(-1)?.['id'] !== rows.at(-1)?.['id']) return undefined;
	const came: PatchOp = { op: 'upsert', path, index: at, row };
	const over = placed.length > limit ? placed.pop() : undefined;
	if (over === undefined) {
		const turn: PageTurn = {
			rows: placed,
			next,
			ops: [came],
			came: row,
			went: held === undefined ? [] : [held]
		};
		return bounded && more ? followed(turn) : turn;
	}
	const last = over['id'];
	return typeof last !== 'string'
		? undefined
		: followed({
				rows: placed,
				next,
				ops: [came, { op: 'remove', path, id: last }],
				came: row,
				went: [over]
			});
}

/**
 * A first page's `next` once the rows its read holds are counted (`total`): none follow it where the page holds them
 * all, so a row that leaves beyond it closes the page with no read.
 */
export const nextAfter = (
	next: Json | undefined,
	total: Json | undefined,
	rows: number
): Json | undefined => (typeof total === 'number' && total <= rows ? null : next);

/** A `get` view's record after a commit to it; `undefined`: it does not hold the record as the commit found it. */
export function turnRecord(
	value: Json,
	change: Pick<PageChange, 'id' | 'row' | 'before'>,
	path: readonly string[]
): readonly PatchOp[] | undefined {
	const { id, row, before } = change;
	if (jsonEqual(value, row)) return [];
	if (before !== undefined && !jsonEqual(value, before)) return undefined;
	if (row === null) return [{ op: 'remove', path, id }];
	if (!isJsonObject(value) || value['id'] !== id) return [{ op: 'upsert', path, index: 0, row }];
	const { set, unset } = diffRow(value, row);
	return [{ op: 'patch', path, id, set, ...(unset.length > 0 ? { unset } : {}) }];
}

export type ViewPutDecision =
	| { readonly kind: 'stale' }
	| { readonly kind: 'drop_error'; readonly code: 'subscription_too_large' | 'cell_budget' }
	| { readonly kind: 'accept'; readonly nextVersion: number; readonly nextRetainedBytes: number };

/** An answer as one of its views counts it: its length, and how many other views hold it too. */
export type HeldAnswer = { readonly bytes: number; readonly others: number };
/**
 * What the cell counts of an answer for one view of it: the cell counts each distinct answer once, so one another view
 * holds too is already counted, and stays counted when this view lets go of it.
 */
export const ownBytes = ({ bytes, others }: HeldAnswer): number => (others === 0 ? bytes : 0);

/**
 * Enforces monotonic `readVersion` CAS and per-subscription / cell memory budgets when a view takes an answer (`next`)
 * in place of the one it holds (`current`). The cell's bytes follow distinct answers, not the views holding them.
 * Stale completions (`!sameView || currentVersion !== expectedVersion`) are silently dropped without mutating memory.
 */
export function decideViewPut(input: {
	readonly sameView: boolean;
	readonly currentVersion: number;
	readonly expectedVersion: number;
	readonly next: HeldAnswer;
	readonly current: HeldAnswer | undefined;
	readonly totalRetainedBytes: number;
	readonly maxSubscriptionBytes: number;
	readonly maxCellBytes: number;
}): ViewPutDecision {
	if (!input.sameView || input.currentVersion !== input.expectedVersion) {
		return { kind: 'stale' };
	}
	if (input.next.bytes > input.maxSubscriptionBytes) {
		return { kind: 'drop_error', code: 'subscription_too_large' };
	}
	const nextRetainedBytes =
		input.totalRetainedBytes -
		(input.current === undefined ? 0 : ownBytes(input.current)) +
		ownBytes(input.next);
	if (nextRetainedBytes > input.maxCellBytes) {
		return { kind: 'drop_error', code: 'cell_budget' };
	}
	return {
		kind: 'accept',
		nextVersion: input.currentVersion + 1,
		nextRetainedBytes
	};
}

/**
 * Selects wire frame encoding for an accepted live view update (`skip`, `same`, `delta`, `image_delta`, or `answer`).
 * A delta is sent where its frame is no longer than the answer's own: no frame is longer than the answer.
 */
export function selectWireDelivery(input: {
	readonly isDelta: boolean;
	readonly hasPreviousValue: boolean;
	readonly unchanged: boolean;
	readonly reusableKnownHash: boolean;
	readonly hasArrivals: boolean;
	/** The length of the frame carrying the batch's own ops. */
	readonly deltaFrameBytes?: number | undefined;
	/** The length of the frame carrying the ops from the image the view holds to a re-read one; `undefined`: none do. */
	readonly imageFrameBytes?: number | undefined;
	/** The length of the frame carrying the whole answer. */
	readonly answerFrameBytes: number;
}): 'skip' | 'same' | 'delta' | 'image_delta' | 'answer' {
	if (input.unchanged) return 'skip';
	if (!input.isDelta && !input.hasPreviousValue && !input.hasArrivals && input.reusableKnownHash) {
		return 'same';
	}
	if (
		input.isDelta &&
		input.deltaFrameBytes !== undefined &&
		input.deltaFrameBytes <= input.answerFrameBytes
	) {
		return 'delta';
	}
	if (
		!input.isDelta &&
		input.hasPreviousValue &&
		input.imageFrameBytes !== undefined &&
		input.imageFrameBytes <= input.answerFrameBytes
	) {
		return 'image_delta';
	}
	return 'answer';
}

/**
 * Coalesces a flush batch of `PatchOp`s, in one pass, to the fewest that change a page alike: field patches of one row
 * merge (into the row itself where the batch brought it in), a row's later place or removal drops what it supersedes,
 * and a key keeps its last value.
 *
 * A row's earlier place or removal stands where another row was placed after it: that row's index counts on it. A row
 * the page did not hold (`held`) that came and went leaves no op.
 */
export function coalesceOps(
	ops: readonly PatchOp[],
	held: (path: readonly string[], id: string) => boolean = () => true
): readonly PatchOp[] {
	if (ops.length === 0) return ops;
	const out: (PatchOp | undefined)[] = [];
	/** Each container's ops still standing: a row's by its id, a key's by its name, and the places given in it. */
	type Container = {
		readonly rows: Map<string, number[]>;
		readonly keys: Map<string, number>;
		readonly placed: number[];
	};
	const containers = new Map<string, Container>();
	for (const op of ops) {
		if (op.op === 'patch' && Object.keys(op.set).length === 0 && (op.unset?.length ?? 0) === 0)
			continue;
		const name = op.path.join('\u0000');
		let at = containers.get(name);
		if (at === undefined)
			containers.set(name, (at = { rows: new Map(), keys: new Map(), placed: [] }));
		if (op.op === 'meta' || op.op === 'unset') {
			const earlier = at.keys.get(op.key);
			if (earlier !== undefined) out[earlier] = undefined;
			at.keys.set(op.key, out.push(op) - 1);
			continue;
		}
		const id = op.op !== 'upsert' ? op.id : isJsonObject(op.row) ? op.row['id'] : undefined;
		if (typeof id !== 'string') {
			at.placed.push(out.push(op) - 1);
			continue;
		}
		let own = at.rows.get(id);
		if (own === undefined) at.rows.set(id, (own = []));
		if (op.op === 'patch') {
			const last = own.at(-1),
				earlier = last === undefined ? undefined : out[last];
			if (last !== undefined && earlier?.op === 'patch') {
				const set: Record<string, Json> = { ...earlier.set, ...op.set };
				for (const key of op.unset ?? []) delete set[key];
				const unset = new Set(earlier.unset);
				for (const key of Object.keys(op.set)) unset.delete(key);
				for (const key of op.unset ?? []) unset.add(key);
				out[last] = {
					op: 'patch',
					path: earlier.path,
					id,
					set,
					...(unset.size > 0 ? { unset: [...unset] } : {})
				};
			} else if (last !== undefined && earlier?.op === 'upsert' && isJsonObject(earlier.row)) {
				const row: Record<string, Json> = { ...earlier.row, ...op.set };
				for (const key of op.unset ?? []) delete row[key];
				out[last] = { ...earlier, row };
			} else own.push(out.push(op) - 1);
			continue;
		}
		let entered = false,
			gone = false;
		while (true) {
			const last = own.at(-1),
				earlier = last === undefined ? undefined : out[last];
			if (last === undefined || earlier === undefined) break;
			if (earlier.op !== 'patch') {
				if ((at.placed.at(-1) ?? -1) > last) {
					gone = earlier.op === 'remove';
					break;
				}
				if (earlier.op === 'upsert') at.placed.pop();
				entered = own.length === 1 && earlier.op === 'upsert';
			}
			own.pop();
			out[last] = undefined;
		}
		if (op.op === 'remove' && (gone || (entered && !held(op.path, id)))) continue;
		own.push(out.push(op) - 1);
		if (op.op === 'upsert') at.placed.push(out.length - 1);
	}
	return out.filter((op) => op !== undefined);
}

/** What an op's path leads to: a page (its `rows` and the keys beside them), or a `get` view's one row. */
export type Container = 'page' | 'get';
function changed(target: Json, o: PatchOp, kind: Container): Json | undefined {
	if (kind === 'get') {
		if (o.op === 'remove') return isJsonObject(target) && target['id'] === o.id ? null : undefined;
		if (o.op === 'patch') {
			if (!isJsonObject(target) || target['id'] !== o.id) return undefined;
			const next: Record<string, Json> = { ...target, ...o.set };
			for (const k of o.unset ?? []) delete next[k];
			return next;
		}
		const row = o.op === 'upsert' && o.index === 0 ? o.row : undefined;
		return isJsonObject(row) &&
			(target === null || (isJsonObject(target) && target['id'] === row['id']))
			? row
			: undefined;
	}
	const rows = isJsonObject(target) ? target['rows'] : undefined;
	if (!isJsonObject(target) || !isJsonList(rows)) return undefined;
	switch (o.op) {
		case 'patch': {
			const i = rows.findIndex((other) => isJsonObject(other) && other['id'] === o.id);
			const current = i < 0 ? undefined : rows[i];
			if (!isJsonObject(current)) return undefined;
			const updated: Record<string, Json> = { ...current, ...o.set };
			for (const k of o.unset ?? []) delete updated[k];
			return { ...target, rows: rows.with(i, updated) };
		}
		case 'upsert': {
			const row = o.row,
				id = isJsonObject(row) ? row['id'] : undefined;
			if (typeof id !== 'string') return undefined;
			const next = rows.filter((other) => !isJsonObject(other) || other['id'] !== id);
			if (o.index > next.length) return undefined;
			next.splice(o.index, 0, row);
			return { ...target, rows: next };
		}
		case 'remove': {
			const i = rows.findIndex((other) => isJsonObject(other) && other['id'] === o.id);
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
	const child = isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
	const next = child === undefined ? undefined : within(child, path, depth + 1, o, kind);
	return next === undefined || !isJsonObject(value) ? undefined : { ...value, [key]: next };
}
/**
 * The image a page makes of a view's value and a delta's ops, each applied where its path leads; `undefined`: an op
 * does not fit the image (a row or a key it does not hold, a place past its last row), and the view registers again.
 */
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
