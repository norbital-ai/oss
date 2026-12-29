// Pure zero-dependency chat delivery kernel: batch message deduplication, bounded LRU eviction,
// HTTP retry/backoff classification, durable cursor advancement, and store-before-ack webhook state machine.
// Directly imported by `chat/adapter.ts`, `errors.ts`, and `chat/delivery.verify.tla.ts`.

export type DeliveryMessageKey = Readonly<{
	readonly id: string;
	readonly version?: string | number | undefined;
	readonly deleted?: boolean | undefined;
}>;

export type LruEvictionPlan = Readonly<{
	readonly admit: boolean;
	readonly evictOldest: boolean;
	readonly nextSize: number;
}>;

export type DeliveryFailureClass =
	| Readonly<{ readonly retryable: false; readonly permanent: true; readonly status: number }>
	| Readonly<{
			readonly retryable: true;
			readonly permanent: false;
			readonly status: number;
			readonly retryAfterMs: number | undefined;
	  }>;

export type CursorAdvanceOutcome = Readonly<{
	readonly nextCursor: string | null;
	readonly persist: boolean;
	readonly reportGap: boolean;
}>;

export type WebhookStepInput =
	| Readonly<{
			readonly stage: 'ingress';
			readonly connected: boolean;
			readonly unpairedStatus: 401 | 404 | undefined;
	  }>
	| Readonly<{
			readonly stage: 'parse_error';
			readonly errorKind: 'unverified' | 'bad_request' | 'other';
			readonly unverifiedStatus?: 401 | 403 | undefined;
	  }>
	| Readonly<{
			readonly stage: 'after_store';
			readonly storeOk: boolean;
			readonly unpairedStatus: 401 | 404 | undefined;
			readonly messageCount: number;
			readonly reportCount: number;
	  }>
	| Readonly<{
			readonly stage: 'after_catchup';
			readonly catchUpOk: boolean;
	  }>;

export type WebhookStepDecision =
	| Readonly<{ readonly kind: 'continue' }>
	| Readonly<{ readonly kind: 'not_connected' }>
	| Readonly<{ readonly kind: 'catch_up' }>
	| Readonly<{ readonly kind: 'fail' }>
	| Readonly<{ readonly kind: 'respond'; readonly status: 200 | 400 | 401 | 403 | 404 | 500 }>;

/** Deduplicates identical `(id, version, deleted)` entries within a single delivery batch while preserving order. */
export const dedupeDeliveryMessages = <T extends DeliveryMessageKey>(
	messages: readonly T[]
): readonly T[] => {
	if (messages.length <= 1) return messages;
	const seen = new Set<string>();
	const out: T[] = [];
	for (const message of messages) {
		const key = `${message.id}\0${message.version ?? ''}\0${message.deleted === true ? '1' : '0'}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(message);
	}
	return out;
};

/** Computes O(1) bounded LRU admission and oldest-key eviction for per-thread adapter caches. */
export const planLruEviction = (
	currentSize: number,
	hasKey: boolean,
	limit: number
): LruEvictionPlan => {
	if (!Number.isInteger(limit) || limit <= 0) {
		return { admit: false, evictOldest: false, nextSize: 0 };
	}
	const safeSize = currentSize >= 0 ? currentSize : 0;
	if (hasKey) {
		return { admit: true, evictOldest: false, nextSize: Math.min(safeSize, limit) };
	}
	if (safeSize >= limit) {
		return { admit: true, evictOldest: true, nextSize: limit };
	}
	return { admit: true, evictOldest: false, nextSize: safeSize + 1 };
};

/** Parses a numeric `Retry-After` header in seconds into milliseconds; non-positive or non-numeric returns `undefined`. */
export const parseRetryAfterMs = (header: string | null | undefined): number | undefined => {
	if (header === null || header === undefined || header.trim() === '') return undefined;
	const seconds = Number(header);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
};

/** Classifies a provider HTTP status: 4xx other than 429 is permanent; 429 and all other statuses are retryable. */
export const classifyDeliveryFailure = (
	status: number,
	retryAfterMs?: number
): DeliveryFailureClass => {
	if (status >= 400 && status < 500 && status !== 429) {
		return { retryable: false, permanent: true, status };
	}
	const delay =
		retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
			? retryAfterMs
			: undefined;
	return { retryable: true, permanent: false, status, retryAfterMs: delay };
};

/** Advances a change-log cursor strictly after durable storage succeeds; failed stores retain the previous cursor. */
export const stepCursorAdvance = (
	currentCursor: string | null,
	fetchedCursor: string,
	storedOk: boolean,
	gap: boolean
): CursorAdvanceOutcome => {
	if (!storedOk) {
		return { nextCursor: currentCursor, persist: false, reportGap: false };
	}
	return {
		nextCursor: fetchedCursor,
		persist: fetchedCursor !== currentCursor,
		reportGap: gap
	};
};

/** Pure store-before-acknowledge webhook decision table shared by every chat platform adapter. */
export const decideWebhookStep = (input: WebhookStepInput): WebhookStepDecision => {
	switch (input.stage) {
		case 'ingress':
			if (!input.connected) {
				return input.unpairedStatus !== undefined
					? { kind: 'respond', status: input.unpairedStatus }
					: { kind: 'not_connected' };
			}
			return { kind: 'continue' };
		case 'parse_error':
			if (input.errorKind === 'unverified') {
				return { kind: 'respond', status: input.unverifiedStatus ?? 401 };
			}
			if (input.errorKind === 'bad_request') {
				return { kind: 'respond', status: 400 };
			}
			return { kind: 'fail' };
		case 'after_store':
			if (!input.storeOk) {
				return input.unpairedStatus === undefined
					? { kind: 'respond', status: 500 }
					: { kind: 'fail' };
			}
			if (input.messageCount === 0 && input.reportCount === 0) {
				return { kind: 'catch_up' };
			}
			return { kind: 'respond', status: 200 };
		case 'after_catchup':
			return input.catchUpOk ? { kind: 'respond', status: 200 } : { kind: 'respond', status: 500 };
	}
};
