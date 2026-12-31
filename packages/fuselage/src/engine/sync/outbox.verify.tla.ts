// Direct-import formal verification of production `outbox.kernel.ts`.
// Models competing sync delivery workers claiming leases, handling superseding acks & destination drift,
// bounded transient retry backoff, refusal rollback rules, uncertain batch holds, ambiguous GET receipt
// rejection, and duplicate/unknown batch ack deduplication.
// Two transitions are production SQL, modelled here as it is written: the claim (`claimSql`, under its row lock) and the
// guard that settles only the attempt that holds it (`settleBatch`). Every verdict between them is the kernel's.
import {
	SYNC_BACKOFF_MS,
	SYNC_MAX_ATTEMPTS,
	computeLeaseExpiryMs,
	computeRetryDelay,
	decideAdmissionAction,
	decideBatchFailureAction,
	decideTransientFailure,
	matchBatchAcks,
	observeReceipts,
	shouldRollbackOnRefusal,
	verifyReconcileReceipt
} from './outbox.kernel.ts';

type RowStatus = 'queued' | 'sending' | 'acked' | 'dead' | 'skipped';
type WorkerId = 0 | 1 | 2;

let status: RowStatus = 'queued';
let owner: WorkerId = 0;
let attempts = 0;
let leaseExpiresAt = 0;
let superseded = false;
let destDrifted = false;

let splitAfterSideEffect = false;
let ambiguousReceiptAccepted = false;
let backoffOutOfBounds = false;
let illegalRollback = false;
let supersededOrDriftedSent = false;
let badAckMatched = false;

export function claimByWorker(worker: 1 | 2, nowMs: 1_000 | 400_000) {
	const leaseFree = status === 'queued' || (status === 'sending' && nowMs > leaseExpiresAt);
	if (!leaseFree || attempts >= 2) return;
	status = 'sending';
	owner = worker;
	attempts += 1;
	leaseExpiresAt = computeLeaseExpiryMs(nowMs, 300_000);
}

export function markExternalEvent(isSupersede: boolean, isDrift: boolean) {
	if (isSupersede) superseded = true;
	if (isDrift) destDrifted = true;
}

export function attemptDelivery(worker: 1 | 2, outcome: 'ack' | 'transient' | 'refusal') {
	if (status !== 'sending') return;
	const action = decideAdmissionAction({
		active: owner === worker,
		connected: destDrifted ? false : true,
		superseded
	});
	if (action === 'drop_claim') return;
	if (action === 'skip_superseded') {
		status = 'skipped';
		owner = 0;
		return;
	}
	if (action === 'dead_changed_destination') {
		status = 'dead';
		owner = 0;
		return;
	}
	if (action === 'send') {
		if (superseded || destDrifted || owner !== worker) supersededOrDriftedSent = true;
		if (outcome === 'ack') {
			status = 'acked';
			owner = 0;
			return;
		}
		if (outcome === 'transient') {
			const res = decideTransientFailure({
				isSqlServer: false,
				attempts,
				maxAttempts: 2,
				nowMs: 1_000,
				retryAfterMs: 5_000,
				jitter: 1
			});
			if (res.status === 'dead') {
				if (attempts < 2) backoffOutOfBounds = true;
				status = 'dead';
				owner = 0;
			} else {
				const minDelay = computeRetryDelay(attempts, SYNC_BACKOFF_MS, 3_600_000, 1);
				if (res.nextAttemptAtMs < 1_000 + minDelay || res.nextAttemptAtMs < 5_000) {
					backoffOutOfBounds = true;
				}
				status = 'queued';
				owner = 0;
			}
			return;
		}
		status = 'dead';
		owner = 0;
	}
}

export function checkBatchFailurePolicy(
	scenario: 'clean_overrun' | 'after_reach' | 'multi_write' | 'prior_batch' | 'transient_max'
) {
	if (status !== 'queued') return;
	const overran = scenario === 'clean_overrun' || scenario === 'after_reach';
	const reached = scenario !== 'clean_overrun';
	const hasPriorBatch = scenario === 'prior_batch';
	const writesIssued = scenario === 'multi_write' ? 2 : scenario === 'clean_overrun' ? 0 : 1;
	const transient = scenario === 'transient_max';
	const act = decideBatchFailureAction({
		overran,
		reached,
		hasPriorBatch,
		batchSize: 4,
		writesIssued,
		transient,
		repeatable: false,
		attempts: SYNC_MAX_ATTEMPTS,
		maxAttempts: SYNC_MAX_ATTEMPTS,
		badAnswer: false
	});
	if (act === 'split_half' && (reached || writesIssued > 0 || hasPriorBatch || !overran)) {
		splitAfterSideEffect = true;
	}
	if (
		(scenario === 'multi_write' || scenario === 'prior_batch' || scenario === 'transient_max') &&
		act !== 'hold_dead'
	) {
		splitAfterSideEffect = true;
	}
	if (scenario === 'clean_overrun' && act !== 'split_half') {
		splitAfterSideEffect = true;
	}
}

export function checkRollbackAndReceipts(
	op: 'create' | 'update' | 'delete',
	mode: 'normal' | 'preserve' | 'sql'
) {
	if (status !== 'queued') return;
	const preserveLocal = mode === 'preserve';
	const isSqlServer = mode === 'sql';
	const rb = shouldRollbackOnRefusal({
		preserveLocal,
		isSqlServer,
		op,
		ackedRevision: op === 'delete' ? 1 : null
	});
	if (preserveLocal && rb) illegalRollback = true;
	if (isSqlServer && op !== 'delete' && rb) illegalRollback = true;

	for (const duplicateReceipt of [false, true]) {
		const receipts = new Map<string, Set<string> | null>([['k1', null]]);
		const payload = duplicateReceipt
			? [
					{ ref: 'k1', id: 'rem1', v: '1' },
					{ ref: 'k1', id: 'rem2', v: '2' }
				]
			: [{ ref: 'k1', id: 'rem1', v: '1' }];
		observeReceipts(payload, receipts);
		const ok = verifyReconcileReceipt({
			key: 'k1',
			existingRemoteId: null,
			recordId: 'r1',
			ack: { id: 'r1', $id: 'rem1', $version: '1', $receipt: 'k1' },
			proof: receipts.get('k1')
		});
		if (duplicateReceipt && ok) ambiguousReceiptAccepted = true;
		if (!duplicateReceipt && !ok) ambiguousReceiptAccepted = true;
	}

	const dupMatch = matchBatchAcks(['r1', 'r2'], [{ id: 'r1' }, { id: 'r1' }]);
	const unknownMatch = matchBatchAcks(['r1'], [{ id: 'r9' }]);
	const okMatch = matchBatchAcks(['r1', 'r2'], [{ id: 'r2' }, { id: 'r1' }]);
	if (dupMatch.ok || unknownMatch.ok || !okMatch.ok) badAckMatched = true;
}

export function leaseExclusionAndAdmissionSafety() {
	return (
		!supersededOrDriftedSent &&
		(status === 'sending' ? owner !== 0 && leaseExpiresAt > 0 : owner === 0)
	);
}

export function neverSplitAfterSideEffectOrAcceptAmbiguousReceipt() {
	return !splitAfterSideEffect && !ambiguousReceiptAccepted && !badAckMatched && attempts <= 2;
}

export function retryBackoffAndRollbackSound() {
	return !backoffOutOfBounds && !illegalRollback && attempts <= SYNC_MAX_ATTEMPTS;
}
