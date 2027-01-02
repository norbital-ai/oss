// Direct-import formal verification of production `outbox.kernel.ts`, its answers one by one.
// Every question a delivery asks is put to the kernel beside the whole answer written here, so a change that must be sent,
// retried, rolled back or matched to its answer is held as firmly as one that must not: how long each retry waits, what
// becomes of a claim, a failure that may pass, a refusal, a batch that broke, a receipt found again and a list of answers.
import type { Json } from '../../decl/values.ts';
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
	verifyReconcileReceipt,
	type ReconcileAckLike
} from './outbox.kernel.ts';

type Answer = readonly [given: string, due: string];
type Question =
	| 'retry delays of the table'
	| 'retry delays that double'
	| 'leases'
	| 'claims'
	| 'failures that may pass'
	| 'failures of a database that may pass'
	| 'refusals'
	| 'batches that never left'
	| 'batches that were refused'
	| 'batches whose failure may pass'
	| 'receipts seen'
	| 'receipts proved'
	| 'answers by position'
	| 'answers by record';

const HOUR = 3_600_000;
const delays = (base: number | readonly number[], cap: number, upTo: number): string =>
	Array.from({ length: upTo }, (_, i) => computeRetryDelay(i + 1, base, cap)).join(' ');

/** What becomes of a claim whose destination is connected, changed and paused, in this order. */
const claims = (active: boolean, superseded: boolean): string =>
	[true, false, null]
		.map((connected) => decideAdmissionAction({ active, connected, superseded }))
		.join(', ');

const NOW = 1_000_000;
const retried = (
	attempts: number,
	isSqlServer: boolean,
	given: { readonly retryAfterMs?: number; readonly jitter?: number } = {}
): string => {
	const settled = decideTransientFailure({
		isSqlServer,
		attempts,
		maxAttempts: 8,
		nowMs: NOW,
		retryAfterMs: given.retryAfterMs ?? 0,
		jitter: given.jitter ?? 1
	});
	return settled.status === 'dead' ? 'dead' : `in ${settled.nextAttemptAtMs - NOW}`;
};

/** Whether each kind of change comes back, never acknowledged and acknowledged before. */
const undone = (preserveLocal: boolean, isSqlServer: boolean): string =>
	(['create', 'update', 'delete'] as const)
		.map((op) => {
			const [never, before] = [null, 0].map((ackedRevision) =>
				shouldRollbackOnRefusal({ preserveLocal, isSqlServer, op, ackedRevision })
			);
			return `${op} ${never ? 'back' : 'stays'}, ${before ? 'back' : 'stays'}`;
		})
		.join('; ');

/** A batch of four on its first attempt of eight, refused before anything was written, but for what is given. */
const broke = (
	given: Partial<Parameters<typeof decideBatchFailureAction>[0]>
): ReturnType<typeof decideBatchFailureAction> =>
	decideBatchFailureAction({
		overran: false,
		reached: false,
		hasPriorBatch: false,
		batchSize: 4,
		writesIssued: 0,
		transient: false,
		repeatable: false,
		attempts: 1,
		maxAttempts: 8,
		badAnswer: false,
		...given
	});

/** What is known of the keys `k1` and `k2` once the source answered each of these. */
const seen = (...answers: readonly Json[]): string => {
	const receipts = new Map<string, Set<string> | null>([
		['k1', null],
		['k2', null]
	]);
	for (const answer of answers) observeReceipts(answer, receipts);
	return ['k1', 'k2']
		.map((key) => {
			const proof = receipts.get(key);
			if (proof === null || proof === undefined) return `${key} unseen`;
			return proof.size === 0 ? `${key} unclear` : `${key}: ${[...proof].toSorted().join(' ')}`;
		})
		.join('; ');
};

const ACK: ReconcileAckLike = { id: 'r1', $id: 'rem1', $version: '3', $receipt: 'k1' };
const proved = (
	ack: ReconcileAckLike | null | undefined,
	proof: readonly string[] | null | undefined = ['k1', 'rem1', '3'],
	existingRemoteId: string | null = null
): string =>
	String(
		verifyReconcileReceipt({
			key: 'k1',
			existingRemoteId,
			recordId: 'r1',
			ack,
			proof: proof === null || proof === undefined ? proof : new Set(proof)
		})
	);

type Ack = { readonly id?: string; readonly at?: string };
/** What the records `r1` and `r2` were answered, or why the answers were refused. */
const matched = (acks: readonly (Ack | null)[] | null | undefined): string => {
	const result = matchBatchAcks(['r1', 'r2'], acks);
	if (result.ok)
		return result.matched
			.map((ack) => (ack === null ? 'none' : `${ack.id ?? 'unnamed'} ${ack.at ?? ''}`))
			.join(', ');
	return result.reason === 'unknown_or_duplicate_id'
		? `${result.reason} ${result.id}`
		: result.reason;
};

