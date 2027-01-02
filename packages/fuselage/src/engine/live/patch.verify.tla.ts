// Direct-import formal verification of production `patch.kernel.ts`: a view's answer, and each answer of the kernel that
// turns on no state.
// Concurrent read/patch races against `readVersion` CAS, memory budget enforcement (`retained <= cellBytes`;
// `patch.budget.verify.tla.ts` holds what the cell counts), partial-image column-diff routing, patch-vs-refetch thresholds
// and wire frame selection: no frame longer than the answer.
// And `coalesceOps`: ops on two rows of a page leave a client the page they leave it uncoalesced.
// The client is the page's own applier (`patched`), never a copy of it. A page under commits is in
// `patch.page.verify.tla.ts`.
import {
	captureTouchesColumns,
	coalesceOps,
	decidePatchStrategy,
	decideViewPut,
	diffImageColumns,
	diffRow,
	jsonEqual,
	patched,
	rereadsWhole,
	rowPlace,
	selectWireDelivery,
	turnPage,
	turnRecord,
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
let answerDiverged = false;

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
	if (hasValue) return;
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
	if (hasValue || readVersion !== 1) return;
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

/** A `get` view's record after a commit is the stored one, by its images alone. */
export function checkRecord(was: 0 | 1 | 2, is: 0 | 1 | 2) {
	if (hasValue || readVersion !== 1) return;
	const shown = (n: 0 | 1 | 2): Row | null =>
		n === 0 ? null : n === 1 ? { id: 'a', x: 1 } : { id: 'a', y: 2 };
	const before = shown(was),
		row = shown(is);
	const ops = turnRecord(before, { id: 'a', row, before }, []);
	if (ops === undefined || !jsonEqual(patched(before, ops, 'get'), row)) answerDiverged = true;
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
		answerDiverged = true;
	// a row shown as it was, where it was, sends nothing
	if (row !== null && turnPage({ ...bounds, rows: [row] }, commit, [])?.ops.length !== 0)
		answerDiverged = true;
	if (before !== null && row !== null) {
		const { set, unset } = diffRow(before, row);
		if (Object.keys(set).length !== Number(was !== is) || unset.length !== Number(was !== is))
			answerDiverged = true;
	}
}

/**
 * A page refuses a delta holding an op that does not fit its image, whatever follows it: a row it does not hold, a
 * place past its last row, a path that leads to no page, a `get` view's row at another place. It registers again.
 */
export function checkMisfit(held: boolean) {
	if (hasValue || readVersion !== 1) return;
	const page: Json = { orders: { rows: held ? [{ id: 'x', n: 0 }] : [], next: null } };
	const fits: PatchOp = { op: 'upsert', path: ['orders'], index: 0, row: { id: 'z', n: 0 } };
	const misfits: readonly PatchOp[] = [
		{ op: 'remove', path: ['orders'], id: 'y' },
		{ op: 'patch', path: ['orders'], id: 'y', set: { n: 1 } },
		{ op: 'upsert', path: ['orders'], index: held ? 2 : 1, row: { id: 'y', n: 1 } },
		{ op: 'upsert', path: ['lines'], index: 0, row: { id: 'y', n: 1 } },
		{ op: 'unset', path: ['orders'], key: 'total' }
	];
	if (patched(page, [fits], 'page') === undefined) answerDiverged = true;
	for (const misfit of misfits)
		if (patched(page, [misfit, fits], 'page') !== undefined) answerDiverged = true;
	const row: Json = held ? { id: 'x', n: 0 } : null;
	if (
		patched(row, [{ op: 'upsert', path: [], index: 1, row: { id: 'x', n: 1 } }], 'get') !==
			undefined ||
		patched(row, [{ op: 'remove', path: [], id: 'y' }], 'get') !== undefined
	)
		answerDiverged = true;
}

/** The halved search answers as reading every row in order does, wherever the rows up to the place can be told. */
export function checkPlace(count: 0 | 1 | 2 | 3, place: 0 | 1 | 2 | 3, untold: 0 | 1 | 2 | 9) {
	if (hasValue || readVersion !== 1 || place > count) return;
	const sorts = (other: number) => (other === untold ? undefined : other >= place);
	const told = untold > place || untold >= count;
	const alone = rowPlace(count, -1, sorts),
		// the row itself stands first among them, and is never asked of
		among = rowPlace(count + 1, 0, (at) => (at === 0 ? undefined : sorts(at - 1)));
	if (alone !== among || (alone === undefined ? told : alone !== place)) answerDiverged = true;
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

/** A record after a commit is the stored one, a page is never patched past what fits it, and a place is found as read. */
export function recordsMisfitsAndPlacesAreAnsweredAsRead() {
	return !answerDiverged;
}
