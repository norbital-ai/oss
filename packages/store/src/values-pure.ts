// Pure zero-dependency value types, exact BigInt decimal arithmetic, calendar dates/instants, and deterministic
// CAS table primitives shared by workspace services, server/page code, and colocated `verify`-role specs.
// Keep this module strictly free of runtime imports (`effect`, `node:*`, `Intl`) so `tla-ts` executes it directly.

/** A JSON value. Structural, so `Predicate.isObject` narrows it to its object and list arms. */
export type Json =
	null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** Whether a JSON value is an object, its members JSON too. */
export const isJsonObject = (value: unknown): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whether a JSON value is a list, its members JSON too. */
export const isJsonList = (value: unknown): value is readonly Json[] => Array.isArray(value);

/** Nominal brand symbol tagging validated pure scalar types (`PlainDate`, `Instant`, `PlainTime`, `Id`). */
export declare const brand: unique symbol;

/** A decimal's exact text (`'12.50'`). */
export type Decimal = string;
/** A calendar day, `YYYY-MM-DD`, branded: a plain string becomes a `PlainDate` only through `PlainDate.make` / `PlainDate.parse`. */
export type PlainDate = string & { readonly [brand]: 'PlainDate' };
/** An instant, canonical ISO UTC text (`2026-01-05T09:30:00.000Z`), branded: a plain string becomes an `Instant` only through `Instant.make` / `Instant.parse`. */
export type Instant = string & { readonly [brand]: 'Instant' };
/** A `time` field's value, `HH:MM` or `HH:MM:SS`, branded: a plain string becomes a `PlainTime` only through `PlainTime.parse`. */
export type PlainTime = string & { readonly [brand]: 'PlainTime' };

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
	return (
		ISO_INSTANT_RE.test(text) &&
		validCalendarDate(text.slice(0, 10)) &&
		Number.isFinite(Date.parse(text))
	);
}

const isPlainTime = (text: string): text is PlainTime => PLAIN_TIME_RE.test(text);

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
		if (!Number.isInteger(days)) throw new RangeError(`'${days}' is not an integer day offset`);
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

/** Parsed time-of-day helpers (`HH:MM` or `HH:MM:SS`). */
export const PlainTime = {
	/** Parses a `HH:MM` or `HH:MM:SS` string into a `PlainTime`, or `undefined` when invalid. */
	parse(text: string): PlainTime | undefined {
		return isPlainTime(text) ? text : undefined;
	}
} as const;

/** A row id, branded by its table so an id of one table never passes for another's. */
export type Id<T extends string> = string & { readonly [brand]: T };
/** A typed reference to one row: its table (`model`) and id; a polymorphic ref's value. */
export type RecordRef<T extends string = string> = {
	[K in T]: { readonly model: K; readonly id: Id<K> };
}[T];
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

// ── Exact arbitrary-precision BigInt decimal arithmetic (zero deps; safe for TLA+ direct import) ──

/** Exact decimal value represented as `value * 10^(-scale)`. */
export type ScaledDecimal = Readonly<{
	readonly value: bigint;
	readonly scale: number;
}>;

/** Rounding mode for `roundDecimal` and `formatDecimalFixed`. */
export type RoundingMode = 'half-from-zero' | 'half-even' | 'down' | 'ceil';

/** Zero as a `ScaledDecimal`. */
export const DECIMAL_ZERO: ScaledDecimal = { value: 0n, scale: 0 };

const pow10 = (exp: number): bigint => {
	let result = 1n;
	for (let i = 0; i < exp; i++) result *= 10n;
	return result;
};

const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/** Parses a canonical or scientific decimal string into a `ScaledDecimal`, or `undefined` when invalid. */
export function parseDecimal(raw: string): ScaledDecimal | undefined {
	const text = raw.trim();
	const match = DECIMAL_RE.exec(text);
	if (match === null) return undefined;
	const sign = match[1] === '-' ? -1n : 1n;
	const intPart = match[2] ?? '0';
	const fracPart = match[3] ?? '';
	const expPart = match[4] !== undefined ? Number(match[4]) : 0;
	if (!Number.isSafeInteger(expPart) || Math.abs(expPart) > 1_000) return undefined;
	const digits = `${intPart}${fracPart}`;
	const baseScale = fracPart.length;
	const netScale = baseScale - expPart;
	if (netScale >= 0) {
		return { value: sign * BigInt(digits), scale: netScale };
	}
	return { value: sign * BigInt(digits) * pow10(-netScale), scale: 0 };
}

