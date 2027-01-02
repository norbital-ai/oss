// Direct-import formal verification of production `chat/delivery.kernel.ts`: what each decision answers, case by case.
// The answers are written from the delivery rules: a platform is told 200 only for what is kept, told to send again when it
// is not, and refused by the status it expects; a cursor moves with what was stored; a cache keeps the newest keys; a
// refusal is final and anything else is tried again after the time the provider asked for.
import {
	classifyDeliveryFailure,
	decideWebhookStep,
	dedupeDeliveryMessages,
	parseRetryAfterMs,
	planLruEviction,
	stepCursorAdvance,
	type DeliveryMessageKey,
	type WebhookStepDecision,
	type WebhookStepInput
} from './delivery.kernel.ts';

type Rule = 'none' | 'webhook' | 'dedupe' | 'cache' | 'retry_after' | 'failure' | 'cursor';

const afterStore = (
	storeOk: boolean,
	unpairedStatus: 401 | 404 | undefined,
	messageCount: number,
	reportCount: number
): WebhookStepInput => ({
	stage: 'after_store',
	storeOk,
	unpairedStatus,
	messageCount,
	reportCount
});

const WEBHOOK: readonly (readonly [WebhookStepInput, WebhookStepDecision])[] = [
	// a connected platform is heard, whatever it would answer unpaired
	[{ stage: 'ingress', connected: true, unpairedStatus: undefined }, { kind: 'continue' }],
	[{ stage: 'ingress', connected: true, unpairedStatus: 404 }, { kind: 'continue' }],
	[{ stage: 'ingress', connected: false, unpairedStatus: undefined }, { kind: 'not_connected' }],
	[
		{ stage: 'ingress', connected: false, unpairedStatus: 401 },
		{ kind: 'respond', status: 401 }
	],
	[
		{ stage: 'ingress', connected: false, unpairedStatus: 404 },
		{ kind: 'respond', status: 404 }
	],
	// a delivery nobody signed is refused, by the status its platform expects when it names one
	[
		{ stage: 'parse_error', errorKind: 'unverified' },
		{ kind: 'respond', status: 401 }
	],
	[
		{ stage: 'parse_error', errorKind: 'unverified', unverifiedStatus: 401 },
		{ kind: 'respond', status: 401 }
	],
	[
		{ stage: 'parse_error', errorKind: 'unverified', unverifiedStatus: 403 },
		{ kind: 'respond', status: 403 }
	],
	[
		{ stage: 'parse_error', errorKind: 'bad_request' },
		{ kind: 'respond', status: 400 }
	],
	[{ stage: 'parse_error', errorKind: 'other' }, { kind: 'fail' }],
	// what was not kept is asked for again
	[afterStore(false, undefined, 1, 0), { kind: 'respond', status: 500 }],
	[afterStore(false, undefined, 0, 0), { kind: 'respond', status: 500 }],
	[afterStore(false, 401, 1, 0), { kind: 'fail' }],
	[afterStore(false, 404, 0, 1), { kind: 'fail' }],
	// messages or reports are the delivery; a push with neither only says that the change log moved
	[afterStore(true, undefined, 1, 0), { kind: 'respond', status: 200 }],
	[afterStore(true, undefined, 0, 1), { kind: 'respond', status: 200 }],
	[afterStore(true, 404, 2, 3), { kind: 'respond', status: 200 }],
	[afterStore(true, undefined, 0, 0), { kind: 'catch_up' }],
	[afterStore(true, 401, 0, 0), { kind: 'catch_up' }],
	[
		{ stage: 'after_catchup', catchUpOk: true },
		{ kind: 'respond', status: 200 }
	],
	[
		{ stage: 'after_catchup', catchUpOk: false },
		{ kind: 'respond', status: 500 }
	]
];

type Sent = DeliveryMessageKey & { readonly at: number };
const sent = (at: number, id: string, version?: string | number, deleted?: boolean): Sent => ({
	at,
	id,
	version,
	deleted
});
/** A batch, and the places in it of the messages that are kept, in order. */
const BATCHES: readonly (readonly [readonly Sent[], readonly number[]])[] = [
	[[], []],
	[[sent(0, 'm1')], [0]],
	[[sent(0, 'm1'), sent(1, 'm1')], [0]],
	[
		[sent(0, 'm1'), sent(1, 'm2')],
		[0, 1]
	],
	// an edit is a version of its own, and a deletion is not the message it deletes
	[
		[sent(0, 'm1', 1), sent(1, 'm1', 2), sent(2, 'm1', 1)],
		[0, 1]
	],
	[
		[sent(0, 'm1'), sent(1, 'm1', 1)],
		[0, 1]
	],
	[
		[sent(0, 'm1'), sent(1, 'm1', undefined, true), sent(2, 'm1', undefined, true)],
		[0, 1]
	],
	[
		[sent(0, 'm1', 1, true), sent(1, 'm1', 1, false), sent(2, 'm1', 1)],
		[0, 1]
	],
	// the id and the version are told apart where they meet
	[
		[sent(0, 'm1', 11), sent(1, 'm11', 1)],
		[0, 1]
	],
	[
		[sent(0, 'm3'), sent(1, 'm1'), sent(2, 'm3'), sent(3, 'm2'), sent(4, 'm1')],
		[0, 1, 3]
	]
];

