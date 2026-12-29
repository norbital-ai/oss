// Direct-import formal verification of production `rate-windows.kernel.ts`.
// Replays bounded charge/tick traces through the real `RateWindows` class to prove memory bound (`size <= max`),
// exact expired-first + FIFO half-drop eviction enforcement (zero skipped full-cache checks), and `retryAfter >= 1`.
import { RateWindows, resetAfter, windowStart, type Charge } from './rate-windows.kernel.ts';

type Bucket = 'a' | 'b' | 'c';
type Step = { readonly bucket: Bucket; readonly now: 0 | 60000 };

const MAX_BUCKETS = 2;
const LIMIT = 2;
const WINDOW_MS = 60_000;

let nowMs: 0 | 60000 = 0;
let trace: Step[] = [];

const replay = () => {
	const rw = new RateWindows(MAX_BUCKETS);
	let sizeAlwaysBounded = true;
	let retryAfterValid = true;
	let limitEnforced = true;

	// Exact shadow of open windows (`win -> Map<bucket, count>`) matching `RateWindows` expired-first + half-drop eviction.
	const windows = new Map<number, Map<Bucket, number>>();
	let shadowSize = 0;

	for (const step of trace) {
		const charge: Charge = { rule: 'act', bucket: step.bucket, limit: LIMIT, windowMs: WINDOW_MS };
		const win = windowStart(step.now, WINDOW_MS);
		const prior = windows.get(win)?.get(step.bucket);

		if (prior === undefined) {
			if (shadowSize >= MAX_BUCKETS) {
				// Drop expired windows first
				for (const [w, map] of [...windows]) {
					if (w + WINDOW_MS <= step.now) {
						shadowSize -= map.size;
						windows.delete(w);
					}
				}
				// Drop oldest buckets until <= max/2
				for (const [w, map] of [...windows].sort(([a], [b]) => a - b)) {
					for (const b of [...map.keys()]) {
						if (shadowSize <= MAX_BUCKETS / 2) break;
						map.delete(b);
						shadowSize -= 1;
					}
					if (map.size === 0) windows.delete(w);
					if (shadowSize <= MAX_BUCKETS / 2) break;
				}
			}
			shadowSize += 1;
		}
		let map = windows.get(win);
		if (map === undefined) {
			map = new Map();
			windows.set(win, map);
		}
		const expectedCount = (map.get(step.bucket) ?? 0) + 1;
		map.set(step.bucket, expectedCount);

		const res = rw.charge([charge], step.now);
		if (rw.size > MAX_BUCKETS || rw.size !== shadowSize) sizeAlwaysBounded = false;
		const shouldRefuse = expectedCount > LIMIT;
		if (res.ok === shouldRefuse) limitEnforced = false;
		if (!res.ok) {
			if (res.retryAfter < 1) retryAfterValid = false;
			if (resetAfter([charge], step.now) < 1) retryAfterValid = false;
		}
	}
	return { sizeAlwaysBounded, retryAfterValid, limitEnforced };
};

export function chargeBucket(bucket: Bucket) {
	if (trace.length >= 5) return;
	trace = [...trace, { bucket, now: nowMs }];
}

export function advanceClock() {
	if (nowMs === 0) nowMs = 60000;
}

export function memoryStrictlyBounded() {
	return replay().sizeAlwaysBounded;
}

export function refusalHasPositiveRetryAfter() {
	return replay().retryAfterValid;
}

export function rateLimitAndEvictionExact() {
	return replay().limitEnforced;
}
