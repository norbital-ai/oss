// Direct-import formal verification of production `chat/delivery.kernel.ts`.
// Exhaustively proves store-before-acknowledge webhook safety, cursor durability (never advancing on failed store),
// pairing cursor reset, batch message deduplication, bounded O(1) LRU eviction, and HTTP retry classification.
import {
	classifyDeliveryFailure,
	decideWebhookStep,
	dedupeDeliveryMessages,
	parseRetryAfterMs,
	planLruEviction,
	stepCursorAdvance
} from './delivery.kernel.ts';

type Cursor = null | 'c1' | 'c2';
type CacheKey = 'k1' | 'k2' | 'k3';
type WebhookCase =
	| 'msg_ok'
	| 'msg_store_fail'
	| 'push_catchup_ok'
	| 'push_catchup_fail'
	| 'unverified'
	| 'bad_request'
	| 'unpaired_401';
type FailureCase = '400' | '401' | '404' | '429_30s' | '500_0s' | '503_bad';

const LRU_LIMIT = 2;

let connected = false;
let cursor: Cursor = null;
let persistedCursor: Cursor = null;
let lruKeys: readonly CacheKey[] = [];
let ackedWithoutStore = false;
let cursorAdvancedWithoutStore = false;
let duplicateEmitted = false;
let retryMisclassified = false;

export const pairConnection = () => {
	connected = true;
	cursor = null;
	persistedCursor = null;
};

export const unpairConnection = () => {
	connected = false;
};

export const deliverWebhook = (scenario: WebhookCase) => {
	const unpairedStatus = scenario === 'unpaired_401' ? (401 as const) : undefined;
	const ingress = decideWebhookStep({ stage: 'ingress', connected, unpairedStatus });
	if (ingress.kind !== 'continue') return;

	if (scenario === 'unverified' || scenario === 'bad_request') {
		const errRes = decideWebhookStep({
			stage: 'parse_error',
			errorKind: scenario,
			unverifiedStatus: 403
		});
		if (errRes.kind === 'respond' && errRes.status === 200) ackedWithoutStore = true;
		return;
	}

	const hasMessages = scenario === 'msg_ok' || scenario === 'msg_store_fail';
	const storeOk = scenario !== 'msg_store_fail';
	const catchUpOk = scenario !== 'push_catchup_fail';
	const batch = hasMessages
		? [
				{ id: 'm1', version: 1, deleted: false },
				{ id: 'm1', version: 1, deleted: false },
				{ id: 'm2', version: 1, deleted: false }
			]
		: [];
	const deduped = dedupeDeliveryMessages(batch);
	if (hasMessages && deduped.length !== 2) duplicateEmitted = true;

	const afterStore = decideWebhookStep({
		stage: 'after_store',
		storeOk,
		unpairedStatus,
		messageCount: deduped.length,
		reportCount: 0
	});
	if (!storeOk && afterStore.kind === 'respond' && afterStore.status === 200) {
		ackedWithoutStore = true;
	}
	if (afterStore.kind === 'catch_up') {
		const nextTarget: 'c1' | 'c2' = cursor === null ? 'c1' : 'c2';
		const adv = stepCursorAdvance(cursor, nextTarget, catchUpOk, false);
		if (!catchUpOk && (adv.persist || adv.nextCursor !== cursor)) {
			cursorAdvancedWithoutStore = true;
		}
		if (adv.persist) {
			persistedCursor = adv.nextCursor === 'c1' ? 'c1' : adv.nextCursor === 'c2' ? 'c2' : null;
		}
		cursor = adv.nextCursor === 'c1' ? 'c1' : adv.nextCursor === 'c2' ? 'c2' : null;
		const afterCatchUp = decideWebhookStep({ stage: 'after_catchup', catchUpOk });
		if (!catchUpOk && afterCatchUp.kind === 'respond' && afterCatchUp.status === 200) {
			ackedWithoutStore = true;
		}
	}
};

export const touchLru = (key: CacheKey) => {
	const hasKey = lruKeys.includes(key);
	const plan = planLruEviction(lruKeys.length, hasKey, LRU_LIMIT);
	if (!plan.admit) return;
	const without = lruKeys.filter((k) => k !== key);
	const next = [...without, key];
	lruKeys = plan.evictOldest ? next.slice(1) : next;
};

export const checkFailureClass = (scenario: FailureCase) => {
	const status =
		scenario === '400'
			? 400
			: scenario === '401'
				? 401
				: scenario === '404'
					? 404
					: scenario === '429_30s'
						? 429
						: scenario === '500_0s'
							? 500
							: 503;
	const header =
		scenario === '429_30s'
			? '30'
			: scenario === '500_0s'
				? '0'
				: scenario === '503_bad'
					? 'bad'
					: null;
	const parsed = parseRetryAfterMs(header);
	if (scenario === '429_30s' && parsed !== 30_000) retryMisclassified = true;
	if (scenario !== '429_30s' && parsed !== undefined) retryMisclassified = true;
	const cls = classifyDeliveryFailure(status, parsed);
	const expectedPermanent = status === 400 || status === 401 || status === 404;
	if (cls.permanent !== expectedPermanent || cls.retryable === expectedPermanent) {
		retryMisclassified = true;
	}
};

/** Webhooks never acknowledge 200 unless durable store and catch-up succeeded; cursors never advance ahead of store. */
export const storeBeforeAckAndDurableCursor = () =>
	!ackedWithoutStore &&
	!cursorAdvancedWithoutStore &&
	!duplicateEmitted &&
	cursor === persistedCursor;

/** Per-thread LRU cache never exceeds its capacity and never holds duplicate keys. */
export const lruStrictlyBoundedAndUnique = () =>
	lruKeys.length <= LRU_LIMIT && new Set(lruKeys).size === lruKeys.length;

/** Retry classification and Retry-After parsing stay sound across permanent 4xx, 429, and 5xx errors. */
export const retryAndBackoffClassificationSound = () =>
	!retryMisclassified && (connected || cursor === persistedCursor);
