// Direct-import formal verification of production `cursor.kernel.ts` on what one page says of itself.
// Proves, against the rows that are really there: a page holds as many rows as its limit and its byte budget let it, says
// there are more exactly when there are, and hands out a cursor exactly when it can go on; a read of everything is
// answered whole or refused, at the cap itself too; a limit of nothing reads and shows nothing; a cursor of another
// query, or of another number of keys, opens no page; and only a strict root is ever refused for what it left out.
// Bounds: up to five rows left, a budget that ends after any of them, limits -1 to 3 and `all` under a cap of 3.
import {
	checkStrictRootBounds,
	computeFetchTake,
	finalizePagedRows,
	validateCursorForQuery
} from './cursor.kernel.ts';

type Left = 0 | 1 | 2 | 3 | 4 | 5;

let limit: number | 'all' = 'all';
let left: Left = 0;

export function everything(rows: Left) {
	limit = 'all';
	left = rows;
}
export function atMost(most: -1 | 0 | 1 | 2 | 3, rows: Left) {
	limit = most;
	left = rows;
}

const CAP = 3;
const COUNTS: readonly Left[] = [0, 1, 2, 3, 4, 5];
/**
 * The page over `left` rows when the byte budget ends after `fits` of them, as the store runs it: it fetches `take` rows
 * and stops, marked over budget, at the first that does not fit.
 */
const page = (fits: number) => {
	const fetch = computeFetchTake(limit === 'all' ? { _tag: 'All' } : { _tag: 'Limit', limit }, CAP);
	const fetched = Math.min(fetch.take, left);
	return finalizePagedRows({
		limit: fetch.limit,
		rowCount: Math.min(fetched, fits),
		overBudget: fits < fetched,
		allCap: CAP
	});
};

/** A page shows what fits its limit and its budget, and is honest about the rest. */
export function aPageShowsWhatFitsAndSaysWhetherMoreFollow() {
	if (limit === 'all' || limit <= 0) return true;
	const most = limit;
	return COUNTS.every((fits) => {
		const answer = page(fits);
		// not even its first row fits: no page can ever pass it, so it is refused rather than shown empty
		if (fits === 0 && left > 0) return answer.kind === 'error_single_row_too_large';
		const shown = Math.min(most, left, fits);
		return (
			answer.kind === 'page' &&
			answer.emitCount === shown &&
			answer.hasMore === left > shown &&
			answer.emitCursor === left > shown
		);
	});
}

/** Everything is every row, up to the cap itself: one past it, or one too heavy, and the read is refused. */
export function everythingIsWholeOrRefused() {
	if (limit !== 'all') return true;
	return COUNTS.every((fits) => {
		const answer = page(fits);
		if (left <= CAP && fits >= left)
			return (
				answer.kind === 'page' &&
				answer.emitCount === left &&
				answer.hasMore === false &&
				answer.emitCursor === false
			);
		return answer.kind === (left > CAP && fits > CAP ? 'error_all_rows' : 'error_all_bytes');
	});
}

/** One row past what is asked for is fetched, which is how the rest is known; nothing is fetched for a limit of nothing. */
export function oneRowPastTheLimitIsFetched() {
	const fetch = computeFetchTake(limit === 'all' ? { _tag: 'All' } : { _tag: 'Limit', limit }, CAP);
	return limit === 'all'
		? !fetch.emptyShortCircuit && fetch.limit === 'all' && fetch.take === 4
		: limit <= 0
			? fetch.emptyShortCircuit && fetch.limit === 0 && fetch.take === 0
			: !fetch.emptyShortCircuit && fetch.limit === limit && fetch.take === limit + 1;
}

/** Rows that arrive for a limit of nothing are not shown and open no next page. */
export function aLimitOfNothingShowsNothing() {
	if (limit === 'all' || limit > 0) return true;
	const answer = finalizePagedRows({ limit, rowCount: left, overBudget: false, allCap: CAP });
	return (
		answer.kind === 'page' &&
		answer.emitCount === 0 &&
		answer.hasMore === left > 0 &&
		answer.emitCursor === false
	);
}

/** A cursor opens a page of the query it was made for, with as many keys as it has, and says which of them are null. */
export function aCursorOpensOnlyItsOwnQuery() {
	const keys = [null, '', '0', null, 'x'].slice(0, left);
	const mask = ['', '0', '01', '011', '0110', '01101'][left];
	const own = [
		validateCursorForQuery({ h: 'q', k: keys }, 'q'),
		validateCursorForQuery({ h: 'q', k: keys }, 'q', left)
	];
	return (
		own.every(
			(checked) =>
				checked.valid &&
				checked.nullMask === mask &&
				checked.keys.length === left &&
				checked.keys.every((key, i) => key === keys[i])
		) &&
		!validateCursorForQuery({ h: 'q', k: keys }, 'q', left + 1).valid &&
		!validateCursorForQuery({ h: 'other', k: keys }, 'q', left).valid &&
		!validateCursorForQuery({ h: 'other', k: keys }, 'q').valid &&
		!validateCursorForQuery(undefined, 'q').valid
	);
}

/** A strict root is refused when it left a row out: its count is past the most a page holds, or a page follows. */
export function onlyAStrictRootIsRefusedForWhatItLeftOut() {
	return [true, false].every((hasNext) =>
		[left, undefined].every((total) => {
			const ask = (strict: boolean) =>
				checkStrictRootBounds({ strict, total, hasNext, maxPageLimit: CAP });
			return !ask(false) && ask(true) === (hasNext || (total !== undefined && total > 3));
		})
	);
}