const answers = (question: Question): readonly Answer[] => {
	switch (question) {
		case 'retry delays of the table':
			return [
				[delays(SYNC_BACKOFF_MS, HOUR, 7), '60000 300000 900000 1800000 3600000 3600000 3600000'],
				[delays(SYNC_BACKOFF_MS, 600_000, 4), '60000 300000 600000 600000'],
				[String(computeRetryDelay(0, SYNC_BACKOFF_MS, HOUR)), '60000'],
				[String(computeRetryDelay(1, [], HOUR)), '3600000'],
				[String(SYNC_MAX_ATTEMPTS), '8']
			];
		case 'retry delays that double':
			return [
				[delays(1_000, 300_000, 10), '1000 2000 4000 8000 16000 32000 64000 128000 256000 300000'],
				// the jitter moves the capped delay too, so that those at the cap do not come back at once
				[String(computeRetryDelay(2, 1_000, 300_000, 0.5)), '1000'],
				[String(computeRetryDelay(10, 1_000, 300_000, 1.5)), '450000']
			];
		case 'leases':
			return [
				[String(computeLeaseExpiryMs(NOW, 300_000)), '1300000'],
				[String(computeLeaseExpiryMs(NOW, 0)), '1000000']
			];
		case 'claims':
			return [
				[claims(true, false), 'send, dead_changed_destination, wait_paused'],
				[claims(true, true), 'skip_superseded, skip_superseded, skip_superseded'],
				[claims(false, false), 'drop_claim, drop_claim, drop_claim'],
				[claims(false, true), 'drop_claim, drop_claim, drop_claim'],
				[decideAdmissionAction(undefined), 'drop_claim']
			];
		case 'failures that may pass':
			return [
				[retried(1, false), 'in 60000'],
				[retried(2, false), 'in 300000'],
				[retried(7, false), 'in 3600000'],
				[retried(8, false), 'dead'],
				[retried(9, false), 'dead'],
				[retried(1, false, { jitter: 0.5 }), 'in 30000'],
				// the source's own wait counts where it is the longer one
				[retried(1, false, { retryAfterMs: NOW + 59_999 }), 'in 60000'],
				[retried(1, false, { retryAfterMs: NOW + 60_001 }), 'in 60001']
			];
		case 'failures of a database that may pass':
			// it waits for its database as long as that takes, and looks every minute
			return [
				[retried(1, true), 'in 60000'],
				[retried(7, true), 'in 60000'],
				[retried(8, true), 'in 60000'],
				[retried(100, true), 'in 60000'],
				[retried(8, true, { retryAfterMs: NOW + 90_000, jitter: 0.5 }), 'in 90000']
			];
		case 'refusals':
			return [
				[undone(false, false), 'create back, back; update back, back; delete back, back'],
				[undone(false, true), 'create stays, stays; update stays, stays; delete stays, back'],
				[undone(true, false), 'create stays, stays; update stays, stays; delete stays, stays'],
				[undone(true, true), 'create stays, stays; update stays, stays; delete stays, stays']
			];
		case 'batches that never left':
			return [
				[broke({ overran: true }), 'split_half'],
				[broke({ overran: true, batchSize: 2 }), 'split_half'],
				[broke({ overran: true, transient: true }), 'split_half'],
				// there is no half of one, and nothing is halved that may have been received
				[broke({ overran: true, batchSize: 1 }), 'fail_group'],
				[broke({ overran: true, reached: true }), 'fail_group'],
				[broke({ overran: true, reached: true, writesIssued: 1 }), 'hold_dead'],
				[broke({ overran: true, writesIssued: 1 }), 'hold_dead'],
				[broke({ overran: true, hasPriorBatch: true }), 'hold_dead'],
				[broke({}), 'fail_group'],
				[broke({ badAnswer: true }), 'fail_group']
			];
		case 'batches that were refused':
			return [
				// the one write there was is the one that was refused
				[broke({ reached: true, writesIssued: 1 }), 'fail_group'],
				[broke({ reached: true, writesIssued: 1, attempts: 8 }), 'fail_group'],
				[broke({ reached: true, writesIssued: 1, repeatable: true }), 'fail_group'],
				// an earlier one may have landed, or its answer said nothing
				[broke({ reached: true, writesIssued: 2 }), 'hold_dead'],
				[broke({ reached: true, writesIssued: 1, badAnswer: true }), 'hold_dead'],
				[broke({ reached: true, writesIssued: 1, hasPriorBatch: true }), 'hold_dead'],
				[broke({ hasPriorBatch: true }), 'hold_dead']
			];
		case 'batches whose failure may pass': {
			const passing = (given: Parameters<typeof broke>[0]) =>
				broke({ transient: true, reached: true, writesIssued: 2, ...given });
			return [
				[passing({}), 'fail_group'],
				[passing({ attempts: 7 }), 'fail_group'],
				[passing({ attempts: 8 }), 'hold_dead'],
				[passing({ attempts: 9 }), 'hold_dead'],
				[passing({ attempts: 8, writesIssued: 1 }), 'hold_dead'],
				[passing({ attempts: 8, writesIssued: 0, hasPriorBatch: true }), 'hold_dead'],
				// nothing was written, or the other side knows a write it has already taken
				[passing({ attempts: 8, writesIssued: 0 }), 'fail_group'],
				[passing({ attempts: 8, repeatable: true }), 'fail_group'],
				[passing({ attempts: 7, hasPriorBatch: true, badAnswer: true }), 'fail_group']
			];
		}
		case 'receipts seen': {
			const first = { ref: 'k1', id: 'rem1', lines: 2, paid: null, of: { name: 'n1' } };
			return [
				[seen(first), 'k1: k1 rem1; k2 unseen'],
				[seen({ found: [null, [first]], next: 'c1' }), 'k1: k1 rem1; k2 unseen'],
				[seen([first, { ref: 'k2', id: 'rem2' }]), 'k1: k1 rem1; k2: k2 rem2'],
				[seen({ ref: 'k1', note: 'k1', id: 'rem1' }), 'k1: k1 rem1; k2 unseen'],
				// two records with one key prove neither, in one answer or over two, and a third changes nothing
				[seen([first, { ref: 'k1', id: 'rem2' }]), 'k1 unclear; k2 unseen'],
				[seen(first, { ref: 'k1', id: 'rem2' }), 'k1 unclear; k2 unseen'],
				[
					seen(first, { ref: 'k1', id: 'rem2' }, { ref: 'k1', id: 'rem3' }),
					'k1 unclear; k2 unseen'
				],
				// no record, or one without the key
				[
					seen(null, 'k1', 7, [], ['k1', 'rem1'], { id: 'rem1' }, { k1: 'rem1' }),
					'k1 unseen; k2 unseen'
				]
			];
		}
		case 'receipts proved':
			return [
				[proved(ACK), 'true'],
				[proved({ id: 'r1', $id: 'rem1', $receipt: 'k1' }), 'true'],
				[proved(ACK, undefined, 'rem1'), 'true'],
				[proved(ACK, undefined, 'rem2'), 'false'],
				[proved(null), 'false'],
				[proved(undefined), 'false'],
				[proved({ id: 'r1', $receipt: 'k1' }), 'false'],
				[proved({ ...ACK, $id: '' }, ['k1', '', '3']), 'false'],
				[proved({ ...ACK, id: 'r2' }), 'false'],
				[proved({ $id: 'rem1', $receipt: 'k1' }), 'false'],
				[proved({ ...ACK, failed: { message: 'no' } }), 'false'],
				[proved({ ...ACK, $receipt: 'k2' }, ['k1', 'k2', 'rem1', '3']), 'false'],
				[proved({ id: 'r1', $id: 'rem1' }), 'false'],
				[proved(ACK, null), 'false'],
				[proved(ACK, []), 'false'],
				[proved(ACK, ['k1', 'rem2', '3']), 'false'],
				[proved(ACK, ['k1', 'rem1', '2']), 'false']
			];
		case 'answers by position':
			return [
				[matched(undefined), 'none, none'],
				[matched(null), 'none, none'],
				[matched([]), 'none, none'],
				[matched([{ at: 'first' }, { at: 'second' }]), 'unnamed first, unnamed second'],
				[matched([null, { at: 'second' }]), 'none, unnamed second'],
				[matched([null, null]), 'none, none'],
				[matched([{ at: 'first' }]), 'length_mismatch'],
				[matched([null]), 'length_mismatch'],
				[matched([{ at: 'first' }, null, null]), 'length_mismatch']
			];
		case 'answers by record':
			return [
				[
					matched([
						{ id: 'r2', at: 'b' },
						{ id: 'r1', at: 'a' }
					]),
					'r1 a, r2 b'
				],
				[matched([{ id: 'r2', at: 'b' }]), 'none, r2 b'],
				[matched([null, { id: 'r1', at: 'a' }, null]), 'r1 a, none'],
				[matched([{ id: 'r1' }, { at: 'b' }]), 'missing_key_id'],
				[matched([{ id: 'r1' }, { id: 'r9' }]), 'unknown_or_duplicate_id r9'],
				[matched([{ id: 'r1' }, { id: 'r1' }]), 'unknown_or_duplicate_id r1']
			];
	}
};

let question: Question = 'retry delays of the table';

export function ask(next: Question) {
	question = next;
}

export function everyAnswerIsTheOneDue() {
	return answers(question).every(([given, due]) => given === due);
}
