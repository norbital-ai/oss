// Pure zero-dependency keyset cursor validation, ordering, direction-flip, limit-take, and page-boundary kernel
// (`engine.ts`, `view.ts`, and `cursor.verify.tla.ts`).

export type SortDirection = 'asc' | 'desc';

export type KeyTupleComparison = Readonly<{
	readonly aNull: boolean;
	readonly bNull: boolean;
	readonly cmp: -1 | 0 | 1;
}>;

/**
 * Validates a decoded cursor payload against the query's structural hash and optional key count,
 * computing its nullability mask (`'0'` = null, `'1'` = non-null) for safe SQL plan template reuse.
 */
export function validateCursorForQuery(
	decoded: { readonly h: string; readonly k: readonly (string | null)[] } | undefined,
	expectedHash: string,
	expectedKeyCount?: number
):
	| { readonly valid: true; readonly keys: readonly (string | null)[]; readonly nullMask: string }
	| { readonly valid: false } {
	if (decoded === undefined || decoded.h !== expectedHash) {
		return { valid: false };
	}
	if (expectedKeyCount !== undefined && decoded.k.length !== expectedKeyCount) {
		return { valid: false };
	}
	return {
		valid: true,
		keys: decoded.k,
		nullMask: decoded.k.map((v) => (v === null ? '0' : '1')).join('')
	};
}

/**
 * Computes normalized fetch limit and lookahead `take` (+1 row for `hasMore` / `allCap` overflow detection),
 * clamping `Limit(<= 0)` to an immediate empty short-circuit.
 */
export function computeFetchTake(
	page: { readonly _tag: 'All' } | { readonly _tag: 'Limit'; readonly limit: number },
	allCap: number
): { readonly emptyShortCircuit: boolean; readonly limit: number | 'all'; readonly take: number } {
	if (page._tag === 'All') {
		return { emptyShortCircuit: false, limit: 'all', take: allCap + 1 };
	}
	if (page.limit <= 0) {
		return { emptyShortCircuit: true, limit: 0, take: 0 };
	}
	return { emptyShortCircuit: false, limit: page.limit, take: page.limit + 1 };
}

export type PagedFinishOutcome =
	| { readonly kind: 'error_all_rows' }
	| { readonly kind: 'error_all_bytes' }
	| { readonly kind: 'error_single_row_too_large' }
	| {
			readonly kind: 'page';
			readonly emitCount: number;
			readonly hasMore: boolean;
			readonly emitCursor: boolean;
	  };

/**
 * Finalizes one paged query result against row limits and crossing byte-budget markers (`$over`):
 * - `all`: refuses `> allCap` rows or byte overflow, never emits a cursor.
 * - `limit`: refuses a single row exceeding crossing byte cap (`overBudget && rowCount === 0`),
 *   clamps emitted rows to `min(rowCount, limit)`, and emits a cursor iff more rows follow and at least one row emitted.
 */
export function finalizePagedRows(input: {
	readonly limit: number | 'all';
	readonly rowCount: number;
	readonly overBudget: boolean;
	readonly allCap: number;
}): PagedFinishOutcome {
	if (input.limit === 'all') {
		if (input.rowCount > input.allCap) return { kind: 'error_all_rows' };
		if (input.overBudget) return { kind: 'error_all_bytes' };
		return { kind: 'page', emitCount: input.rowCount, hasMore: false, emitCursor: false };
	}
	if (input.overBudget && input.rowCount === 0) {
		return { kind: 'error_single_row_too_large' };
	}
	const clampedLimit = Math.max(0, input.limit);
	const emitCount = Math.min(input.rowCount, clampedLimit);
	const hasMore = input.overBudget || input.rowCount > clampedLimit;
	return {
		kind: 'page',
		emitCount,
		hasMore,
		emitCursor: hasMore && emitCount > 0
	};
}

/** Returns `true` when a `strict` root overflows either the maximum page count or requires continuation. */
export function checkStrictRootBounds(input: {
	readonly strict: boolean;
	readonly total?: number | undefined;
	readonly hasNext: boolean;
	readonly maxPageLimit: number;
}): boolean {
	if (!input.strict) return false;
	return (input.total !== undefined && input.total > input.maxPageLimit) || input.hasNext;
}

/**
 * Compares one ordered key component under PostgreSQL default NULL ordering:
 * - `asc`: `NULLS LAST` (`non-null < null`, non-null order = `valueCmp`).
 * - `desc`: `NULLS FIRST` (`null < non-null`, non-null order = `-valueCmp`, exact negation of `asc`).
 */
export function compareOrderedKey(
	dir: SortDirection,
	aIsNull: boolean,
	bIsNull: boolean,
	valueCmp: -1 | 0 | 1
): -1 | 0 | 1 {
	if (aIsNull && bIsNull) return 0;
	if (aIsNull) return dir === 'asc' ? 1 : -1;
	if (bIsNull) return dir === 'asc' ? -1 : 1;
	if (valueCmp === 0) return 0;
	if (dir === 'asc') return valueCmp;
	return valueCmp === 1 ? -1 : 1;
}

/** Lexicographic comparison over a composite keyset tuple `(sortKeys..., id)` using `compareOrderedKey`. */
export function compareKeysetTuple(
	dirs: readonly SortDirection[],
	comps: readonly KeyTupleComparison[]
): -1 | 0 | 1 {
	const len = Math.min(dirs.length, comps.length);
	for (let i = 0; i < len; i++) {
		const dir = dirs[i];
		const comp = comps[i];
		if (dir === undefined || comp === undefined) continue;
		const delta = compareOrderedKey(dir, comp.aNull, comp.bNull, comp.cmp);
		if (delta !== 0) return delta;
	}
	return 0;
}

/** Whether a candidate row sorts strictly after the cursor tuple in the query's keyset order. */
export function isStrictlyAfterCursor(
	dirs: readonly SortDirection[],
	rowVsCursor: readonly KeyTupleComparison[]
): boolean {
	return compareKeysetTuple(dirs, rowVsCursor) > 0;
}
