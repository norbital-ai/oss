// Pure zero-runtime-dep in-memory fixed-window rate limiter kernel (`rate.ts` and `rate-windows.verify.tla.ts`).

/** One bucket an attempt charges: `rule` names the limit (`act`, `session.send_code`, …), `bucket` whom it counts. */
export type Charge = { rule: string; bucket: string; limit: number; windowMs: number };

/** Verdict returned by `RateWindows.charge`. */
export type RateVerdict = { ok: true } | { ok: false; retryAfter: number };

/** One persisted open window row loaded into `RateWindows`. */
export type OpenWindowRow = {
	readonly rule: string;
	readonly bucket: string;
	readonly start: number;
	readonly n: number;
};

export const windowStart = (nowMs: number, windowMs: number): number => nowMs - (nowMs % windowMs);

/**
 * A bucket's key within its window: a 53-bit hash (cyrb53) of `rule` and `bucket`, so a bucket costs one number however
 * long its names.
 */
const bucketId = (rule: string, bucket: string): number => {
	let h1 = 0xdeadbeef,
		h2 = 0x41c6ce57;
	const mix = (c: number) => {
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	};
	for (let i = 0; i < rule.length; i++) mix(rule.charCodeAt(i));
	mix(0);
	for (let i = 0; i < bucket.length; i++) mix(bucket.charCodeAt(i));
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return 4294967296 * (2097151 & h2) + (h1 >>> 0);
};

/** Seconds until the last of these windows resets: a persisted refusal's `Retry-After`. */
export const resetAfter = (charges: readonly Charge[], nowMs: number): number =>
	Math.max(
		1,
		...charges.map((c) => Math.ceil((windowStart(nowMs, c.windowMs) + c.windowMs - nowMs) / 1000))
	);

const DAY = 86_400_000;

/**
 * One tenant's open windows in one process, at most `max` buckets. When full, every expired group is dropped first,
 * then the oldest buckets until at most half remain, keeping memory strictly bounded (`size <= max`).
 */
export class RateWindows {
	private readonly windows = new Map<number, { end: number; counts: Map<number, number> }>();
	private count = 0;
	private readonly max: number;
	constructor(max = 10_000) {
		this.max = max;
	}
	get size(): number {
		return this.count;
	}
	private add(start: number, end: number, k: number, n: number, nowMs: number): number {
		let window = this.windows.get(start);
		const prior = window?.counts.get(k);
		if (prior === undefined) {
			if (this.count >= this.max) {
				this.evict(nowMs);
				window = this.windows.get(start);
			}
			this.count += 1;
		}
		if (window === undefined) {
			window = { end, counts: new Map() };
			this.windows.set(start, window);
		} else if (end > window.end) window.end = end;
		const next = (prior ?? 0) + n;
		window.counts.set(k, next);
		return next;
	}
	/** Increments every bucket, then refuses if any is over: refusals count. */
	charge(charges: readonly Charge[], nowMs: number): RateVerdict {
		let retryAfter = 0;
		for (const c of charges) {
			const start = windowStart(nowMs, c.windowMs),
				end = start + c.windowMs;
			if (this.add(start, end, bucketId(c.rule, c.bucket), 1, nowMs) > c.limit)
				retryAfter = Math.max(retryAfter, Math.ceil((end - nowMs) / 1000));
		}
		return retryAfter > 0 ? { ok: false, retryAfter } : { ok: true };
	}
	private evict(nowMs: number): void {
		for (const [start, window] of this.windows)
			if (window.end <= nowMs) {
				this.count -= window.counts.size;
				this.windows.delete(start);
			}
		for (const [start, { counts }] of [...this.windows].sort(([a], [b]) => a - b)) {
			for (const k of counts.keys()) {
				if (this.count <= this.max / 2) return;
				counts.delete(k);
				this.count -= 1;
			}
			this.windows.delete(start);
		}
	}
	/** At activation: persisted counts of open windows (`OPEN_WINDOWS_SQL`). */
	load(rows: readonly OpenWindowRow[], nowMs: number): void {
		for (const r of rows) {
			if (this.count >= this.max) return;
			const k = bucketId(r.rule, r.bucket),
				prior = this.windows.get(r.start)?.counts.get(k) ?? 0;
			if (r.n > prior) this.add(r.start, r.start + DAY, k, r.n - prior, nowMs);
		}
	}
}
