// Direct-import formal verification of production `semantics.kernel.ts` `judge` on periods.
// Proves each condition on a period, and on one end of it, is what it says of the days or the moments the period holds:
// a day period holds its last day, an instant period ends before its end; an open end is in no span; a span whose ends
// cross holds nothing; and a period that is null or empty is in nothing and has no ends.
// Bounds: every period and every span between three days or moments, open ends included; each condition of each.
import { judge, type JudgeEnv, type StoredRow } from './semantics.kernel.ts';
import type { Arg, Cmp, Pred } from '../ir.ts';
import type { Json } from '../values-pure.ts';

type Of = 'date' | 'instant';
/** A period by its two ends: `1_open` runs from the first day on, `none` is a null, `empty` PostgreSQL's empty range. */
type Period = '1_1' | '1_2' | '1_3' | '2_2' | '2_3' | '1_open' | '3_open' | 'none' | 'empty';

let of: Of = 'date';
let period: Period = '1_1';

export function hold(next: Of, as: Period) {
	of = next;
	period = as;
}

type Ends = readonly [from: number, to: number | null];
const PERIODS: { readonly [P in Period]: Ends | null } = {
	'1_1': [1, 1],
	'1_2': [1, 2],
	'1_3': [1, 3],
	'2_2': [2, 2],
	'2_3': [2, 3],
	'1_open': [1, null],
	'3_open': [3, null],
	none: null,
	empty: null
};
const MARKS = [1, 2, 3] as const;
/** Every span between the marks, the crossed ones and the open ones too. */
const SPANS: readonly Ends[] = MARKS.flatMap((lo) => [...MARKS, null].map((hi): Ends => [lo, hi]));
/** The marks and the half steps after them, where a period can hold something, then a point past every mark. */
const POINTS: readonly number[] = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 9];
/** The points from `lo` to `hi`, one bit each: a day period to the end of its last day, an instant one up to its end. */
const points = (as: Of, [lo, hi]: Ends): number =>
	POINTS.reduce(
		(bits, point, i) =>
			lo <= point && (hi === null || point < (as === 'date' ? hi + 1 : hi)) ? bits + 2 ** i : bits,
		0
	);
const SPAN_POINTS: { readonly [O in Of]: readonly number[] } = {
	date: SPANS.map((span) => points('date', span)),
	instant: SPANS.map((span) => points('instant', span))
};

const day = (n: number): string => `2026-01-0${n}`;
/** A mark as its kind writes it: a day, or a number of seconds. */
const mark = (n: number | null): Json => (n === null ? null : of === 'date' ? day(n) : n);
const isObject = (value: Json): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
/** Stored bounds as the store reads them: the upper one exclusive, `''` where it is open. */
const ENV: JudgeEnv = {
	models: new Map([
		[
			't',
			{
				key: ['id'],
				fields: new Map([
					['days', { name: 'days', column: 'days', pg: 'daterange', period_of: 'date' as const }],
					[
						'hours',
						{ name: 'hours', column: 'hours', pg: 'tstzrange', period_of: 'instant' as const }
					],
					['at', { name: 'at', column: 'at', pg: 'text' }]
				])
			}
		]
	]),
	stored: {
		// (a period is read from its cell: the engine's own reading of the field drops what is finer than a millisecond)
		field: ({ pg, column }, row) => (pg === 'text' ? row[column] : null),
		order: () => undefined,
		range: ({ pg }, value) => {
			if (!isObject(value)) return undefined;
			const [lo, hi] =
				pg === 'daterange' ? [value['from'], value['to']] : [value['start'], value['end']];
			return {
				from: String(lo),
				to:
					hi === null ? '' : pg === 'daterange' ? day(Number(String(hi).slice(-1)) + 1) : String(hi)
			};
		},
		instant: (value) => (value === null || value === undefined ? undefined : BigInt(String(value))),
		equal: () => false
	},
	operand: () => mark(2),
	now: '0',
	invalid: (message) => new Error(message)
};
const field = () => (of === 'date' ? 'days' : 'hours');
const row = (at: number | null): StoredRow => {
	const held = PERIODS[period];
	const ends = held === null ? null : [mark(held[0]), mark(held[1])];
	return {
		[field()]:
			ends === null
				? period === 'empty'
					? 'empty'
					: null
				: of === 'date'
					? { from: ends[0] ?? null, to: ends[1] ?? null }
					: { start: ends[0] ?? null, end: ends[1] ?? null },
		at: mark(at)
	};
};
/** An instant period that ends where it starts is no value the database keeps. */
const stored = (): boolean => of === 'date' || (period !== '1_1' && period !== '2_2');

