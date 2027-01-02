// Pure zero-runtime-dep in-memory fixed-window rate limiter kernel (`rate.ts` and `rate-windows.verify.tla.ts`).

/** One bucket an attempt charges: `rule` names the limit (`act`, `session.send_code`, …), `bucket` whom it counts. */
export type Charge = { rule: string; bucket: string; limit: number; windowMs: number };

/** Verdict returned by `RateWindows.charge`. */
export type RateVerdict = { ok: true } | { ok: false; retryAfter: number };

/** One persisted open window row loaded into `RateWindows`; `end` is the instant its window ends. */
export type OpenWindowRow = {
	readonly rule: string;
	readonly bucket: string;
	readonly end: number;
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

/** How many buckets a workspace's memory holds: the five default limits of 10,000 people at once, some 4 MiB. */
export const MAX_BUCKETS = 50_000;

/** The buckets whose windows end at one instant. `oldest` stays at the first: a new iterator walks every place emptied since. */
type Group = { readonly counts: Map<number, number>; readonly oldest: MapIterator<number> };

/**
 * One tenant's open windows in one process, at most `max` buckets. A full memory drops the windows that ended. Only when
 * every bucket is still open does one go for each new one, and then of those that end soonest: it forgets the least, a
 * minute limit before an hour limit. A new bucket that would end before all of them is judged as its window's first
 * request and not kept: refusing it instead would let whoever fills the memory lock everybody else out.
 */
export class RateWindows {
	/** By the instant their windows end: one group a window length, and those that ended since the memory was last full. */
	private readonly groups = new Map<number, Group>();
	private count = 0;
	private readonly max: number;
	constructor(max = MAX_BUCKETS) {
		this.max = max;
	}
	get size(): number {
		return this.count;
	}
	private add(end: number, k: number, n: number, nowMs: number): number {
		let group = this.groups.get(end);
		const prior = group?.counts.get(k);
		if (prior === undefined) {
			if (this.count >= this.max) {
				if (!this.makeRoom(end, nowMs)) return n;
				group = this.groups.get(end);
			}
			this.count += 1;
		}
		if (group === undefined) {
			const counts = new Map<number, number>();
			group = { counts, oldest: counts.keys() };
			this.groups.set(end, group);
		}
		const next = (prior ?? 0) + n;
		group.counts.set(k, next);
		return next;
	}
	/** Increments every bucket, then refuses if any is over: refusals count. */
	charge(charges: readonly Charge[], nowMs: number): RateVerdict {
		let retryAfter = 0;
		for (const c of charges) {
			const end = windowStart(nowMs, c.windowMs) + c.windowMs;
			if (this.add(end, bucketId(c.rule, c.bucket), 1, nowMs) > c.limit)
				retryAfter = Math.max(retryAfter, Math.ceil((end - nowMs) / 1000));
		}
		return retryAfter > 0 ? { ok: false, retryAfter } : { ok: true };
	}
	/** Makes a full memory's place for a bucket that ends at `end`; false when everything it holds ends later. */
	private makeRoom(end: number, nowMs: number): boolean {
		let soonest = end;
		for (const [ends, { counts }] of this.groups)
			if (ends <= nowMs) {
				this.count -= counts.size;
				this.groups.delete(ends);
			} else if (ends < soonest) soonest = ends;
		if (this.count < this.max) return true;
		const group = this.groups.get(soonest);
		if (group === undefined) return false;
		const first = group.oldest.next();
		if (first.done === true) return false;
		group.counts.delete(first.value);
		if (group.counts.size === 0) this.groups.delete(soonest);
		this.count -= 1;
		return true;
	}
	/** At activation: persisted counts of open windows (`OPEN_WINDOWS_SQL`). */
	load(rows: readonly OpenWindowRow[], nowMs: number): void {
		for (const r of rows) {
			if (this.count >= this.max) return;
			const k = bucketId(r.rule, r.bucket),
				prior = this.groups.get(r.end)?.counts.get(k) ?? 0;
			if (r.n > prior) this.add(r.end, k, r.n - prior, nowMs);
		}
	}
}
