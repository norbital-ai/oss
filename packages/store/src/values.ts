// Value types the store's literals and rows are made of: JSON. A decimal is its exact text, a date and an instant their
// branded ISO text; arithmetic on them is Effect's `BigDecimal` and `DateTime`.
import { BigDecimal } from 'effect';
import { decimal_text } from './lang/kind.ts';
/** A JSON value. Structural, so `Predicate.isObject` narrows it to its object and list arms. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type { Duration, Offset } from './lang/vars.ts';
export declare const brand: unique symbol;

/** A decimal's exact text (`'12.50'`); `Decimal.text` writes a computed `BigDecimal` as one. */
export type Decimal = string;
/** A calendar day, `YYYY-MM-DD`, branded: a plain string becomes a `PlainDate` only through `PlainDate.make` / `PlainDate.parse`. */
export type PlainDate = string & { readonly [brand]: 'PlainDate' };
/** An instant, canonical ISO UTC text (`2026-01-05T09:30:00.000Z`), branded: a plain string becomes an `Instant` only through `Instant.make` / `Instant.parse`. */
export type Instant = string & { readonly [brand]: 'Instant' };

const PLAIN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PLAIN_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?$/;
const DAY_MS = 86_400_000;

function parseDateParts(text: string): readonly [number, number, number] | undefined {
	const match = PLAIN_DATE_RE.exec(text);
	if (match === null) return undefined;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
	const check = new Date(0);
	check.setUTCFullYear(year, month - 1, day);
	if (
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() !== month - 1 ||
		check.getUTCDate() !== day
	)
		return undefined;
	return [year, month, day] as const;
}

function validCalendarDate(text: string): boolean {
	return parseDateParts(text) !== undefined;
}

function toUtcEpochDays(date: PlainDate): number {
	const parts = parseDateParts(date);
	if (parts === undefined)
		throw new RangeError(`'${date}' is not a valid calendar date (YYYY-MM-DD)`);
	const [year, month, day] = parts;
	const d = new Date(0);
	d.setUTCFullYear(year, month - 1, day);
	return Math.round(d.getTime() / DAY_MS);
}

function isPlainDate(text: string): text is PlainDate {
	return validCalendarDate(text);
}

function isInstant(text: string): text is Instant {
	return ISO_INSTANT_RE.test(text) && validCalendarDate(text.slice(0, 10)) && Number.isFinite(Date.parse(text));
}
const isPlainTime = (text: string): text is PlainTime => PLAIN_TIME_RE.test(text);

/** Decimal text helpers. */
export const Decimal = {
	/** Writes a computed value as decimal text with exactly `scale` places, rounded half away from zero; never the exponent `BigDecimal.format` writes for a very small or large value. */
	text(value: BigDecimal.BigDecimal, scale: number): Decimal {
		const [whole = '', places = ''] = decimal_text(BigDecimal.round(value, { scale, mode: 'half-from-zero' })).split('.');
		return scale > 0 ? `${whole}.${places.padEnd(scale, '0')}` : whole;
	}
} as const;