/** Parses a decimal string into a `ScaledDecimal`, throwing `RangeError` when invalid. */
export function parseDecimalUnsafe(raw: string): ScaledDecimal {
	const parsed = parseDecimal(raw);
	if (parsed === undefined) throw new RangeError(`Invalid decimal: '${raw}'`);
	return parsed;
}

const alignDecimals = (a: ScaledDecimal, b: ScaledDecimal): readonly [bigint, bigint, number] => {
	if (a.scale === b.scale) return [a.value, b.value, a.scale];
	if (a.scale > b.scale) return [a.value, b.value * pow10(a.scale - b.scale), a.scale];
	return [a.value * pow10(b.scale - a.scale), b.value, b.scale];
};

/** Adds two `ScaledDecimal` values exactly. */
export function addDecimal(a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal {
	const [av, bv, scale] = alignDecimals(a, b);
	return { value: av + bv, scale };
}

/** Subtracts `b` from `a` exactly. */
export function subDecimal(a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal {
	const [av, bv, scale] = alignDecimals(a, b);
	return { value: av - bv, scale };
}

/** Multiplies two `ScaledDecimal` values exactly. */
export function mulDecimal(a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal {
	return { value: a.value * b.value, scale: a.scale + b.scale };
}

/** Divides `a` by `b` at the given `scale` and rounding `mode`, returning `undefined` when `b` is zero. */
export function divDecimal(
	a: ScaledDecimal,
	b: ScaledDecimal,
	scale: number,
	mode: RoundingMode = 'half-from-zero'
): ScaledDecimal | undefined {
	if (b.value === 0n) return undefined;
	const extra = 2;
	const targetScale = scale + extra;
	const shift = targetScale + b.scale - a.scale;
	const num = shift >= 0 ? a.value * pow10(shift) : a.value;
	const den = shift >= 0 ? b.value : b.value * pow10(-shift);
	const negative = num < 0n !== den < 0n;
	const absNum = num < 0n ? -num : num;
	const absDen = den < 0n ? -den : den;
	const q = absNum / absDen;
	const rem = absNum % absDen;
	// Preserve remainder information in the extra guard digits before rounding to `scale`
	const guarded = rem > 0n && q % 10n === 0n ? q + 1n : q;
	return roundDecimal({ value: negative ? -guarded : guarded, scale: targetScale }, scale, mode);
}

/** Compares two `ScaledDecimal` values: returns `-1`, `0`, or `1`. */
export function cmpDecimal(a: ScaledDecimal, b: ScaledDecimal): -1 | 0 | 1 {
	const [av, bv] = alignDecimals(a, b);
	return av < bv ? -1 : av > bv ? 1 : 0;
}

/** Returns the smaller of two `ScaledDecimal` values. */
export const minDecimal = (a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal =>
	cmpDecimal(a, b) <= 0 ? a : b;

/** Returns the larger of two `ScaledDecimal` values. */
export const maxDecimal = (a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal =>
	cmpDecimal(a, b) >= 0 ? a : b;

/** Returns the absolute value of a `ScaledDecimal`. */
export const absDecimal = (a: ScaledDecimal): ScaledDecimal =>
	a.value < 0n ? { value: -a.value, scale: a.scale } : a;

/** Negates a `ScaledDecimal`. */
export const negDecimal = (a: ScaledDecimal): ScaledDecimal => ({
	value: -a.value,
	scale: a.scale
});

/** Rounds a `ScaledDecimal` to `scale` fractional digits using `mode` (default `'half-from-zero'`). */
export function roundDecimal(
	d: ScaledDecimal,
	scale: number,
	mode: RoundingMode = 'half-from-zero'
): ScaledDecimal {
	if (scale < 0 || !Number.isInteger(scale))
		throw new RangeError(`Invalid decimal scale: ${scale}`);
	if (d.scale === scale) return d;
	if (d.scale < scale) return { value: d.value * pow10(scale - d.scale), scale };
	const diff = d.scale - scale;
	const factor = pow10(diff);
	const negative = d.value < 0n;
	const abs = negative ? -d.value : d.value;
	let q = abs / factor;
	const rem = abs % factor;
	const twiceRem = rem * 2n;
	if (mode === 'half-from-zero') {
		if (twiceRem >= factor) q += 1n;
	} else if (mode === 'half-even') {
		if (twiceRem > factor || (twiceRem === factor && q % 2n === 1n)) q += 1n;
	} else if (mode === 'ceil') {
		if (!negative && rem > 0n) q += 1n;
	}
	return { value: negative && q !== 0n ? -q : q, scale };
}

/** Formats a `ScaledDecimal` with no trailing fractional zeros (never scientific notation). */
export function formatDecimalPlain(d: ScaledDecimal): Decimal {
	if (d.value === 0n) return '0';
	const fixed = formatDecimalFixed(d, d.scale);
	if (!fixed.includes('.')) return fixed;
	return fixed.replace(/\.?0+$/, '');
}

/** Formats a `ScaledDecimal` with exactly `scale` fractional digits (never scientific notation). */
export function formatDecimalFixed(
	d: ScaledDecimal,
	scale: number,
	mode: RoundingMode = 'half-from-zero'
): Decimal {
	const rounded = roundDecimal(d, scale, mode);
	const negative = rounded.value < 0n;
	const digits = (negative ? -rounded.value : rounded.value).toString();
	const prefix = negative ? '-' : '';
	if (scale === 0) return `${prefix}${digits}`;
	const padded = digits.padStart(scale + 1, '0');
	const split = padded.length - scale;
	return `${prefix}${padded.slice(0, split)}.${padded.slice(split)}`;
}

// ── Deterministic CAS table helpers for direct-import concurrency TLA+ specs ──

/** Versioned record wrapper modeling Fuselage optimistic concurrency (`revision` CAS). */
export type TableRow<T> = Readonly<{
	readonly revision: number;
	readonly data: T;
}>;

/** Discriminated result of an optimistic CAS write (`atomicUpdate`). */
export type CasOutcome<T> =
	| Readonly<{ readonly kind: 'committed'; readonly row: TableRow<T> }>
	| Readonly<{ readonly kind: 'missing' }>
	| Readonly<{ readonly kind: 'conflict'; readonly actualRevision: number }>;

/** Inserts or overwrites a versioned row in a bounded model table. */
export function putRow<T>(table: Record<string, TableRow<T>>, id: string, data: T): TableRow<T> {
	const prev = table[id];
	const next: TableRow<T> = { revision: prev === undefined ? 1 : prev.revision + 1, data };
	table[id] = next;
	return next;
}

/** Reads a versioned row from a bounded model table, or `undefined` when absent. */
export function getRow<T>(
	table: Readonly<Record<string, TableRow<T>>>,
	id: string
): TableRow<T> | undefined {
	return table[id];
}

/**
 * Optimistically updates `table[id]` only when its current `revision === expectedRevision`.
 * Models Fuselage's `ctx.update.<model>([{ target: { id, revision }, set }])` CAS semantics so two competing
 * actors interleaving `read` and `commit` can prove TOCTOU and double-spend race freedom under TLC.
 */
export function atomicUpdate<T>(
	table: Record<string, TableRow<T>>,
	id: string,
	expectedRevision: number,
	transform: (current: T) => T
): CasOutcome<T> {
	const current = table[id];
	if (current === undefined) return { kind: 'missing' };
	if (current.revision !== expectedRevision) {
		return { kind: 'conflict', actualRevision: current.revision };
	}
	const row: TableRow<T> = { revision: current.revision + 1, data: transform(current.data) };
	table[id] = row;
	return { kind: 'committed', row };
}

// ── Pure zero-dependency FIPS 180-4 SHA-256 (no TextEncoder or node:crypto; safe for tla-ts direct import) ──

const SHA256_K: readonly number[] = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

const sha256Rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

function encodeUtf8Pure(text: string): Uint8Array {
	const out: number[] = [];
	for (let i = 0; i < text.length; i++) {
		let cp = text.charCodeAt(i);
		if (cp >= 0xd800 && cp <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
				i++;
			} else {
				cp = 0xfffd;
			}
		} else if (cp >= 0xdc00 && cp <= 0xdfff) {
			cp = 0xfffd;
		}
		if (cp < 0x80) {
			out.push(cp);
		} else if (cp < 0x800) {
			out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
		} else if (cp < 0x10000) {
			out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
		} else {
			out.push(
				0xf0 | (cp >> 18),
				0x80 | ((cp >> 12) & 0x3f),
				0x80 | ((cp >> 6) & 0x3f),
				0x80 | (cp & 0x3f)
			);
		}
	}
	return new Uint8Array(out);
}

/** Computes the pure zero-dependency FIPS 180-4 SHA-256 digest of `bytes`: its 32 bytes. */
export function sha256Bytes(bytes: Uint8Array): Uint8Array {
	const h: [number, number, number, number, number, number, number, number] = [
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
	];
	const w = new Array<number>(64).fill(0);
	const compress = (src: Uint8Array, offset: number): void => {
		for (let t = 0; t < 16; t++) {
			const j = offset + t * 4;
			w[t] =
				(((src[j] ?? 0) << 24) |
					((src[j + 1] ?? 0) << 16) |
					((src[j + 2] ?? 0) << 8) |
					(src[j + 3] ?? 0)) >>>
				0;
		}
		for (let t = 16; t < 64; t++) {
			const x = w[t - 15] ?? 0;
			const y = w[t - 2] ?? 0;
			const s0 = sha256Rotr(x, 7) ^ sha256Rotr(x, 18) ^ (x >>> 3);
			const s1 = sha256Rotr(y, 17) ^ sha256Rotr(y, 19) ^ (y >>> 10);
			w[t] = ((w[t - 16] ?? 0) + s0 + (w[t - 7] ?? 0) + s1) >>> 0;
		}
		let [a, b, c, d, e, f, g, hh] = h;
		for (let t = 0; t < 64; t++) {
			const S1 = sha256Rotr(e, 6) ^ sha256Rotr(e, 11) ^ sha256Rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const t1 = (hh + S1 + ch + (SHA256_K[t] ?? 0) + (w[t] ?? 0)) | 0;
			const S0 = sha256Rotr(a, 2) ^ sha256Rotr(a, 13) ^ sha256Rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) | 0;
			hh = g;
			g = f;
			f = e;
			e = (d + t1) | 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		h[0] = (h[0] + a) >>> 0;
		h[1] = (h[1] + b) >>> 0;
		h[2] = (h[2] + c) >>> 0;
		h[3] = (h[3] + d) >>> 0;
		h[4] = (h[4] + e) >>> 0;
		h[5] = (h[5] + f) >>> 0;
		h[6] = (h[6] + g) >>> 0;
		h[7] = (h[7] + hh) >>> 0;
	};

	const n = bytes.length;
	const rem = n % 64;
	const full = n - rem;
	for (let i = 0; i < full; i += 64) compress(bytes, i);
	const tailLen = rem < 56 ? 64 : 128;
	const tail = new Uint8Array(tailLen);
	for (let i = 0; i < rem; i++) tail[i] = bytes[full + i] ?? 0;
	tail[rem] = 0x80;
	const bitHi = Math.floor(n / 0x20000000) >>> 0;
	const bitLo = (n * 8) >>> 0;
	tail[tailLen - 8] = (bitHi >>> 24) & 0xff;
	tail[tailLen - 7] = (bitHi >>> 16) & 0xff;
	tail[tailLen - 6] = (bitHi >>> 8) & 0xff;
	tail[tailLen - 5] = bitHi & 0xff;
	tail[tailLen - 4] = (bitLo >>> 24) & 0xff;
	tail[tailLen - 3] = (bitLo >>> 16) & 0xff;
	tail[tailLen - 2] = (bitLo >>> 8) & 0xff;
	tail[tailLen - 1] = bitLo & 0xff;
	for (let i = 0; i < tailLen; i += 64) compress(tail, i);

	const digest = new Uint8Array(32);
	for (let i = 0; i < 32; i++) digest[i] = ((h[i >> 2] ?? 0) >>> (24 - (i % 4) * 8)) & 0xff;
	return digest;
}

/** Computes the pure zero-dependency FIPS 180-4 SHA-256 digest of `bytes` as 64 lowercase hexadecimal characters. */
export function sha256HexBytes(bytes: Uint8Array): string {
	let hex = '';
	for (const byte of sha256Bytes(bytes)) hex += byte.toString(16).padStart(2, '0');
	return hex;
}

/** Computes the pure zero-dependency FIPS 180-4 SHA-256 digest of a UTF-8 string as 64 lowercase hexadecimal characters. */
export function sha256Hex(text: string): string {
	return sha256HexBytes(encodeUtf8Pure(text));
}
