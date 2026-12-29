// Direct-import formal verification of production `patch.kernel.ts`.
// Models concurrent read/patch races against `readVersion` CAS, memory budget enforcement (`retained <= cellBytes`),
// partial-image column-diff routing, patch-vs-refetch thresholds, wire frame selection, and algebraic soundness of `coalesceOps`.
import {
	captureTouchesColumns,
	coalesceOps,
	decidePatchStrategy,
	decideViewPut,
	diffImageColumns,
	selectWireDelivery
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

const isJsonRecord = (v: Json): v is { readonly [k: string]: Json } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

const applyOpsToRow = (
	ops: readonly PatchOp[]
): { readonly row: Record<string, Json> | null; readonly total: number } => {
	let row: Record<string, Json> | null = { id: 'r1', a: 0 };
	let total = 0;
	for (const op of ops) {
		if (op.op === 'patch' && row !== null && row['id'] === op.id) {
			row = { ...row, ...op.set };
			for (const k of op.unset ?? []) delete row[k];
		} else if (op.op === 'upsert' && isJsonRecord(op.row)) {
			row = { ...op.row };
		} else if (op.op === 'remove' && row !== null && row['id'] === op.id) {
			row = null;
		} else if (op.op === 'meta' && op.key === 'total' && typeof op.value === 'number') {
			total = op.value;
		}
	}
	return { row, total };
};

export function startFullRead() {
	if (!viewAlive || readVersion >= 3) return;
	readVersion += 1;
	inflightTicket = readVersion === 1 ? 1 : readVersion === 2 ? 2 : 3;
}

type PutMode = 'delta_small' | 'delta_large' | 'full_unchanged' | 'full_changed';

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
		nextBytes,
		currentViewBytes: viewBytes,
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
		const mode = selectWireDelivery({
			isDelta,
			hasPreviousValue: hadPrev,
			unchanged,
			reusableKnownHash: !hadPrev && !isDelta,
			hasArrivals: false,
			deltaFrameBytes: deltaSmall ? 50 : 200,
			answerBoundBytes: 100,
			imageOpsCarried: true,
			imageOpsBytes: deltaSmall ? 50 : 200,
			fullTextBytes: 100
		});
		if (unchanged && mode !== 'skip') deliveryViolated = true;
		if (!unchanged && isDelta && deltaSmall && mode !== 'delta') deliveryViolated = true;
		if (!unchanged && isDelta && !deltaSmall && mode !== 'answer') deliveryViolated = true;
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

export function checkCoalesce(a: OpStep) {
	if (hasValue) return;
	for (const b of ['patch_a1', 'patch_b2', 'unset_a', 'upsert_r1', 'remove_r1'] as const) {
		const rawOps: PatchOp[] = [
			toPatchOp(a),
			toPatchOp(b),
			{ op: 'meta', path: [], key: 'total', value: 1 },
			{ op: 'meta', path: [], key: 'total', value: 2 }
		];
		const coalesced = coalesceOps(rawOps);
		if (JSON.stringify(applyOpsToRow(rawOps)) !== JSON.stringify(applyOpsToRow(coalesced))) {
			coalesceDiverged = true;
		}
	}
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
	if (overSingle !== 'refetch' || overBulk !== 'refetch' || noValue !== 'refetch') return false;
	return hasValue ? withinBulk === 'patch' : withinBulk === 'refetch';
}

export function columnDiffAndCoalescePreserveExactState() {
	return !partialMissedRoute && !coalesceDiverged && readVersion >= 1 && readVersion <= 3;
}