/** Parsed calendar date helpers (`YYYY-MM-DD`). */
export const PlainDate = {
	/** Parses a `YYYY-MM-DD` string into a `PlainDate`, or `undefined` when invalid. */
	parse(text: string): PlainDate | undefined {
		return isPlainDate(text) ? text : undefined;
	},
	/** Validates a literal `YYYY-MM-DD` string into a branded `PlainDate`, throwing `RangeError` when invalid. */
	make<const S extends `${number}-${number}-${number}`>(text: S): PlainDate {
		const raw: string = text;
		if (!isPlainDate(raw))
			throw new RangeError(`'${raw}' is not a valid calendar date (YYYY-MM-DD)`);
		return raw;
	},
	/** Validates an arbitrary `YYYY-MM-DD` string into a branded `PlainDate`, throwing `RangeError` when invalid. */
	unsafe(text: string): PlainDate {
		if (!isPlainDate(text))
			throw new RangeError(`'${text}' is not a valid calendar date (YYYY-MM-DD)`);
		return text;
	},
	/** Adds an integer number of UTC calendar days to `date`, throwing `RangeError` for non-integer, non-finite, or out-of-range offsets. */
	addDays(date: PlainDate, days: number): PlainDate {
		if (!Number.isInteger(days))
			throw new RangeError(`'${days}' is not an integer day offset`);
		const epochDays = toUtcEpochDays(date) + days;
		const next = new Date(epochDays * DAY_MS);
		const year = next.getUTCFullYear();
		if (!Number.isFinite(year) || year < 1 || year > 9999)
			throw new RangeError(`Resulting calendar date is outside 0001-01-01..9999-12-31`);
		const formatted = `${String(year).padStart(4, '0')}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
		return PlainDate.unsafe(formatted);
	},
	/** Returns the exact integer number of calendar days between `a` and `b` (`a - b`). */
	diffDays(a: PlainDate, b: PlainDate): number {
		return toUtcEpochDays(a) - toUtcEpochDays(b);
	}
} as const;

/** Parsed instant helpers (canonical UTC ISO text). */
export const Instant = {
	parse(text: string): Instant | undefined {
		if (!isInstant(text)) return undefined;
		const canonical = new Date(Date.parse(text)).toISOString();
		return isInstant(canonical) ? canonical : undefined;
	},
	make<const S extends `${number}-${number}-${number}T${string}`>(text: S): Instant {
		const parsed = Instant.parse(text);
		if (parsed === undefined) throw new RangeError(`'${text}' is not a valid ISO instant`);
		return parsed;
	},
	unsafe(text: string): Instant {
		const parsed = Instant.parse(text);
		if (parsed === undefined) throw new RangeError(`'${text}' is not a valid ISO instant`);
		return parsed;
	},
	fromEpochMillis(ms: number): Instant {
		if (!Number.isFinite(ms)) throw new RangeError(`'${ms}' is not a finite epoch timestamp`);
		const canonical = new Date(ms).toISOString();
		if (!isInstant(canonical)) throw new RangeError(`'${ms}' is not a valid epoch timestamp`);
		return canonical;
	}
} as const;

/** A row id, branded by its table so an id of one table never passes for another's. */
export type Id<T extends string> = string & { readonly [brand]: T };
/** A typed reference to one row: its table (`model`) and id; a polymorphic ref's value. */
export type RecordRef<T extends string = string> = {
	[K in T]: { readonly model: K; readonly id: Id<K> };
}[T];
/** A `time` field's value, `HH:MM` or `HH:MM:SS`, branded: a plain string becomes a `PlainTime` only through `PlainTime.parse`. */
export type PlainTime = string & { readonly [brand]: 'PlainTime' };
/** Parsed time-of-day helpers (`HH:MM` or `HH:MM:SS`). */
export const PlainTime = {
	/** Parses a `HH:MM` or `HH:MM:SS` string into a `PlainTime`, or `undefined` when invalid. */
	parse(text: string): PlainTime | undefined {
		return isPlainTime(text) ? text : undefined;
	}
} as const;
/** A `period` of dates: `from` and `to` inclusive; `to: null` is open-ended. */
export type DatePeriod = { readonly from: PlainDate; readonly to: PlainDate | null };
/** A `period` of instants: `start` inclusive, `end` exclusive; `end: null` is open-ended. */
export type InstantPeriod = { readonly start: Instant; readonly end: Instant | null };
/** A `vector` field's value: its numbers. */
export type Vector = readonly number[];
/** A `file` field's value: a handle to a stored file, never its bytes. */
export type FileRef = {
	readonly id: string;
	readonly name: string;
	readonly mime: string;
	readonly size?: number;
};

/** A `point` field's value: latitude and longitude in degrees. */
export type Point = { readonly lat: number; readonly lng: number };
/** A geographic area a `point` filter tests: a polygon, or a bounding box of two corners. */
export type Shape =
	{ readonly polygon: readonly Point[] } | { readonly bbox: readonly [Point, Point] };
