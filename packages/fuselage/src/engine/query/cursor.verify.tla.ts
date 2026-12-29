// Direct-import formal verification of production `cursor.kernel.ts`.
// Models keyset-paginated traversal over a dataset with NULL sort keys and tie-breaking IDs under both `asc` and `desc`
// directions, proving exact direction-flip symmetry, strict total order, zero-skip/zero-duplicate pagination,
// limit & over-budget boundary clamping, and cursor hash/key-count validation.
import {
	checkStrictRootBounds,
	compareKeysetTuple,
	compareOrderedKey,
	computeFetchTake,
	finalizePagedRows,
	isStrictlyAfterCursor,
	validateCursorForQuery,
	type KeyTupleComparison,
	type SortDirection
} from './cursor.kernel.ts';

type RowItem = Readonly<{ readonly score: number | null; readonly id: number }>;

const DATASET: readonly RowItem[] = [
	{ score: 10, id: 1 },
	{ score: 10, id: 2 },
	{ score: 20, id: 3 },
	{ score: null, id: 4 }
];

const cmpNum = (a: number, b: number): -1 | 0 | 1 => (a < b ? -1 : a > b ? 1 : 0);

const tupleCmp = (a: RowItem, b: RowItem): readonly KeyTupleComparison[] => [
	{
		aNull: a.score === null,
		bNull: b.score === null,
		cmp: a.score === null || b.score === null ? 0 : cmpNum(a.score, b.score)
	},
	{ aNull: false, bNull: false, cmp: cmpNum(a.id, b.id) }
];

const sortedRowsOf = (dir: SortDirection): readonly RowItem[] => {
	const dirs: readonly SortDirection[] = [dir, 'asc'];
	return DATASET.toSorted((a, b) => compareKeysetTuple(dirs, tupleCmp(a, b)));
};

let activeDir: SortDirection = 'asc';
let pageLimit: 1 | 2 = 2;
let cursorIndex: -1 | 0 | 1 | 2 | 3 = -1;
let emittedCount = 0;

let orderViolated = false;
let flipViolated = false;
let paginationViolated = false;
let boundaryViolated = false;
let cursorValidationViolated = false;

export function resetWalk(nextDir: SortDirection, nextLimit: 1 | 2) {
	activeDir = nextDir;
	pageLimit = nextLimit;
	cursorIndex = -1;
	emittedCount = 0;
}

export function stepNextPage(overBudget: boolean) {
	const dirs: readonly SortDirection[] = [activeDir, 'asc'];
	const ordered = sortedRowsOf(activeDir);
	const cursorRow = cursorIndex >= 0 ? ordered[cursorIndex] : undefined;
	const remaining =
		cursorRow === undefined
			? ordered
			: ordered.filter((row) => isStrictlyAfterCursor(dirs, tupleCmp(row, cursorRow)));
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
	const lastEmitted = pageRows[pageRows.length - 1];
	const nextIdx = lastEmitted === undefined ? -1 : ordered.indexOf(lastEmitted);
	if (nextIdx <= cursorIndex) paginationViolated = true;
	emittedCount += fin.emitCount;
	cursorIndex = nextIdx === 0 ? 0 : nextIdx === 1 ? 1 : nextIdx === 2 ? 2 : 3;

	const strictOver = checkStrictRootBounds({
		strict: true,
		total: DATASET.length,
		hasNext: fin.emitCursor,
		maxPageLimit: 2
	});
	if (!strictOver) boundaryViolated = true;
}

export function checkDirectionFlipAndCursorValidation(
	aNull: boolean,
	bNull: boolean,
	valCmp: -1 | 0 | 1,
	hashMatches: boolean,
	keyCountMatches: boolean
) {
	const asc = compareOrderedKey('asc', aNull, bNull, valCmp);
	const desc = compareOrderedKey('desc', aNull, bNull, valCmp);
	if (asc + desc !== 0) flipViolated = true;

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

export function checkTotalOrder() {
	const dirs: readonly SortDirection[] = [activeDir, 'asc'];
	const ordered = sortedRowsOf(activeDir);
	for (let i = 0; i < ordered.length; i++) {
		const ri = ordered[i];
		if (ri === undefined) continue;
		if (compareKeysetTuple(dirs, tupleCmp(ri, ri)) !== 0) orderViolated = true;
		for (let j = i + 1; j < ordered.length; j++) {
			const rj = ordered[j];
			if (rj === undefined) continue;
			if (compareKeysetTuple(dirs, tupleCmp(ri, rj)) !== -1) orderViolated = true;
			if (compareKeysetTuple(dirs, tupleCmp(rj, ri)) !== 1) orderViolated = true;
		}
	}
}

export function keysetOrderAndDirectionFlipSound() {
	return !orderViolated && !flipViolated && (activeDir === 'asc' || activeDir === 'desc');
}

export function paginationVisitsEveryRowMonotonically() {
	return !paginationViolated && emittedCount === cursorIndex + 1 && emittedCount <= DATASET.length;
}

export function limitsAndCursorValidationEnforced() {
	return !boundaryViolated && !cursorValidationViolated && (pageLimit === 1 || pageLimit === 2);
}
