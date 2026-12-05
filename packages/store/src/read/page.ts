// A read statement's rows (`j` each, in wire form) → its answer: a page with its cursor, one row, or an aggregate.
// The database already stopped at the byte budget (`$over`); past a cap nothing is clamped — the read is refused.
import { Array as EffectArray, Effect, Predicate } from 'effect';
import type { Json } from '../values.ts';
import type { ReadIR, SelectIR } from '../ir.ts';
import { StoreError } from '../errors.ts';
import { STORE_LIMITS } from '../limits.ts';
import { encode_cursor, OVER, TOTAL, type Compiled } from './sql.ts';

type Wire = { readonly [k: string]: Json };
const too_large = (message: string) => Effect.fail(StoreError.of('too_large', 'deliver', message));
const cursorKeys = (v: Json | undefined): Effect.Effect<readonly (string | null)[], StoreError> => {
	if (!EffectArray.isArray<typeof v>(v))
		return Effect.fail(StoreError.of('internal', 'deliver', 'a paged row lacks its cursor keys'));
	const keys: (string | null)[] = [];
	for (const x of v) {
		if (x === null || typeof x === 'string') keys.push(x);
		else
			return Effect.fail(
				StoreError.of('internal', 'deliver', 'a paged row carries a malformed cursor key')
			);
	}
	return Effect.succeed(keys);
};

/** A many-relation arm asked for `all` holds at most `STORE_LIMITS.page.relationArm` rows, at any depth. */
const arms_fit = (ir: ReadIR, rows: readonly Wire[]): Effect.Effect<void, StoreError> => {
	if (ir.kind !== 'read' && ir.kind !== 'get') return Effect.void;
	const over = (sel: SelectIR, rs: readonly Wire[]): string | undefined => {
		for (const [rel, r] of Object.entries(sel.relations))
			for (const row of rs) {
				const v = row[rel];
				const list = (
					r.many
						? EffectArray.isArray<typeof v>(v)
							? v
							: []
						: v === null || v === undefined
							? []
							: [v]
				).filter((v) => Predicate.isObject(v));
				if (r.many && r.page?._tag === 'All' && list.length > STORE_LIMITS.page.relationArm)
					return rel;
				const deeper =
					r.targets === undefined
						? over(r.select, list)
						: r.targets
								.map((target) =>
									over(
										r.targetSelects?.[target] ?? r.select,
										list.filter((item) => item['model'] === target)
									)
								)
								.find((name) => name !== undefined);
				if (deeper !== undefined) return deeper;
			}
		return undefined;
	};
	const rel = over(ir.select, rows);
	return rel === undefined
		? Effect.void
		: too_large(
				`relation '${rel}' holds more than ${STORE_LIMITS.page.relationArm} rows; state a limit`
			);
};

/** A counted read's rows without its last `{"$total": n}` row, and that total (`{}` when the read counts nothing). */
export const total_of = <R extends Json>(
	rows: readonly R[]
): { readonly rows: readonly R[]; readonly total?: number } => {
	const last = rows.at(-1);
	return Predicate.isObject(last) && typeof last[TOTAL] === 'number'
		? { rows: rows.slice(0, -1), total: last[TOTAL] }
		: { rows };
};
/** The answer of a compiled `read`, `get` or `aggregate`: `{ rows, next }`, a row or `null`, or the aggregate. */
export const answer = Effect.fnUntraced(function* (
	ir: ReadIR,
	c: Compiled,
	rows: readonly Json[],
	allBytes: number = STORE_LIMITS.page.allBytes
) {
	const counted = total_of(rows);
	const total = counted.total === undefined ? {} : { total: counted.total };
	const answered = counted.rows.filter((v) => Predicate.isObject(v));
	// the database stopped at the read's byte budget (`budgeted`): the marker is no row
	const over = answered.at(-1)?.[OVER] === true;
	const js = over ? answered.slice(0, -1) : answered;
	const of = ` of ${ir.model}`;
	yield* arms_fit(ir, js);
	if (c.kind === 'one' || c.kind === 'agg') {
		const one: Json = js[0] ?? null;
		return one;
	}
	if (c.limit === 'all' || c.limit === null) {
		if (js.length > STORE_LIMITS.page.all)
			return yield* too_large(
				`the read${of} matches more than ${STORE_LIMITS.page.all} rows; page it`
			);
		if (over)
			return yield* too_large(`the read${of} is larger than ${allBytes} bytes; page it`);
		const all: Json = { rows: [...js], next: null, ...total };
		return all;
	}
	// a page ends early at its byte budget, its cursor after the last row that fits
	if (over && js.length === 0)
		return yield* too_large(
			`a row${of} is larger than ${STORE_LIMITS.pageBytes} bytes; select fewer fields`
		);
	const more = over || js.length > c.limit;
	const page = js.slice(0, c.limit);
	const last = page.at(-1);
	const next =
		more && last !== undefined ? encode_cursor(c.hash, yield* cursorKeys(last['$k'])) : null;
	const paged: Json = {
		rows: page.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== '$k'))),
		next,
		...total
	};
	return paged;
});
