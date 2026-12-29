import type { Cursor, Page } from '../decl/ctx.ts';

/** One live page read handle, as returned by `ctx.query.<model>({ …, after })`. */
export interface PageRead<R, E = unknown> {
	/** The loaded page rows and `next` cursor, or `undefined` while loading. */
	readonly current: Page<R> | undefined;
	/** The read failure, if the latest fetch for this page failed. */
	readonly error: E | undefined;
}

/** Reactive handle aggregating every page of a paginated read into one flat row list. */
export interface EveryPageResult<R, E = unknown> {
	/** All rows across every page once the final page arrives (`undefined` until complete; retains the last whole snapshot while refetching). */
	readonly current: readonly R[] | undefined;
	/** First page error encountered while walking pages, or `undefined` when healthy. */
	readonly error: E | undefined;
}

/**
 * Reads every page of a paginated live query and exposes all rows once the final page arrives,
 * never returning a partial prefix as if it were complete. Eagerly invokes `read(null)` so a
 * `$derived` wrapper tracks the read's reactive inputs, prunes stale cursors when pages shrink,
 * and retains the last whole snapshot while a changed page reloads.
 * @param read Callback returning one live page handle for `after` (`null` for the first page).
 */
export function everyPage<R, E>(
	read: (after: Cursor | null) => PageRead<R, E>
): EveryPageResult<R, E> {
	const held = new Map<Cursor | null, PageRead<R, E>>([[null, read(null)]]);
	let whole: readonly R[] | undefined;
	const walk = (): E | undefined => {
		const rows: R[] = [];
		const walked = new Set<Cursor | null>();
		let after: Cursor | null = null;
		do {
			const page: PageRead<R, E> = held.get(after) ?? read(after);
			held.set(after, page);
			walked.add(after);
			const { current, error } = page;
			if (error !== undefined || current === undefined) return error;
			rows.push(...current.rows);
			after = current.next;
		} while (after !== null && !walked.has(after));
		for (const cursor of held.keys()) if (!walked.has(cursor)) held.delete(cursor);
		whole = rows;
		return undefined;
	};
	return {
		get current(): readonly R[] | undefined {
			walk();
			return whole;
		},
		get error(): E | undefined {
			return walk();
		}
	};
}
