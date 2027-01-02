// Direct-import formal verification of production `patch.kernel.ts`: a page under commits.
// Three rows, a filter, an order with ties, a limit, a count and a layer only a read tells, on each kind of page a view
// holds, under commits alone and two in a batch. After each batch the patched page, and the page a client makes of the
// coalesced ops, are the page a fresh read answers, or the decision was to read again; and a page that has room for what
// comes in is never read again.
// The client is the page's own applier (`patched`), never a copy of it.
import {
	captureTouchesColumns,
	changedSince,
	coalesceOps,
	countAfter,
	countMoved,
	diffImageColumns,
	jsonEqual,
	nextAfter,
	ownChange,
	patched,
	turnPage,
	type Page,
	type Row
} from './patch.kernel.ts';
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';

type Id = 'a' | 'b' | 'c';
/** The kinds of page: a first one with a count, one after a cursor, every row, and the newest rows (runs, the inbox). */
type Kind = 'counted' | 'cursor' | 'whole' | 'newest';
/**
 * A row in the read's filter by its sort key, or 0: outside it. `n`: what else it shows, which row `b`'s images tell and
 * row `a`'s do not (a layer, told by a read alone).
 */
type Stored = Readonly<{ key: 0 | 1 | 2; n: 0 | 1 }>;
type Shown = Readonly<{ rows: readonly Row[]; next: string | null; total: number }>;

const OUT: Stored = { key: 0, n: 0 };
/** Row `c` stands under the first key throughout, between the others' places. */
const ROW_C: Stored = { key: 1, n: 0 };
let mode: Kind | 'closed' = 'closed';
let rowA: Stored = OUT;
let rowB: Stored = OUT;
let page: Shown = { rows: [], next: null, total: 0 };
let pageDiverged = false;
let clientDiverged = false;
let readForNothing = false;

const isJsonRecord = (v: Json | undefined): v is { readonly [k: string]: Json } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/** The rows a page's client makes of `ops`, and the keys beside them; `undefined`: an op does not fit what it holds. */
const received = (
	rows: readonly Row[],
	ops: readonly PatchOp[],
	metas: { readonly [key: string]: Json } = {}
): { readonly [key: string]: Json; readonly rows: readonly Row[] } | undefined => {
	const page = patched({ ...metas, rows }, ops, 'page');
	const held = isJsonRecord(page) ? page['rows'] : undefined;
	return isJsonRecord(page) && Array.isArray(held) && held.every(isJsonRecord)
		? { ...page, rows: held }
		: undefined;
};

const DECIDING = new Set(['key']);
/** The cursor of the page after row `a` under the first key. */
const AFTER = { id: 'a', key: 1 } as const;
const limitOf = (kind: Kind | 'closed') => (kind === 'whole' ? 9 : 2);
const cursorOf = (row: Row) => `${String(row['key'])}${String(row['id'])}`;
const sortsBefore = (row: Row, other: Row): boolean => {
	const a = Number(row['key']),
		b = Number(other['key']);
	return a === b ? String(row['id']) < String(other['id']) : a < b;
};
const stored = (id: Id) => (id === 'a' ? rowA : id === 'b' ? rowB : ROW_C);
const rowOf = (id: Id, { key, n }: Stored): Row => ({ id, key, n });
/** What a fresh read answers of the rows as they stand. */
const fresh = (kind: Kind): Shown => {
	const own: Row[] = [];
	let total = 0;
	for (const key of [1, 2] as const)
		for (const id of ['a', 'b', 'c'] as const) {
			if (stored(id).key !== key) continue;
			total++;
			const row = rowOf(id, stored(id));
			if (kind !== 'cursor' || sortsBefore(AFTER, row)) own.push(row);
		}
	const rows = own.slice(0, limitOf(kind)),
		last = rows.at(-1);
	return {
		rows,
		next: own.length > rows.length && last !== undefined ? cursorOf(last) : null,
		total
	};
};

