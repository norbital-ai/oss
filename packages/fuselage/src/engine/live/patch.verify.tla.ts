// Direct-import formal verification of production `patch.kernel.ts`. Two machines, one at a time:
// 1. A view's answer: concurrent read/patch races against `readVersion` CAS, memory budget enforcement
//    (`retained <= cellBytes`; `patch.budget.verify.tla.ts` holds what the cell counts), partial-image column-diff
//    routing, patch-vs-refetch thresholds and wire frame selection: no frame longer than the answer.
// 2. A page (`open`): three rows, a filter, an order with ties, a limit, a count and a layer only a read tells, on each
//    kind of page a view holds, under commits alone and two in a batch. After each batch the patched page, and the page a
//    client makes of the coalesced ops, are the page a fresh read answers, or the decision was to read again; and a page
//    that has room for what comes in is never read again.
// And `coalesceOps`: ops on two rows of a page leave a client the page they leave it uncoalesced.
// The client is the page's own applier (`patched`), never a copy of it.
import {
	captureTouchesColumns,
	changedSince,
	coalesceOps,
	countAfter,
	countMoved,
	decidePatchStrategy,
	decideViewPut,
	diffImageColumns,
	diffRow,
	jsonEqual,
	nextAfter,
	ownChange,
	patched,
	rereadsWhole,
	rowPlace,
	selectWireDelivery,
	turnPage,
	turnRecord,
	type Page,
	type Row
} from './patch.kernel.ts';
import type { Json } from '../../decl/values.ts';
import type { PatchOp } from '../../protocol/wire.ts';

type OpStep = 'patch_a1' | 'patch_b2' | 'unset_a' | 'upsert_r1' | 'remove_r1';

const MAX_SUB = 10;
const MAX_CELL = 14;
const OTHER_BYTES = 4;

let viewAlive = true;
let readVersion = 1;
let inflightTicket: 0 | 1 | 2 | 3 = 0;
let viewBytes = 4;
let retainedBytes = 8;
let hasValue = false;

let stalePutAccepted = false;
let budgetExceeded = false;
let partialMissedRoute = false;
let coalesceDiverged = false;
let deliveryViolated = false;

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

const toPatchOp = (step: OpStep): PatchOp => {
	switch (step) {
		case 'patch_a1':
			return { op: 'patch', path: [], id: 'r1', set: { a: 1 } };
		case 'patch_b2':
			return { op: 'patch', path: [], id: 'r1', set: { b: 2 } };
		case 'unset_a':
			return { op: 'patch', path: [], id: 'r1', set: {}, unset: ['a'] };
		case 'upsert_r1':
			return { op: 'upsert', path: [], index: 0, row: { id: 'r1', a: 9 } };
		case 'remove_r1':
			return { op: 'remove', path: [], id: 'r1' };
	}
};

const isJsonRecord = (v: Json | undefined): v is { readonly [k: string]: Json } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

export function startFullRead() {
	if (mode !== 'closed') return;
	if (!viewAlive || readVersion >= 3) return;
	readVersion += 1;
	inflightTicket = readVersion === 1 ? 1 : readVersion === 2 ? 2 : 3;
}

/**
 * A patch whose ops are shorter or longer than the answer; a re-read that changed nothing, a little (its image's ops are
 * no longer than it), or most of it.
 */
type PutMode = 'delta_small' | 'delta_large' | 'full_unchanged' | 'full_changed' | 'full_far';

