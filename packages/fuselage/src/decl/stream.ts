// Host-driven durable streams: one bounded pipeline (`source -> .batch -> .map/.filter/.flatMap -> sink`) shared by
// remote syncs, file syncs, automations, effects and tools. The host buffers outputs in bounded 1,000-row commits and
// checkpoints keyset cursors across runs so 100k+ record workloads run at flat isolate RAM and resume cleanly on crash.
import type { Effect } from 'effect';
import type { ActConflict, ActRefused, ReadFailed } from './errors.ts';
import type { ActUnknown } from './errors/act.ts';
import type { BodyError, Eff } from './ctx.ts';
import type { Json } from './values.ts';
import type { Health } from './runtime/sync.ts';

/** One page yielded by a `ctx.paginate(cursor, fetch)` generator. */
export type PaginatePage<A> = {
	readonly rows: readonly A[];
	readonly next?: Json;
	readonly more?: boolean;
	readonly snapshot?: 'begin' | 'end';
	readonly retained?: false;
	readonly health?: Health;
};

/** Result returned by `stream.act(action)` after draining all bounded batches. */
export type StreamActResult = {
	readonly processed: number;
	readonly batches: number;
};

/** Durable checkpoint envelope carried across continuations and retries. */
export type StreamCheckpoint = {
	readonly done: readonly string[];
	readonly checkpoints: { readonly [key: string]: Json };
};

/**
 * A lazy, host-buffered, durably checkpointed data stream (`source -> .batch -> .map/.filter/.flatMap -> sink`).
 * `yield*` it directly in `sync.read` / `file.read` / `file.write` to stream straight into the host commit/export
 * buffer, or end it with `.act(action)` / `.each(fn)` / `.collect()` in any body.
 */
export interface FuselageStream<A, E = never, Out = unknown> extends Eff<Out, E> {
	/** Groups items into fixed-size arrays (`1..1000`); on `ctx.stream(model)`, also sets the DB keyset page size. */
	batch(size: number): FuselageStream<readonly A[], E, Out>;
	/** Pure 1:1 transform over each item (or batch, after `.batch(n)`). */
	map<B>(fn: (item: A) => B): FuselageStream<B, E, Out>;
	/** Keeps only items matching `fn`. */
	filter(fn: (item: A) => boolean): FuselageStream<A, E, Out>;
	/** 1:N transform returning either a plain array or an Effect generator (`function*`). */
	flatMap<B, E2 extends BodyError = never>(
		fn: (item: A) => readonly B[] | Effect.fn.Return<readonly B[], E2>
	): FuselageStream<B, E | E2, Out>;
	/** Sets the watermark cursor committed once the entire stream finishes (`sync.read`). */
	cursor(next: Json): FuselageStream<A, E, Out>;
	/** Marks snapshot framing: `'begin'`, `'end'`, or `'full'` (begins on first flush, reconciles on finish). */
	snapshot(mode: 'begin' | 'end' | 'full'): FuselageStream<A, E, Out>;
	/** Runs an Effect generator per item/batch with bounded RAM and durable checkpointing; return `false` to stop early. */
	each<E2 extends BodyError = never>(
		fn: (item: A, index: number) => Effect.fn.Return<boolean | void, E2>
	): Eff<number, E | E2>;
	/** Buffers output rows into bounded `<= 1,000`-row `ctx.act({ [action]: chunk })` commits with durable checkpointing. */
	act(action: string): Eff<StreamActResult, E | ActRefused | ActConflict | ActUnknown>;
	/** Collects all items into an array (bounded by isolate RAM; for small streams). */
	collect(): Eff<readonly A[], E>;
}

/** Stream sources exposed on every query-capable `ctx`. */
export type StreamPaginate = {
	/**
	 * Streams pages from an external source (HTTP API, SQL Server, etc.) into the host's 1,000-row commit buffer,
	 * automatically yielding a durable continuation before hitting crossing or CPU caps.
	 */
	paginate<A, E extends BodyError = never>(
		cursor: Json | null,
		fetch: (at: Json | null) => Effect.fn.Return<PaginatePage<A>, E>
	): FuselageStream<A, E>;
};

/** Converts an in-memory iterable (e.g. file `records`) into the same fluent stream pipeline. */
export type StreamFrom = {
	/** Wraps an array as a bounded stream pipeline (`records -> .batch -> .map/.flatMap`). */
	from<A>(items: readonly A[]): FuselageStream<A, never>;
};

export type { ReadFailed };