/** A view opens on a workspace holding row `c` alone. */
export function open(kind: Kind) {
	if (mode !== 'closed') return;
	mode = kind;
	page = fresh(kind);
}

type Capture = Readonly<{ id: Id; old: Stored; next: Stored; related: boolean }>;
type Change = Readonly<{
	capture: Capture;
	/** The row after the commit and before it, by its images; `undefined`: read again by id. */
	image: Readonly<{ row: Row | null; before: Row | null | undefined }> | undefined;
	by: number;
}>;
const store = (id: Id, next: Stored, related = false): Capture => {
	const old = stored(id);
	if (id === 'a') rowA = next;
	else rowB = next;
	return { id, old, next, related };
};

/** What a commit asks of the page, as `resolve` in `patch.ts` tells it: `undefined` to read the page again. */
const asked = (
	capture: Capture,
	since: ReadonlySet<string> | 'all' | undefined,
	fetched: boolean,
	held: Row | undefined
): Change | 'none' | undefined => {
	const { id, old, next, related } = capture;
	if (related) return held === undefined ? 'none' : { capture, image: undefined, by: 0 };
	const changed = diffImageColumns(old, next),
		columns = since ?? changed;
	const own = ownChange<readonly { readonly by: number }[]>({
		moves: since !== undefined || captureTouchesColumns(old, next, changed, DECIDING),
		held: held !== undefined,
		updated: true,
		fetched,
		counts: () => {
			const by = countMoved(old.key > 0, next.key > 0);
			return by === undefined ? undefined : [{ by }];
		},
		shown: (which) => {
			const image = which === 'old' ? old : next;
			if (image.key === 0) return null;
			if (id !== 'a') return rowOf(id, image);
			// the layer as the page holds it, unless it holds none or a commit of the flush changed what it is read by
			return held === undefined || columns === 'all' || columns.has('n')
				? undefined
				: { id, key: image.key, n: held['n'] ?? 0 };
		}
	});
	const by = own.kind === 'fetch' || own.kind === 'image' ? (own.counts?.[0]?.by ?? 0) : 0;
	if (own.kind === 'none') return 'none';
	if (own.kind === 'reread') return undefined;
	return { capture, image: own.kind === 'image' ? own : undefined, by };
};

/** One flush of the lane: its commits resolved on the page as it stood, then taken in one after the other. */
const flush = (captures: readonly Capture[]) => {
	if (mode === 'closed') return;
	const kind = mode,
		start = page,
		ops: PatchOp[] = [],
		changes: Change[] = [];
	const held = (id: string) => start.rows.find((row) => row['id'] === id);
	let told = true,
		{ rows, total } = start,
		next: Json | undefined = start.next;
	const since = changedSince(
		captures.filter(({ related }) => !related),
		({ id }) => id,
		({ old, next: left }) => diffImageColumns(old, left)
	);
	for (const capture of captures) {
		const fetched = changes.some((own) => own.capture.id === capture.id && own.image === undefined);
		const change = asked(capture, since.get(capture), fetched, held(capture.id));
		if (change === undefined) told = false;
		else if (change !== 'none') changes.push(change);
	}
	for (const { capture, image, by } of told ? changes : []) {
		const { id, old, next: left, related } = capture,
			now = stored(id);
		const row = image === undefined ? (now.key > 0 ? rowOf(id, now) : null) : image.row;
		const bounds: Page = {
			rows,
			next,
			limit: limitOf(kind),
			bounded: kind === 'newest',
			cursor: kind === 'newest' ? cursorOf : undefined
		};
		const turn = turnPage(
			bounds,
			{
				id,
				row,
				before: image?.before,
				related,
				kept: () => old.key === left.key,
				sorts: (other) => (row === null ? undefined : sortsBefore(row, other)),
				follows: kind === 'cursor' ? () => sortsBefore(AFTER, rowOf(id, left)) : undefined
			},
			[]
		);
		const count = countAfter(total, by);
		if (turn === undefined || count === undefined) {
			told = false;
			break;
		}
		if (count !== total) ops.push({ op: 'meta', path: [], key: 'total', value: count });
		ops.push(...turn.ops);
		rows = turn.rows;
		next = turn.next;
		total = count;
	}
	const answer = fresh(kind);
	page = answer;
	if (!told) {
		if (kind === 'whole' || (captures.length === 1 && start.rows.length < limitOf(kind)))
			readForNothing = true;
		return;
	}
	if (kind === 'counted') {
		const after = nextAfter(next, total, rows.length);
		if (after !== next && after !== undefined)
			ops.push({ op: 'meta', path: [], key: 'next', value: after });
		next = after;
	}
	// a page that counts no rows may name rows beyond it still once the last of them has left
	const last = rows.at(-1);
	if (next !== answer.next) {
		if (
			(kind !== 'cursor' && kind !== 'newest') ||
			answer.next !== null ||
			last === undefined ||
			next !== cursorOf(last)
		)
			pageDiverged = true;
		else page = { ...answer, next };
	}
	if (total !== answer.total || !jsonEqual([...rows], [...answer.rows])) pageDiverged = true;
	const got = received(
		start.rows,
		coalesceOps(ops, (_path, id) => held(id) !== undefined),
		{ next: start.next, total: start.total }
	);
	if (
		got === undefined ||
		!jsonEqual([...got.rows], [...rows]) ||
		got['next'] !== next ||
		got['total'] !== total
	)
		clientDiverged = true;
};