const lit = (value: Json): Arg => ({ _tag: 'Lit', value });
const is = (p: Pred, at: number | null = null): boolean | undefined => judge(ENV, 't', p, row(at));

/** A period contains a day or a moment it holds, written, read from the row, or the caller's own; never a null one. */
export function aPeriodContainsThePointsItHolds() {
	if (!stored()) return true;
	const held = PERIODS[period];
	const holds = (n: number): boolean =>
		held !== null &&
		held[0] <= n &&
		(held[1] === null || (of === 'date' ? n <= held[1] : n < held[1]));
	const contains = (arg: Arg): Pred => ({ t: 'period', field: field(), op: 'contains', arg });
	const beside = contains({ _tag: 'Field', field: 'at' });
	return (
		[...MARKS, 4].every(
			(n) => is(contains(lit(mark(n)))) === holds(n) && is(beside, n) === holds(n)
		) &&
		is(contains(lit(null))) === false &&
		is(beside, null) === false &&
		is(contains({ _tag: 'Var', text: 'actor.day' })) === holds(2)
	);
}

/** Against a span: they meet, the period lies in it, its first day does, or its last. */
export function aPeriodAgainstASpanIsReadByItsPoints() {
	if (!stored()) return true;
	const held = PERIODS[period];
	const own = held === null ? 0 : points(of, held);
	return SPANS.every(([lo, hi], i) => {
		const span = SPAN_POINTS[of][i] ?? 0;
		const ask = (op: 'overlaps' | 'contained_by' | 'starts_within' | 'ends_within') =>
			is({ t: 'period', field: field(), op, lo: lit(mark(lo)), hi: lit(mark(hi)) });
		const first = held === null ? 0 : 2 ** POINTS.indexOf(held[0]);
		// the last day is a point of its period; an end moment is not, and is the span's while the half step before it is
		const last =
			held === null || held[1] === null
				? 0
				: 2 ** POINTS.indexOf(of === 'date' ? held[1] : held[1] - 0.5);
		return (
			ask('overlaps') === ((own & span) !== 0) &&
			ask('contained_by') === (own !== 0 && (own & span) === own) &&
			ask('starts_within') === ((first & span) !== 0) &&
			ask('ends_within') === ((last & span) !== 0)
		);
	});
}

const compared = (at: number | null, n: number): { readonly [O in Cmp]: boolean } => ({
	eq: at === n,
	ne: at !== n,
	lt: at !== null && at < n,
	lte: at !== null && at <= n,
	gt: at !== null && at > n,
	gte: at !== null && at >= n
});
const CMP: readonly Cmp[] = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'];
/** One end compares as the day or the moment it is; where there is none it only differs from every one. */
export function anEndComparesAsTheDayOrMomentItIs() {
	if (!stored()) return true;
	const held = PERIODS[period];
	return (['lo', 'hi'] as const).every((end) => {
		const at = held === null ? null : end === 'lo' ? held[0] : held[1];
		const ask = (test: Extract<Pred, { t: 'bound' }>['test']) =>
			is({ t: 'bound', field: field(), of, end, test });
		return (
			ask({ op: 'null', is: true }) === (at === null) &&
			ask({ op: 'null', is: false }) === (at !== null) &&
			MARKS.every((n) => CMP.every((op) => ask({ op, arg: mark(n) }) === compared(at, n)[op]))
		);
	});
}
