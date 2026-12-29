// Pure zero-dependency sync outbox lease, backoff, admission, failure-split, receipt-dedup & batch-ack kernel
// (`write.ts`, `../queue.ts`, and `outbox.verify.tla.ts`).
import type { Json } from '../../decl/values.ts';

export const SYNC_MAX_ATTEMPTS = 8;
export const SYNC_BACKOFF_MS: readonly number[] = [60_000, 300_000, 900_000, 1_800_000, 3_600_000];
const SYNC_BACKOFF_CAP_MS = 3_600_000;

/** Computes the exact epoch-ms deadline of a lease starting at `claimedAtMs`. */
export function computeLeaseExpiryMs(claimedAtMs: number, leaseMs: number): number {
	return claimedAtMs + leaseMs;
}

/** Computes bounded exponential or table-driven retry delay (clamped at `cap` before applying `jitter`). */
export function computeRetryDelay(
	attempt: number,
	base: number | readonly number[],
	cap: number,
	jitter: number = 1
): number {
	const raw =
		typeof base === 'number'
			? base * 2 ** (attempt - 1)
			: (base[Math.min(Math.max(0, attempt - 1), base.length - 1)] ?? cap);
	return Math.min(raw, cap) * jitter;
}

export type AdmissionState = Readonly<{
	readonly active: boolean;
	readonly connected: boolean | null;
	readonly superseded: boolean;
}>;

export type AdmissionAction =
	'drop_claim' | 'skip_superseded' | 'dead_changed_destination' | 'send' | 'wait_paused';

/**
 * Classifies one held outbox claim before provider I/O:
 * lost/expired lease -> `drop_claim`; superseded by a newer ack -> `skip_superseded`;
 * destination configuration drifted -> `dead_changed_destination`; inactive -> `wait_paused`; else `send`.
 */
export function decideAdmissionAction(state: AdmissionState | undefined): AdmissionAction {
	if (state === undefined || !state.active) return 'drop_claim';
	if (state.superseded) return 'skip_superseded';
	if (state.connected === false) return 'dead_changed_destination';
	if (state.connected) return 'send';
	return 'wait_paused';
}

/**
 * Decides transient failure settlement: non-SQL drivers move to `dead` at `attempts >= maxAttempts`;
 * otherwise re-queues with backoff respecting `retryAfterMs`.
 */
export function decideTransientFailure(input: {
	readonly isSqlServer: boolean;
	readonly attempts: number;
	readonly maxAttempts: number;
	readonly nowMs: number;
	readonly retryAfterMs: number;
	readonly jitter: number;
}): { readonly status: 'dead' } | { readonly status: 'queued'; readonly nextAttemptAtMs: number } {
	if (!input.isSqlServer && input.attempts >= input.maxAttempts) {
		return { status: 'dead' };
	}
	const delay = computeRetryDelay(
		input.isSqlServer ? 1 : input.attempts,
		SYNC_BACKOFF_MS,
		SYNC_BACKOFF_CAP_MS,
		input.jitter
	);
	return {
		status: 'queued',
		nextAttemptAtMs: Math.max(input.nowMs + delay, input.retryAfterMs)
	};
}

/**
 * Whether a provider refusal rolls back the local row:
 * `preserveLocal` rows never roll back; SQL Server preserves local writes except previously-acked deletes.
 */
export function shouldRollbackOnRefusal(input: {
	readonly preserveLocal: boolean;
	readonly isSqlServer: boolean;
	readonly op: 'create' | 'update' | 'delete';
	readonly ackedRevision: number | null;
}): boolean {
	return (
		!input.preserveLocal &&
		(!input.isSqlServer || (input.op === 'delete' && input.ackedRevision !== null))
	);
}

/**
 * Decides recovery after a batch execution error:
 * - `split_half` ONLY when CPU budget overran before any non-GET request left the host (`!reached && !hasPriorBatch && batchSize > 1`).
 * - `hold_dead` when earlier writes may have landed or the outcome is ambiguous (`writesIssued > 0 || hasPriorBatch`).
 * - `fail_group` otherwise.
 */