type Then = 'alone' | 'a_moves' | 'b_moves';
/** Another commit in the same batch: to row `b`, or to row `a` again. */
const then = (what: Then): readonly Capture[] => {
	if (what === 'alone') return [];
	const id = what === 'a_moves' ? 'a' : 'b',
		{ key, n } = stored(id);
	// row `a` keeps its layer as it moves on and back, so its own images still tell the rest of it
	return [
		store(id, key === 2 ? (id === 'a' ? { key: 1, n } : OUT) : { key: key === 0 ? 1 : 2, n })
	];
};

/** A commit moves row `a`, or changes its layer: by its own key, or as the other record it shows does (`related`). */
export function commitA(to: 'out' | 'first' | 'last' | 'layer' | 'related', what: Then) {
	if (mode === 'closed') return;
	// batches of two on the pages of every row and of a limit and a count alone: enough, and fewer states
	if (what !== 'alone' && (mode === 'cursor' || mode === 'newest')) return;
	const { key, n } = rowA;
	if (to === 'layer' || to === 'related') {
		if (key !== 2) return;
		const capture = store('a', { key, n: n === 0 ? 1 : 0 }, to === 'related');
		flush([capture, ...then(what)]);
		return;
	}
	const capture = store(
		'a',
		to === 'out' ? OUT : to === 'first' ? { key: 1, n: 0 } : { key: 2, n }
	);
	flush([capture, ...then(what)]);
}

/** A commit moves row `b`, or edits what its images tell. */
export function commitB(to: 'out' | 'first' | 'last' | 'edit') {
	if (mode === 'closed') return;
	const { key, n } = rowB;
	if (to === 'edit' && key !== 2) return;
	const next: Stored =
		to === 'out'
			? OUT
			: to === 'first'
				? { key: 1, n: 0 }
				: { key: 2, n: to === 'last' ? n : n === 0 ? 1 : 0 };
	flush([store('b', next)]);
}

/** A patched page is the page a fresh read answers; so is the one its client makes of the ops. */
export function patchedPageIsTheFreshPage() {
	return !pageDiverged && !clientDiverged && page.rows.length <= limitOf(mode);
}

/** Patching is not given up: a page with room for what a batch brings in, so holding every row of its read, is patched. */
export function aPageWithRoomIsNeverReadAgain() {
	return !readForNothing;
}