export function completePut(useStaleTicket: boolean, nextBytes: 4 | 12, modeKind: PutMode) {
	if (mode !== 'closed') return;
	const isDelta = modeKind === 'delta_small' || modeKind === 'delta_large';
	const unchanged = modeKind === 'full_unchanged';
	const deltaSmall = modeKind === 'delta_small' || modeKind === 'full_changed';
	const expected = useStaleTicket
		? Math.max(0, readVersion - 1)
		: inflightTicket === 0
			? readVersion
			: inflightTicket;
	const decision = decideViewPut({
		sameView: viewAlive,
		currentVersion: readVersion,
		expectedVersion: expected,
		next: { bytes: nextBytes, others: 0 },
		current: viewBytes === 0 ? undefined : { bytes: viewBytes, others: 0 },
		totalRetainedBytes: retainedBytes,
		maxSubscriptionBytes: MAX_SUB,
		maxCellBytes: MAX_CELL
	});
	if (decision.kind === 'accept') {
		if (!viewAlive || expected !== readVersion) stalePutAccepted = true;
		if (nextBytes > MAX_SUB || decision.nextRetainedBytes > MAX_CELL) budgetExceeded = true;
		const hadPrev = hasValue;
		viewBytes = nextBytes;
		retainedBytes = decision.nextRetainedBytes;
		if (readVersion < 3) readVersion = decision.nextVersion;
		hasValue = true;
		inflightTicket = 0;
		const frames = {
			delta: deltaSmall ? 50 : 200,
			image_delta: deltaSmall ? 100 : 101,
			answer: 100
		};
		const mode = selectWireDelivery({
			isDelta,
			hasPreviousValue: hadPrev,
			unchanged,
			reusableKnownHash: !hadPrev && !isDelta,
			hasArrivals: false,
			deltaFrameBytes: frames.delta,
			imageFrameBytes: frames.image_delta,
			answerFrameBytes: frames.answer
		});
		if (unchanged && mode !== 'skip') deliveryViolated = true;
		if (!unchanged && isDelta && deltaSmall && mode !== 'delta') deliveryViolated = true;
		if (!unchanged && isDelta && !deltaSmall && mode !== 'answer') deliveryViolated = true;
		// no frame is longer than the answer, and a re-read image goes as its ops wherever they are no longer
		if (mode !== 'skip' && mode !== 'same' && frames[mode] > frames.answer) deliveryViolated = true;
		if (!unchanged && !isDelta && hadPrev && (mode === 'image_delta') !== deltaSmall)
			deliveryViolated = true;
	} else if (decision.kind === 'drop_error') {
		retainedBytes -= viewBytes;
		viewBytes = 0;
		viewAlive = false;
	}
}

export function checkColumnDiffRouting(partialNew: boolean, watchedChanged: boolean) {
	const oldImg: Record<string, Json> = { id: 'r1', status: 'open', note: 'a' };
	const newImg: Record<string, Json> = partialNew
		? { id: 'r1', note: 'b' }
		: { id: 'r1', status: watchedChanged ? 'closed' : 'open', note: 'b' };
	const changed = diffImageColumns(oldImg, newImg);
	const touched = captureTouchesColumns(oldImg, newImg, changed, new Set(['status']));
	if ((partialNew || watchedChanged) !== touched) {
		partialMissedRoute = true;
	}
}

/** Two ops on a page's one row and its count, where a page takes them in turn, leave it the page their coalesced ops do. */
export function checkCoalesce(a: OpStep) {
	if (hasValue || mode !== 'closed') return;
	const start: Json = { rows: [{ id: 'r1', a: 0 }], total: 0 };
	for (const b of ['patch_a1', 'patch_b2', 'unset_a', 'upsert_r1', 'remove_r1'] as const) {
		const rawOps: PatchOp[] = [
			toPatchOp(a),
			toPatchOp(b),
			{ op: 'meta', path: [], key: 'total', value: 1 },
			{ op: 'meta', path: [], key: 'total', value: 2 }
		];
		const raw = patched(start, rawOps, 'page');
		if (raw !== undefined && !jsonEqual(raw, patched(start, coalesceOps(rawOps), 'page')))
			coalesceDiverged = true;
	}
}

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