/** Keys held, whether the key is among them, the limit; then whether it is kept, whether the oldest goes, the size left. */
const CACHE: readonly (readonly [number, boolean, number, boolean, boolean, number])[] = [
	[0, false, 2, true, false, 1],
	[1, false, 2, true, false, 2],
	[2, false, 2, true, true, 2],
	[1, true, 2, true, false, 1],
	[2, true, 2, true, false, 2],
	[0, false, 1, true, false, 1],
	[1, false, 1, true, true, 1],
	[999, false, 1000, true, false, 1000],
	[1000, false, 1000, true, true, 1000],
	// more keys than the limit: the plan ends at the limit
	[3, false, 2, true, true, 2],
	[3, true, 2, true, false, 2],
	// a limit that holds nothing keeps nothing
	[0, false, 0, false, false, 0],
	[1, true, -1, false, false, 0],
	[1, false, 1.5, false, false, 0],
	[1, false, Number.NaN, false, false, 0]
];

const RETRY_AFTER: readonly (readonly [string | null | undefined, number | undefined])[] = [
	['30', 30_000],
	['1', 1_000],
	['0.5', 500],
	[' 2 ', 2_000],
	['0', undefined],
	['-1', undefined],
	['', undefined],
	['  ', undefined],
	['soon', undefined],
	['Infinity', undefined],
	['Wed, 21 Oct 2026 07:28:00 GMT', undefined],
	[null, undefined],
	[undefined, undefined]
];

/** The provider will not change its mind. */
const REFUSED: readonly number[] = [400, 401, 403, 404, 409, 410, 422, 428, 430, 499];
/** It may yet: too many requests, a fault of its own, or an answer that is not its result. */
const RETRIED: readonly number[] = [200, 302, 399, 429, 500, 502, 503, 504];
/** The delay it asked for, and the delay a retry keeps: none that is not a time to come. */
const DELAYS: readonly (readonly [number | undefined, number | undefined])[] = [
	[undefined, undefined],
	[30_000, 30_000],
	[1, 1],
	[0.5, 0.5],
	[0, undefined],
	[-1, undefined],
	[Number.NaN, undefined],
	[Number.POSITIVE_INFINITY, undefined]
];

type Cursor = string | null;
/** The cursor held, the one fetched, whether its changes were stored, whether there was a gap; then the three answers. */
const CURSOR: readonly (readonly [Cursor, string, boolean, boolean, Cursor, boolean, boolean])[] = [
	[null, 'c1', true, false, 'c1', true, false],
	['c1', 'c2', true, false, 'c2', true, false],
	['c1', 'c2', true, true, 'c2', true, true],
	// nothing new: nothing to write down, and a gap is still told
	['c1', 'c1', true, false, 'c1', false, false],
	['c1', 'c1', true, true, 'c1', false, true],
	// not stored: as if it had not been read, so the same changes come again
	[null, 'c1', false, false, null, false, false],
	['c1', 'c2', false, false, 'c1', false, false],
	['c1', 'c2', false, true, 'c1', false, false]
];

let rule: Rule = 'none';

export const readRule = (next: Exclude<Rule, 'none'>) => {
	rule = next;
};

const sameDecision = (a: WebhookStepDecision, b: WebhookStepDecision): boolean =>
	a.kind === 'respond' ? b.kind === 'respond' && a.status === b.status : a.kind === b.kind;

/** Each step of a delivery is answered as its row says, by kind and by status. */
export const everyWebhookStepHasItsAnswer = () =>
	rule !== 'webhook' ||
	WEBHOOK.every(([input, decision]) => sameDecision(decideWebhookStep(input), decision));

/** A message is kept once, at its first place; an edit and a deletion are messages of their own. */
export const aBatchKeepsEachMessageOnce = () =>
	rule !== 'dedupe' ||
	BATCHES.every(([batch, places]) => {
		const kept = dedupeDeliveryMessages(batch);
		return kept.length === places.length && kept.every((message, i) => message.at === places[i]);
	});

/** A new key is kept, and the oldest goes only when there is no room. */
export const aCacheKeepsTheNewestKeys = () =>
	rule !== 'cache' ||
	CACHE.every(([size, held, limit, admit, evict, next]) => {
		const plan = planLruEviction(size, held, limit);
		return plan.admit === admit && plan.evictOldest === evict && plan.nextSize === next;
	});

/** Seconds to come are read as milliseconds; anything else asks for no time. */
export const aRetryAfterIsReadInSeconds = () =>
	rule !== 'retry_after' ||
	RETRY_AFTER.every(([header, delay]) => parseRetryAfterMs(header) === delay);

/** A refusal is final, whatever delay comes with it; the rest is tried again after the delay asked for. */
export const aFailureIsFinalOrTriedAgainInTime = () =>
	rule !== 'failure' ||
	DELAYS.every(
		([asked, kept]) =>
			REFUSED.every((status) => {
				const failure = classifyDeliveryFailure(status, asked);
				return failure.permanent && !failure.retryable && failure.status === status;
			}) &&
			RETRIED.every((status) => {
				const failure = classifyDeliveryFailure(status, asked);
				return (
					failure.retryable &&
					!failure.permanent &&
					failure.status === status &&
					failure.retryAfterMs === kept
				);
			})
	);

/** The cursor moves with what was stored and is written down when it moved; a gap is told once its changes are kept. */
export const theCursorFollowsTheStore = () =>
	rule !== 'cursor' ||
	CURSOR.every(([held, fetched, stored, gap, next, persist, reported]) => {
		const moved = stepCursorAdvance(held, fetched, stored, gap);
		return moved.nextCursor === next && moved.persist === persist && moved.reportGap === reported;
	});
