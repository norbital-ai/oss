import { Predicate } from 'effect';
import type { Query } from '../client/contract.js';
import type { Page, Values } from '../model/types.js';
import { format_value as show, type EnumScope } from '../kinds/kind.js';
import { flat } from '../read/aggregate.js';
import { queryState, type ReadState } from '../read/state.js';

/** One plotted category: its text at the `x` field, and each `y` as a number (`null` where the row has none). */
export type ChartRow = { readonly [k: string]: string | number | null };
/** A source's rows: a page (an aggregate's buckets) or an array. */
export type SourceRows = Page<Values> | readonly Values[];
export type ViewSource = Query<SourceRows> | readonly Values[];
const local = (source: ViewSource): source is readonly Values[] => Array.isArray(source);
/** The source's state: a local array is ready at once; a read is live while the view reads it. */
export const sourceState = (source: ViewSource): ReadState<SourceRows> =>
	local(source) ? { kind: 'ready', value: source } : queryState(source);

const numeric = (raw: unknown): number | null => {
	if (raw === null || raw === undefined) return null;
	const value =
		Predicate.isObject(raw) && 'amount' in raw ? Number(String(raw.amount)) : Number(String(raw));
	return Number.isFinite(value) ? value : null;
};

/**
 * Chart data: rows (read, query or aggregate) as flat records, `x` as text, each `y` a number. With a model's `scope`, a
 * category the catalog names (an enum or state value) reads as its label.
 */
export function series(
	v: SourceRows,
	x: string,
	y: readonly string[],
	scope: EnumScope = {}
): ChartRow[] {
	const named = (raw: string): string | undefined => {
		if (scope.t === undefined || !scope.model || !scope.field) return undefined;
		const key = `models.${scope.model}.fields.${scope.field}.${raw}`;
		const text = scope.t(key);
		return text === key ? undefined : text;
	};
	return ('rows' in v ? v.rows : v).map(flat).map((r) => ({
		[x]: (typeof r[x] === 'string' ? named(r[x]) : undefined) ?? show(r[x] ?? null),
		...Object.fromEntries(y.map((k) => [k, numeric(r[k])]))
	}));
}

/** Whether a category is a day (`2026-12-23`). */
export const isDay = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value);
/** The words under the ticks: a day as its month and day, with its year only where the chart runs over more than one. */
export const axisText = (
	data: readonly ChartRow[],
	x: string,
	locale: string
): ((value: unknown) => string) => {
	const days = data.flatMap((row) => {
		const value = row[x];
		return typeof value === 'string' && isDay(value) ? [Date.parse(value)] : [];
	});
	const first = days[0] ?? 0;
	const long = days.some((day) => Math.abs(day - first) > 366 * 86_400_000);
	const day = new Intl.DateTimeFormat(locale, {
		month: 'short',
		day: 'numeric',
		...(long ? { year: 'numeric' as const } : {}),
		timeZone: 'UTC'
	});
	return (value) =>
		typeof value === 'string' && isDay(value) ? day.format(Date.parse(value)) : String(value);
};

/** A tick label's width, near enough: the axis draws at 10px, where a wide (CJK) letter takes the whole of it. */
const textWidth = (text: string): number =>
	[...text].reduce((sum, letter) => sum + (/[\u2e80-\uffef]/.test(letter) ? 10 : 6), 0);
/** The gap between the value labels and the plot. */
const GAP = 10;
/**
 * What the labels beside a plot take: the widest value on the left, and half a category at each end where the first and
 * last points sit on the plot's edges (`flush`).
 */
export function axisInset(
	data: readonly ChartRow[],
	x: string,
	ys: readonly string[],
	o: { readonly flush: boolean; readonly stack: boolean; readonly locale: string }
): { left: number; right: number } {
	const ends = data.flatMap((row) => {
		const values = ys.map((key) => Number(row[key] ?? 0));
		return o.stack ? [values.reduce((sum, value) => sum + value, 0)] : values;
	});
	const top = Math.max(0, ...ends);
	const low = Math.min(0, ...ends);
	// ticks under 10 may fall between whole numbers
	const label = (value: number) =>
		value.toLocaleString(o.locale, {
			maximumFractionDigits: 1,
			minimumFractionDigits: top - low < 10 ? 1 : 0
		});
	const values = Math.min(96, Math.max(textWidth(label(top)), textWidth(label(low))) + GAP);
	const words = axisText(data, x, o.locale);
	const half = (row: ChartRow | undefined) =>
		o.flush && row !== undefined ? Math.min(60, textWidth(words(row[x])) / 2) : 0;
	return { left: Math.max(values, half(data[0])), right: Math.max(8, half(data.at(-1))) };
}
