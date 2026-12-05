import { Predicate } from 'effect';
import type { Json } from '../values.ts';
import { TOTAL } from './sql.ts';

/** A counted read's rows without its last `{"$total": n}` row, and that total (`{}` when the read counts nothing). */
export const total_of = <R extends Json>(
	rows: readonly R[]
): { readonly rows: readonly R[]; readonly total?: number } => {
	const last = rows.at(-1);
	return Predicate.isObject(last) && typeof last[TOTAL] === 'number'
		? { rows: rows.slice(0, -1), total: last[TOTAL] }
		: { rows };
};
