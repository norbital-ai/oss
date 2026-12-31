// A flush of the live lane, planned by answer and not by listener. What a batch of commits asks of a read it reaches is
// told once for each answer the read's views hold, however many hold it; an answer the batch leaves as it was costs its
// views nothing; and a read is read again once for every view that waits for it. With it, what keeps a view right
// whatever order its answer and its commits arrive in: whether an answer's statements already saw a commit, and whether
// a commit reaches the lane after a later one of its record. And what a connection has heard of the lane's position, so
// that no frame only repeats one. (`hub.ts`, `flush.verify.tla.ts`, `flush.order.verify.tla.ts`.)
import type { ReadSnapshot } from '../query/snapshot.ts';

/**
 * What a batch asks of one answer: nothing, a read of the whole, or the patch its commits tell (`fetch`: the rows the
 * patch reads again first; none where their images tell them).
 */
export type Told<W> =
	| { readonly _tag: 'Nothing' }
	| { readonly _tag: 'Reread' }
	| { readonly _tag: 'Patch'; readonly fetch: readonly W[] };

/** One flush's work, by read and by answer: never by view, but for the views it names. */
export type FlushPlan<R, A, V, W, P> = {
	/** The answers the batch patches, each once, with the views holding it. */
	readonly patches: readonly {
		readonly read: R;
		readonly answer: A;
		readonly views: ReadonlySet<V>;
		readonly told: P;
	}[];
	/**
	 * The reads read again whole, each once, with the views that take the answer: those of an answer only a read tells,
	 * and those holding none yet.
	 */
	readonly rereads: readonly { readonly read: R; readonly views: readonly V[] }[];
	/** The rows read again for the patches, each once by its key, under the first read that asks for it. */
	readonly fetches: ReadonlyMap<string, { readonly want: W; readonly read: R }>;
};

/**
 * Plans a flush over the reads its batch reaches. `tell` is asked once for each answer; an answer it says nothing of
 * enters the plan nowhere, so its views are never visited.
 */
export function planFlush<R, A, V, W, T extends Told<W>>(
	reached: Iterable<R>,
	of: {
		/** The distinct answers a read's views hold, each with the views holding it. */
		readonly answers: (read: R) => Iterable<readonly [A, ReadonlySet<V>]>;
		/** Its views that hold no answer yet. */
		readonly unanswered: (read: R) => Iterable<V>;
		readonly tell: (read: R, answer: A) => T;
		readonly key: (want: W) => string;
	}
): FlushPlan<R, A, V, W, Extract<T, { readonly _tag: 'Patch' }>> {
	const patches: {
		read: R;
		answer: A;
		views: ReadonlySet<V>;
		told: Extract<T, { readonly _tag: 'Patch' }>;
	}[] = [];
	const rereads: { read: R; views: V[] }[] = [];
	const fetches = new Map<string, { want: W; read: R }>();
	const isPatch = (told: T): told is Extract<T, { readonly _tag: 'Patch' }> =>
		told._tag === 'Patch';
	for (const read of reached) {
		const again = [...of.unanswered(read)];
		for (const [answer, views] of of.answers(read)) {
			const told = of.tell(read, answer);
			if (told._tag === 'Reread') again.push(...views);
			else if (isPatch(told)) {
				patches.push({ read, answer, views, told });
				for (const want of told.fetch) {
					const key = of.key(want);
					if (!fetches.has(key)) fetches.set(key, { want, read });
				}
			}
		}
		if (again.length > 0) rereads.push({ read, views: again });
	}
	return { patches, rereads, fetches };
}

/** Captures are committed transactions; visibility means the answer's statements already included their effects. */
export function visibleIn(transaction: string, snapshot: ReadSnapshot): boolean {
	const xid = BigInt(transaction);
	return (
		xid < snapshot.minimum || (xid < snapshot.maximum && !snapshot.active.includes(`,${xid},`))
	);
}

/** The latest commit the lane has taken of each record it took one of lately, by its place among the record's commits. */
/**
 * What the lane remembers of the commits it took: each record's latest, with the lane position it was taken at, and
 * the position at which it last dropped, for room, a record taken within `span` positions (`takenLate`).
 */
export type Taken = {
	readonly records: Map<string, { readonly place: number; readonly at: number }>;
	dropped: number | undefined;
};
/**
 * Takes a capture of `record` into the lane at position `at` and tells whether it comes late: after a later commit of
 * the same record. Its images are then older than what the lane has already told, and patch nothing: the views it
 * reaches are read again. A commit's place is the revision it left, a delete after the write whose revision it carries.
 * The lane holds `room` records. Commits are published moments after they land, a few positions apart at most (`span`):
 * a record dropped longer after it was taken is safely forgotten. One dropped sooner (an act of more rows than there is
 * room for) may still be followed by an earlier commit, so for `span` positions every capture of a record the lane does
 * not hold is taken as late.
 */
export function takenLate(
	taken: Taken,
	record: string,
	op: 'create' | 'update' | 'delete',
	revision: number,
	at: number,
	bounds: { readonly room: number; readonly span: number }
): boolean {
	const place = revision * 2 + (op === 'delete' ? 1 : 0),
		latest = taken.records.get(record);
	const late =
		latest === undefined
			? taken.dropped !== undefined && at - taken.dropped <= bounds.span
			: place < latest.place;
	taken.records.delete(record);
	taken.records.set(record, {
		place: latest === undefined ? place : Math.max(place, latest.place),
		at
	});
	if (taken.records.size > bounds.room)
		for (const [oldest, was] of taken.records) {
			taken.records.delete(oldest);
			if (at - was.at <= bounds.span) taken.dropped = at;
			break;
		}
	return late;
}

/** The lane position a connection has heard once a frame carrying `v` is on its way to it. */
export const heardAt = (told: number, v: number): number => Math.max(told, v);
/** Whether a position must still be said to a connection by itself: no frame of its own has carried it. */
export const unheard = (told: number, position: number): boolean => told < position;