type Turn = 'first' | 'last' | 'drop' | 'edit';
/** The op a page of `rows` sends for a turn of one of its rows; none where it holds no such row to change. */
const opOf = (rows: readonly Row[], turn: Turn, id: 'x' | 'y', n: number): readonly PatchOp[] => {
	const held = rows.some((row) => row['id'] === id);
	switch (turn) {
		case 'first':
			return [{ op: 'upsert', path: [], index: 0, row: { id, n } }];
		case 'last':
			return [{ op: 'upsert', path: [], index: rows.length - (held ? 1 : 0), row: { id, n } }];
		case 'drop':
			return held ? [{ op: 'remove', path: [], id }] : [];
		case 'edit':
			return held ? [{ op: 'patch', path: [], id, set: { n } }] : [];
	}
};

/** A row's turn, another's coming in, then its own twice, beside a third, coalesced: the client holds the same page. */
export function checkCoalescedOrder(
	first: Turn,
	other: 'first' | 'last',
	second: Turn,
	third: 'drop' | 'edit',
	holdsX: boolean
) {
	if (hasValue || readVersion !== 1 || mode !== 'closed') return;
	const start: readonly Row[] = holdsX
		? [
				{ id: 'x', n: 0 },
				{ id: 'z', n: 0 }
			]
		: [{ id: 'z', n: 0 }];
	const ops: PatchOp[] = [];
	let rows = start;
	for (const [turn, id, n] of [
		[first, 'x', 1],
		[other, 'y', 2],
		[second, 'x', 3],
		[third, 'x', 4]
	] as const) {
		const step = opOf(rows, turn, id, n);
		ops.push(...step);
		rows = received(rows, step)?.rows ?? [];
	}
	const got = received(
		start,
		coalesceOps(ops, (_path, id) => id !== 'y' && (id !== 'x' || holdsX))
	);
	if (got === undefined || !jsonEqual([...got.rows], [...rows])) coalesceDiverged = true;
}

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
	if (mode !== 'closed' || readVersion !== 1 || hasValue) return;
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

/** A `get` view's record after a commit is the stored one, by its images alone. */
export function checkRecord(was: 0 | 1 | 2, is: 0 | 1 | 2) {
	if (hasValue || readVersion !== 1 || mode !== 'closed') return;
	const shown = (n: 0 | 1 | 2): Row | null =>
		n === 0 ? null : n === 1 ? { id: 'a', x: 1 } : { id: 'a', y: 2 };
	const before = shown(was),
		row = shown(is);
	const ops = turnRecord(before, { id: 'a', row, before }, []);
	if (ops === undefined || !jsonEqual(patched(before, ops, 'get'), row)) pageDiverged = true;
	// a record, or a page's row, that is not as the commit found it is read again; so is one a layer's commit brings in
	const other: Row = { id: 'a', z: 3 },
		commit = { id: 'a', row, before, related: false, kept: () => false, sorts: () => true };
	const bounds = { next: null, limit: 2, bounded: false };
	if (
		turnRecord(other, commit, []) !== undefined ||
		turnPage({ ...bounds, rows: [other] }, commit, []) !== undefined ||
		(row !== null &&
			turnPage({ ...bounds, rows: [] }, { ...commit, related: true }, []) !== undefined)
	)
		pageDiverged = true;
	// a row shown as it was, where it was, sends nothing
	if (row !== null && turnPage({ ...bounds, rows: [row] }, commit, [])?.ops.length !== 0)
		pageDiverged = true;
	if (before !== null && row !== null) {
		const { set, unset } = diffRow(before, row);
		if (Object.keys(set).length !== Number(was !== is) || unset.length !== Number(was !== is))
			pageDiverged = true;
	}
}

/**
 * A page refuses a delta holding an op that does not fit its image, whatever follows it: a row it does not hold, a
 * place past its last row, a path that leads to no page, a `get` view's row at another place. It registers again.
 */