export function decideBatchFailureAction(input: {
	readonly overran: boolean;
	readonly reached: boolean;
	readonly hasPriorBatch: boolean;
	readonly batchSize: number;
	readonly writesIssued: number;
	readonly transient: boolean;
	readonly repeatable: boolean;
	readonly attempts: number;
	readonly maxAttempts: number;
	readonly badAnswer: boolean;
}): 'split_half' | 'hold_dead' | 'fail_group' {
	if (
		input.overran &&
		!input.reached &&
		input.writesIssued === 0 &&
		!input.hasPriorBatch &&
		input.batchSize > 1
	) {
		return 'split_half';
	}
	if (input.writesIssued > 0 || input.hasPriorBatch) {
		const mustHold = input.transient
			? !input.repeatable && input.attempts >= input.maxAttempts
			: input.writesIssued > 1 || input.hasPriorBatch || input.overran || input.badAnswer;
		if (mustHold) return 'hold_dead';
	}
	return 'fail_group';
}

/**
 * Observes authoritative GET payloads for reconcile receipt keys.
 * A key observed on a single provider object records that object's string tokens as proof;
 * a key repeated across two distinct provider objects clears the proof set so reconciliation refuses ambiguity.
 */
export function observeReceipts(value: Json, receipts: Map<string, Set<string> | null>): void {
	const stack: Json[] = [value];
	while (stack.length > 0) {
		const item = stack.pop();
		if (item === undefined || item === null || typeof item !== 'object') continue;
		const fields = Object.values(item);
		for (const field of fields) {
			if (field !== null && typeof field === 'object') stack.push(field);
		}
		if (Array.isArray(item)) continue;
		const strings = fields.filter((field): field is string => typeof field === 'string');
		if (!strings.some((field) => receipts.has(field))) continue;
		const proof = new Set(strings);
		for (const field of proof) {
			const prior = receipts.get(field);
			if (prior === null) receipts.set(field, proof);
			else prior?.clear();
		}
	}
}

export type ReconcileAckLike = Readonly<{
	readonly id?: string | undefined;
	readonly $id?: string | undefined;
	readonly $version?: string | undefined;
	readonly $receipt?: string | undefined;
	readonly failed?: unknown;
}>;

/** Verifies that a read-only reconciliation ack is unambiguously backed by an observed GET receipt proof. */
export function verifyReconcileReceipt(input: {
	readonly key: string;
	readonly existingRemoteId: string | null;
	readonly recordId: string;
	readonly ack: ReconcileAckLike | null | undefined;
	readonly proof: ReadonlySet<string> | null | undefined;
}): boolean {
	const { ack, proof } = input;
	if (ack === null || ack === undefined || !ack.$id) return false;
	if (ack.id !== input.recordId) return false;
	if (ack.failed !== undefined) return false;
	if (ack.$receipt !== input.key) return false;
	if (input.existingRemoteId !== null && ack.$id !== input.existingRemoteId) return false;
	if (proof === null || proof === undefined || !proof.has(ack.$id)) return false;
	if (ack.$version !== undefined && !proof.has(ack.$version)) return false;
	return true;
}

/** Maps positional or record-id-keyed batch acknowledgements, rejecting length mismatches, missing keys, and duplicates. */
export function matchBatchAcks<AckItem extends { readonly id?: string | undefined }>(
	recordIds: readonly string[],
	acks: readonly (AckItem | null)[] | null | undefined
):
	| { readonly ok: true; readonly matched: readonly (AckItem | null)[] }
	| { readonly ok: false; readonly reason: 'length_mismatch' }
	| { readonly ok: false; readonly reason: 'missing_key_id' }
	| { readonly ok: false; readonly reason: 'unknown_or_duplicate_id'; readonly id: string } {
	if (acks === null || acks === undefined || acks.length === 0) {
		return { ok: true, matched: recordIds.map(() => null) };
	}
	if (!acks.some((ack) => ack?.id !== undefined)) {
		if (acks.length === recordIds.length) return { ok: true, matched: acks };
		return { ok: false, reason: 'length_mismatch' };
	}
	const remaining = new Set(recordIds);
	const byRecord = new Map<string, AckItem>();
	for (const ack of acks) {
		if (ack === null) continue;
		if (ack.id === undefined) return { ok: false, reason: 'missing_key_id' };
		if (!remaining.delete(ack.id)) {
			return { ok: false, reason: 'unknown_or_duplicate_id', id: ack.id };
		}
		byRecord.set(ack.id, ack);
	}
	return { ok: true, matched: recordIds.map((id) => byRecord.get(id) ?? null) };
}
