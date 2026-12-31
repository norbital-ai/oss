// Direct-import formal verification of production `cursor.kernel.ts`.
// Models a paged walk over four rows already in their order (the order is the store's, proved in its
// `semantics.read.verify.tla.ts`), proving zero-skip/zero-duplicate pagination, limit & over-budget boundary clamping,
// and cursor hash/key-count validation.
import {
	checkStrictRootBounds,
	computeFetchTake,
	finalizePagedRows,
	validateCursorForQuery
} from './cursor.kernel.ts';

/** The rows in their order, by position. */
const ORDERED: readonly number[] = [0, 1, 2, 3];

let pageLimit: 1 | 2 = 2;
let cursorIndex: -1 | 0 | 1 | 2 | 3 = -1;
let emittedCount = 0;

let paginationViolated = false;
let boundaryViolated = false;
let cursorValidationViolated = false;

export function resetWalk(nextLimit: 1 | 2) {
	pageLimit = nextLimit;
	cursorIndex = -1;
	emittedCount = 0;
}

export function stepNextPage(overBudget: boolean) {
	const remaining = ORDERED.slice(cursorIndex + 1);
	const fetch = computeFetchTake({ _tag: 'Limit', limit: pageLimit }, 3);
	if (fetch.emptyShortCircuit || fetch.take !== pageLimit + 1) boundaryViolated = true;

	const rawSlice = remaining.slice(0, fetch.take);
	const effectiveRows =
		overBudget && rawSlice.length > 0 ? rawSlice.slice(0, rawSlice.length - 1) : rawSlice;
	const fin = finalizePagedRows({
		limit: fetch.limit,
		rowCount: effectiveRows.length,
		overBudget,
		allCap: 3
	});
	if (fin.kind === 'error_single_row_too_large') {
		if (!overBudget || effectiveRows.length !== 0) boundaryViolated = true;
		return;
	}
	if (fin.kind !== 'page') {
		boundaryViolated = true;
		return;
	}
	if (fin.emitCount > pageLimit) paginationViolated = true;
	if (fin.emitCount === 0) return;

	const pageRows = effectiveRows.slice(0, fin.emitCount);
	const nextIdx = pageRows[pageRows.length - 1] ?? -1;
	if (nextIdx <= cursorIndex) paginationViolated = true;
	emittedCount += fin.emitCount;
	cursorIndex = nextIdx === 0 ? 0 : nextIdx === 1 ? 1 : nextIdx === 2 ? 2 : 3;

	const strictOver = checkStrictRootBounds({
		strict: true,
		total: ORDERED.length,
		hasNext: fin.emitCursor,
		maxPageLimit: 2
	});
	if (!strictOver) boundaryViolated = true;
}

export function checkCursorValidation(
	aNull: boolean,
	hashMatches: boolean,
	keyCountMatches: boolean
) {
	const checked = validateCursorForQuery(
		{ h: hashMatches ? 'q1' : 'q2', k: keyCountMatches ? [aNull ? null : '10', '1'] : ['10'] },
		'q1',
		2
	);
	if (checked.valid !== (hashMatches && keyCountMatches)) cursorValidationViolated = true;
	if (checked.valid && checked.nullMask !== (aNull ? '01' : '11')) cursorValidationViolated = true;

	const zero = computeFetchTake({ _tag: 'Limit', limit: 0 }, 3);
	const allTooMany = finalizePagedRows({ limit: 'all', rowCount: 4, overBudget: false, allCap: 3 });
	const allTooBig = finalizePagedRows({ limit: 'all', rowCount: 2, overBudget: true, allCap: 3 });
	if (
		!zero.emptyShortCircuit ||
		allTooMany.kind !== 'error_all_rows' ||
		allTooBig.kind !== 'error_all_bytes'
	) {
		boundaryViolated = true;
	}
}

export function paginationVisitsEveryRowMonotonically() {
	return !paginationViolated && emittedCount === cursorIndex + 1 && emittedCount <= ORDERED.length;
}

export function limitsAndCursorValidationEnforced() {
	return !boundaryViolated && !cursorValidationViolated && (pageLimit === 1 || pageLimit === 2);
}