export function checkMisfit(held: boolean) {
	if (hasValue || readVersion !== 1 || mode !== 'closed') return;
	const page: Json = { orders: { rows: held ? [{ id: 'x', n: 0 }] : [], next: null } };
	const fits: PatchOp = { op: 'upsert', path: ['orders'], index: 0, row: { id: 'z', n: 0 } };
	const misfits: readonly PatchOp[] = [
		{ op: 'remove', path: ['orders'], id: 'y' },
		{ op: 'patch', path: ['orders'], id: 'y', set: { n: 1 } },
		{ op: 'upsert', path: ['orders'], index: held ? 2 : 1, row: { id: 'y', n: 1 } },
		{ op: 'upsert', path: ['lines'], index: 0, row: { id: 'y', n: 1 } },
		{ op: 'unset', path: ['orders'], key: 'total' }
	];
	if (patched(page, [fits], 'page') === undefined) clientDiverged = true;
	for (const misfit of misfits)
		if (patched(page, [misfit, fits], 'page') !== undefined) clientDiverged = true;
	const row: Json = held ? { id: 'x', n: 0 } : null;
	if (
		patched(row, [{ op: 'upsert', path: [], index: 1, row: { id: 'x', n: 1 } }], 'get') !==
			undefined ||
		patched(row, [{ op: 'remove', path: [], id: 'y' }], 'get') !== undefined
	)
		clientDiverged = true;
}

/** The halved search answers as reading every row in order does, wherever the rows up to the place can be told. */
export function checkPlace(count: 0 | 1 | 2 | 3, place: 0 | 1 | 2 | 3, untold: 0 | 1 | 2 | 9) {
	if (hasValue || readVersion !== 1 || mode !== 'closed' || place > count) return;
	const sorts = (other: number) => (other === untold ? undefined : other >= place);
	const told = untold > place || untold >= count;
	const alone = rowPlace(count, -1, sorts),
		// the row itself stands first among them, and is never asked of
		among = rowPlace(count + 1, 0, (at) => (at === 0 ? undefined : sorts(at - 1)));
	if (alone !== among || (alone === undefined ? told : alone !== place)) pageDiverged = true;
}

export function staleReadsNeverOverwriteAndBudgetConserved() {
	return (
		!stalePutAccepted &&
		!budgetExceeded &&
		!deliveryViolated &&
		retainedBytes <= MAX_CELL &&
		retainedBytes === OTHER_BYTES + viewBytes
	);
}

export function patchVsRefetchThresholdSound() {
	const overSingle = decidePatchStrategy({
		hasValue,
		resolveFailed: false,
		changeCount: 5,
		pageRefetchCounts: [{ count: 5, limit: 16, hasFetchAll: false }]
	});
	const withinBulk = decidePatchStrategy({
		hasValue,
		resolveFailed: false,
		changeCount: 5,
		pageRefetchCounts: [{ count: 5, limit: 16, hasFetchAll: true }]
	});
	const overBulk = decidePatchStrategy({
		hasValue,
		resolveFailed: false,
		changeCount: 17,
		pageRefetchCounts: [{ count: 17, limit: 16, hasFetchAll: true }]
	});
	const noValue = decidePatchStrategy({
		hasValue: false,
		resolveFailed: false,
		changeCount: 1,
		pageRefetchCounts: []
	});
	if (rereadsWhole({ count: 4, limit: 16, hasFetchAll: false })) return false;
	if (overSingle !== 'refetch' || overBulk !== 'refetch' || noValue !== 'refetch') return false;
	return hasValue ? withinBulk === 'patch' : withinBulk === 'refetch';
}

export function columnDiffAndCoalescePreserveExactState() {
	return !partialMissedRoute && !coalesceDiverged && readVersion >= 1 && readVersion <= 3;
}

/** A patched page is the page a fresh read answers; so is the one its client makes of the ops. */
export function patchedPageIsTheFreshPage() {
	return !pageDiverged && !clientDiverged && page.rows.length <= limitOf(mode);
}

/** Patching is not given up: a page with room for what a batch brings in, so holding every row of its read, is patched. */
export function aPageWithRoomIsNeverReadAgain() {
	return !readForNothing;
}
