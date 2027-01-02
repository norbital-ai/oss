import { item_kind } from '@norbital-ai/store/kind';
import { Array as Arr } from 'effect';
// Field kinds as the ui sees them: the literal a model or an input declares, structurally, so ui needs no fuselage
// dependency. Pure functions only: display text, text parsing, advisory checks and empty values. The host decides; these
// only keep a form from sending what decode would refuse, with the same messages.
import { Predicate } from 'effect';

import type { Fields, FileRef, Json, Kind, KindOf, Point, Value } from '@norbital-ai/store/kind';
import { input_schema } from '@norbital-ai/store/kind';
import { Schema, Result } from 'effect';
import { UI_TEXT, type UiTextKey } from '../i18n.js';
import { fill } from '../text/messages.js';
import { KINDS, sortable } from './registry.js';
export type { Fields, FileRef, Json, Kind, KindOf, Point, Value };
/** Chrome string lookup passed to advisory validators (`ui_text()`). */
export type UiTextLookup = (key: UiTextKey) => string;
/** The chrome's English words, for a rule asked outside a component. */
export const default_ui_text: UiTextLookup = (key) => UI_TEXT[key];

/** The custom renderer registered for a built-in or tenant field. */
export function field_name(kind: Kind): string | undefined {
	if (kind.kind === 'custom') return kind.of;
	if (kind.kind === 'money' || kind.kind === 'file' || kind.kind === 'point') return kind.kind;
	if (kind.kind === 'sum' && 'money' in kind && kind.money !== undefined) return 'money';
	return kind.kind === 'text' && kind.format === 'phone' && kind.many !== true
		? 'phone'
		: undefined;
}
/** A file's icon by its MIME type. */
export const file_icon = (mime: string) =>
	mime.startsWith('image/')
		? 'lucide:image'
		: mime === 'application/pdf'
			? 'lucide:file-text'
			: mime.includes('spreadsheet') || mime.includes('excel') || mime === 'text/csv'
				? 'lucide:file-spreadsheet'
				: mime.startsWith('audio/')
					? 'lucide:file-audio'
					: mime.startsWith('video/')
						? 'lucide:file-video'
						: mime.startsWith('text/')
							? 'lucide:file-text'
							: 'lucide:file';

export const isFile: (v: unknown) => v is FileRef = Schema.is(
	Schema.Struct({ id: Schema.String, name: Schema.String, mime: Schema.String })
);
export const isPoint: (v: unknown) => v is Point = Schema.is(
	Schema.Struct({ lat: Schema.Number, lng: Schema.Number })
);

// ── money ──
// A page formats every cell it shows, and building an Intl formatter costs far more than formatting with one: each
// formatter (and what it answers) is built once per locale and options, then reused.
const numberFormats = new Map<string, Intl.NumberFormat>();
const numberFormat = (locale: string): Intl.NumberFormat => {
	const held = numberFormats.get(locale);
	if (held !== undefined) return held;
	const made = new Intl.NumberFormat(locale);
	numberFormats.set(locale, made);
	return made;
};
const decimalSeparators = new Map<string, string>();
const decimalSeparator = (locale: string): string => {
	const held = decimalSeparators.get(locale);
	if (held !== undefined) return held;
	const made =
		numberFormat(locale)
			.formatToParts(1.1)
			.find((p) => p.type === 'decimal')?.value ?? '.';
	decimalSeparators.set(locale, made);
	return made;
};
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
/** `date.toLocaleString(locale, options)` through a reused formatter (every `options` here names its fields). */
const dateTimeText = (date: Date, locale: string, options: Intl.DateTimeFormatOptions): string => {
	if (Number.isNaN(date.getTime())) return 'Invalid Date';
	const key = `${locale}\0${JSON.stringify(options)}`;
	let made = dateTimeFormats.get(key);
	if (made === undefined) {
		made = new Intl.DateTimeFormat(locale, options);
		dateTimeFormats.set(key, made);
	}
	return made.format(date);
};
const minor = new Map<string, number>();
/** ISO 4217 minor digits from the platform's own table (JPY 0, SGD 2, BHD 3). */
export function minorDigits(currency: string): number {
	const held = minor.get(currency);
	if (held !== undefined) return held;
	const digits = Result.getOrElse(
		Result.try(
			() =>
				new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
					.maximumFractionDigits ?? 2
		),
		() => 2
	);
	minor.set(currency, digits);
	return digits;
}
/** A money field's currency: the literal code, the named sibling field's value, or the workspace default. */
export function currencyOf(
	kind: KindOf<'money'>,
	row: { readonly [f: string]: unknown } = {},
	fallback?: string
): string | undefined {
	const c = kind.currency;
	if (c === undefined) return fallback;
	if (/^[A-Z]{3}$/.test(c)) return c;
	const v = row[c];
	return typeof v === 'string' ? v : fallback;
}

// ── points: "lat, lng" typed, or picked; never needs a provider ──
export function parsePoint(text: string): Point | null {
	const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
	if (m === null) return null;
	const p = { lat: Number(m[1]), lng: Number(m[2]) };
	return validPoint(p) ? p : null;
}
const validPoint = (p: Point) =>
	Number.isFinite(p.lat) &&
	Number.isFinite(p.lng) &&
	Math.abs(p.lat) <= 90 &&
	Math.abs(p.lng) <= 180;
export const formatPoint = (p: Point) => `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`;

// ── files: `accept` and `max` are checked before bytes leave the browser (the host checks again) ──
function sizeBytes(size: string): number {
	const m = /^(\d+)(KiB|MiB|GiB|KB|MB|GB)$/.exec(size);
	if (m === null) return Infinity;
	const unit = m[2];
	const factor =
		unit === 'KiB'
			? 1024
			: unit === 'MiB'
				? 1024 ** 2
				: unit === 'GiB'
					? 1024 ** 3
					: unit === 'KB'
						? 1000
						: unit === 'MB'
							? 1000 ** 2
							: 1000 ** 3;
	return Number(m[1]) * factor;
}
const FILE_GROUPS: Readonly<Record<string, UiTextKey>> = {
	'image/*': 'valFileImage',
	'audio/*': 'valFileAudio',
	'video/*': 'valFileVideo'
};
/** A type a file input takes, in a word: `application/pdf` is PDF, `image/*` image, a spreadsheet's XLSX. */
const file_type = (type: string, t: UiTextLookup): string => {
	const group = FILE_GROUPS[type];
	if (group !== undefined) return t(group);
	if (type.includes('spreadsheetml')) return 'XLSX';
	if (type.includes('wordprocessingml')) return 'DOCX';
	return type.replace(/^.*\/(x-)?/, '').toUpperCase();
};
export function fileProblem(
	kind: KindOf<'file'>,
	file: { readonly type: string; readonly size: number; readonly name: string },
	t: UiTextLookup = default_ui_text
): string | null {
	const ok = kind.accept.some(
		(p) =>
			p === '*/*' || (p.endsWith('/*') ? file.type.startsWith(p.slice(0, -1)) : file.type === p)
	);
	if (!ok)
		return fill(t('valFileAccept'), {
			name: file.name,
			accept: kind.accept.map((type) => file_type(type, t)).join(', ')
		});
	if (file.size > sizeBytes(kind.max))
		return fill(t('valFileMax'), {
			name: file.name,
			max: kind.max.replace(/\s*([KMG])i?B$/, ' $1B')
		});
	return null;
}
/** At most 20 files per field. */
export const MAX_FILES = 20;

// ── enum and state values: the catalog's words, else the value in words ──
/** Where an enum or state value's catalog key is: `models.<model>.fields.<field>.<value>`, read through `t`. */
export type EnumScope = { t?: (key: string) => string; model?: string; field?: string };
/**
 * An enum or state value as words: its catalog key, else humanized (`not_sent` → `Not sent`, `PENDING_REVIEW` →
 * `Pending review`). An upper-case word without a vowel or with a digit stays an acronym (`SG_CPF` → `SG CPF`), as does
 * an upper-case word inside a lower-case value (`sent_to_HR`).
 */
export function enum_text(value: string, o: EnumScope = {}): string {
	if (o.t !== undefined && o.model && o.field) {
		const key = `models.${o.model}.fields.${o.field}.${value}`,
			s = o.t(key);
		if (s !== key) return s;
	}
	const caps = value === value.toUpperCase();
	const s = value
		.split(/[_\s.-]+/)
		.filter(Boolean)
		.map((w) =>
			w.length > 1 && /^[A-Z0-9]+$/.test(w) && (!caps || /\d/.test(w) || !/[AEIOUY]/.test(w))
				? w
				: w.toLowerCase()
		)
		.join(' ');
	return s.charAt(0).toUpperCase() + s.slice(1);
}

// ── display ──
/** How `format` renders a value: the enum's model and field for catalog labels, the locale, the default currency and the zone. */
export type ShowOptions = EnumScope & { locale?: string; currency?: string; zone?: string };
/** Instants read as a medium date and a short time, never seconds. */
const AT = { dateStyle: 'medium', timeStyle: 'short' } as const;
/** A `sum` of a money field (`money`, set by the boot) reads as money in that currency, else the workspace's; any other kind is itself. */
export const shownKind = (kind: Kind): Kind =>
	kind.kind === 'sum' && kind.money !== undefined
		? {
				kind: 'money',
				...(kind.money.currency === undefined ? {} : { currency: kind.money.currency })
			}
		: kind;
/** A `Value` that is a plain object (not a list): the one narrowing of the union's object arm. */
export const value_object = (v: unknown): v is { readonly [k: string]: Value } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);
/**
 * The kind an undeclared JSON value shows as: scalars by their type, objects field by field, and a list of objects as
 * one object kind over every key its items hold (so it shows as a table).
 */
export function inferKind(v: Value): Kind {
	if (typeof v === 'string') return { kind: 'text' };
	if (typeof v === 'number') return { kind: 'number' };
	if (typeof v === 'boolean') return { kind: 'bool' };
	if (Arr.isArray<Value>(v)) {
		if (v.length === 0 || !v.every(value_object)) return { kind: 'json', many: true };
		const fields: { [k: string]: Kind } = {};
		for (const item of v)
			for (const [k, held] of Object.entries(item))
				if (fields[k] === undefined || held !== null) fields[k] = inferKind(held);
		return { kind: 'object', fields, many: true };
	}
	if (value_object(v))
		return {
			kind: 'object',
			fields: Object.fromEntries(Object.entries(v).map(([k, held]) => [k, inferKind(held)]))
		};
	return { kind: 'json' };
}
/** Whether a value of this kind needs a whole row: structures, maps, code and long-form text. */
export const wideKind = (kind: Kind): boolean =>
	['object', 'record', 'union', 'json', 'custom', 'point'].includes(kind.kind) ||
	(kind.kind === 'text' &&
		(kind.format === 'cel' || kind.format === 'markdown' || field_name(kind) === 'phone'));

/** Named fields of a row as one line by kind (a record's title, a subtitle): `Q-1 · Jan 2, 2026 · On hold`; empties left out. */
export function fields_text(
	fields: Fields,
	row: { readonly [f: string]: Value | undefined },
	names: readonly string[],
	o: ShowOptions = {}
): string {
	return names
		.map((f) => {
			const kind = shownKind(fields[f] ?? { kind: 'text' });
			const currency = kind.kind === 'money' ? currencyOf(kind, row, o.currency) : o.currency;
			return format(kind, row[f] ?? null, {
				...o,
				field: f,
				...(currency === undefined ? {} : { currency })
			});
		})
		.filter(Boolean)
		.join(' · ');
}
/** One value as text in the viewer's locale; '' for none. Structured values render through `Show`, this is their summary. */
export function format(kind: Kind, value: Value | undefined, o: ShowOptions = {}): string {
	const v = value ?? null;
	const locale = o.locale ?? 'en';
	if (v === null) return '';
	if (kind.many === true)
		return Arr.isArray<Value>(v)
			? v.map((item) => format(item_kind(kind), item, o)).join(', ')
			: '';
	if (kind.kind === 'json' && kind.shape !== undefined) return format(kind.shape, v, o);
	switch (kind.kind) {
		case 'int':
		case 'number':
		case 'count':
			return typeof v === 'number' ? numberFormat(locale).format(v) : String(v);
		case 'decimal':
		case 'sum':
			return decimalText(String(v), locale);
		case 'money': {
			const c = o.currency;
			// a money with no currency (none on the row, none in the workspace) still reads at the common minor unit, 5,884.70
			return c === undefined ? decimalText(String(v), locale, 2) : moneyText(String(v), c, locale);
		}
		case 'bool':
			return v === true ? '✓' : '✗';
		// a year or a month shows as one (its stored first day would read as a day)
		case 'date':
			return kind.precision === 'year'
				? String(v).slice(0, 4)
				: kind.precision === 'month'
					? dateTimeText(new Date(`${String(v).slice(0, 7)}-01T00:00:00Z`), locale, {
							timeZone: 'UTC',
							month: 'long',
							year: 'numeric'
						})
					: dateText(String(v), locale);
		case 'instant':
			return instantText(String(v), locale, o.zone, kind.precision);
		case 'time':
			return String(v).slice(0, kind.precision === 'hour' ? 2 : 5);
		case 'period': {
			if (!value_object(v)) return '';
			const temporal: Kind =
				kind.of === 'date'
					? { kind: 'date', ...(kind.precision === undefined ? {} : { precision: kind.precision }) }
					: {
							kind: 'instant',
							...(kind.precision === undefined ? {} : { precision: kind.precision })
						};
			const at = (x: Value | undefined) =>
				x === null || x === undefined ? '…' : format(temporal, x, o);
			const end = v[kind.of === 'date' ? 'to' : 'end'];
			// Instant periods exclude their end; coarse labels name the last covered unit.
			const last =
				kind.of === 'instant' &&
				kind.precision &&
				typeof end === 'string' &&
				Number.isFinite(Date.parse(end))
					? new Date(Date.parse(end) - 1).toISOString()
					: end;
			const from = at(v[kind.of === 'date' ? 'from' : 'start']),
				to = at(last);
			return (kind.precision === 'month' || kind.precision === 'year') &&
				from === to &&
				from !== '…'
				? from
				: `${from} – ${to}`;
		}
		case 'enum':
		case 'state':
			return (Arr.isArray(v) ? v : [v]).map((x) => enum_text(String(x), o)).join(', ');
		case 'text':
			return Arr.isArray(v) ? v.join(', ') : String(v);
		case 'point':
			return isPoint(v) ? formatPoint(v) : '';
		case 'file':
			return (Arr.isArray(v) ? v : [v])
				.filter(isFile)
				.map((f) => f.name)
				.join(', ');
		case 'vector':
			return Arr.isArray(v) ? `[${v.length}]` : '';
		case 'json':
		case 'custom':
		case 'object':
		case 'union':
		case 'record':
			return value_object(v) && typeof v['label'] === 'string' ? v['label'] : JSON.stringify(v);
		default:
			return String(v);
	}
}
/** One native value as text, shared by views and kind renderers. */
export function format_value(value: Value | undefined, locale = 'en'): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'boolean') return value ? '✓' : '✗';
	if (typeof value === 'number') return numberFormat(locale).format(value);
	if (typeof value === 'string')
		return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)
			? dateTimeText(new Date(value), locale, AT)
			: value;
	if (Arr.isArray<Value>(value)) return value.map((item) => format_value(item, locale)).join(', ');
	if (!value_object(value)) return String(value);
	if ('from' in value || 'start' in value)
		return `${format_value(value['from'] ?? value['start'], locale)} – ${format_value(value['to'] ?? value['end'], locale) || '…'}`;
	if (isPoint(value)) return `${value.lat}, ${value.lng}`;
	if (isFile(value)) return value.name;
	if ('model' in value && typeof value['id'] === 'string') return value['id'];
	return JSON.stringify(value);
}
function decimalText(s: string, locale: string, pad = 0): string {
	// exact: format the integer part through Intl, keep the fraction digits as written, trailing zeros trimmed (money pads to its minor digits)
	const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
	if (m === null) return s;
	const frac = (m[3] ?? '').replace(/0+$/, '').padEnd(pad, '0');
	return `${m[1]}${numberFormat(locale).format(BigInt(m[2] ?? '0'))}${frac === '' ? '' : decimalSeparator(locale) + frac}`;
}
/** Money reads the same everywhere: `SGD 1,234.50`, the code, a space, the amount at the currency's minor digits. */
const moneyText = (s: string, currency: string, locale: string) =>
	`${currency} ${decimalText(s, locale, minorDigits(currency))}`;
function instantText(s: string, locale: string, zone?: string, precision?: string): string {
	const options: Intl.DateTimeFormatOptions =
		precision === 'year'
			? { year: 'numeric' }
			: precision === 'month'
				? { year: 'numeric', month: 'long' }
				: precision === 'day' || precision === 'week'
					? { dateStyle: 'medium' }
					: precision === 'hour'
						? { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric' }
						: AT;
	return dateTimeText(new Date(s), locale, zone ? { ...options, timeZone: zone } : options);
}
function dateText(s: string, locale: string): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
	if (m === null) return s;
	// a calendar date has no zone: format it at UTC so it never shifts a day
	return dateTimeText(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))), locale, {
		timeZone: 'UTC',
		dateStyle: 'medium'
	});
}

/**
 * Normalizes a typed or pasted numeric string across locales before stripping grouping separators:
 * - When both `.` and `,` appear, the last one is treated as the decimal separator and the other as grouping
 *   (`"1,234.50"` → `"1234.50"`, `"1.234,50"` → `"1234.50"`).
 * - When a single `,` appears with no `.`, it becomes `.` whenever `locale` uses `,` as its decimal separator or the
 *   value does not match strict thousands grouping (`"12,50"` → `"12.50"`, `"0,125"` → `"0.125"`, `"12,"` → `"12."`).
 * - Multiple commas (or strict thousands grouping in dot-decimal locales) are stripped as grouping separators.
 */
export function normalizeDecimalInput(raw: string, locale?: string): string {
	const stripped = raw.trim().replace(/[\s_\u00A0\u202F']/g, '');
	if (stripped === '') return '';
	const lastComma = stripped.lastIndexOf(',');
	const lastDot = stripped.lastIndexOf('.');
	let s = stripped;
	if (lastComma !== -1 && lastDot !== -1) {
		if (lastComma > lastDot) {
			const commaCount = stripped.split(',').length - 1;
			s =
				commaCount === 1
					? stripped.replace(/\./g, '').replace(',', '.')
					: stripped.replace(/,/g, '');
		} else {
			s = stripped.replace(/,/g, '');
		}
	} else if (lastComma !== -1) {
		const parts = stripped.split(',');
		if (parts.length === 2) {
			const [head = '', tail = ''] = parts;
			const localeComma = locale !== undefined && decimalSeparator(locale) === ',';
			const strictThousands = /^-?[1-9]\d{0,2}$/.test(head) && /^\d{3}$/.test(tail);
			s = localeComma || !strictThousands ? `${head}.${tail}` : `${head}${tail}`;
		} else {
			s = stripped.replace(/,/g, '');
		}
	}
	return s.replace(/^(-?)\./, '$10.');
}

// ── parsing typed text (text-shaped editors) ──
export type Parsed = { value: Value } | { error: string };
export function parse(
	kind: Kind,
	text: string,
	ui: UiTextLookup = default_ui_text,
	locale?: string
): Parsed {
	const t = text.trim();
	if (t === '') return { value: null };
	switch (kind.kind) {
		case 'int':
			return /^-?\d+$/.test(t) ? { value: Number(t) } : { error: ui('valExpectedInt') };
		case 'number': {
			const s = normalizeDecimalInput(t, locale);
			return s !== '' && Number.isFinite(Number(s))
				? { value: Number(s) }
				: { error: ui('valExpectedNumber') };
		}
		case 'decimal':
		case 'money': {
			// a typed leading point or locale decimal comma is normalized before validation ('.56' → '0.56', '12,50' → '12.50')
			const s = normalizeDecimalInput(t, locale);
			if (!/^-?\d+(\.\d+)?$/.test(s)) return { error: ui('valExpectedDecimal') };
			const scale = kind.kind === 'decimal' ? kind.scale : undefined;
			if (scale !== undefined && (s.split('.')[1]?.length ?? 0) > scale)
				return { error: fill(ui('valMaxDecimals'), { scale }) };
			return { value: s };
		}
		case 'point': {
			const p = parsePoint(t);
			return p === null ? { error: ui('valExpectedPoint') } : { value: p };
		}
		default:
			return { value: t };
	}
}
/** A money amount's minor-unit check, or its declared scale's (the column's CHECK). */
export function moneyProblem(
	amount: string,
	currency: string | undefined,
	scale?: number,
	t: UiTextLookup = default_ui_text
): string | null {
	const places = amount.split('.')[1]?.replace(/0+$/, '').length ?? 0;
	if (scale !== undefined) return places > scale ? fill(t('valMaxDecimals'), { scale }) : null;
	if (currency === undefined) return null;
	const d = minorDigits(currency);
	return places > d ? fill(t('valCurrencyDecimals'), { currency, digits: d }) : null;
}

// ── advisory validation, same wording as decode ──
/** Whether a field must be given a value: not optional, no default fills it, and neither derived nor a state's. */
export const required = (kind: Kind): boolean =>
	kind.optional !== true &&
	kind.default === undefined &&
	!KINDS[kind.kind].derived &&
	kind.kind !== 'state';
export function problem(
	kind: Kind,
	value: Value | undefined,
	t: UiTextLookup = default_ui_text
): string | null {
	const v = value ?? null;
	if (
		v === null ||
		(Arr.isArray<Value>(v) && v.length === 0 && (kind.kind === 'file' || kind.many === true))
	) {
		if (!required(kind)) return null;
		return kind.many === true && kind.kind !== 'file' && (kind.min_items ?? 0) === 0 && v !== null
			? null
			: t('valRequired');
	}
	if (kind.many === true) {
		if (!Arr.isArray<Value>(v)) return t('valExpectedList');
		if (
			(kind.min_items !== undefined && v.length < kind.min_items) ||
			(kind.max_items !== undefined && v.length > kind.max_items)
		)
			return t('valWrongItemCount');
		return null;
	}
	const range = (n: number, k: { min?: number; max?: number }) =>
		(k.min !== undefined && n < k.min) || (k.max !== undefined && n > k.max)
			? t('valOutOfRange')
			: null;
	switch (kind.kind) {
		case 'text':
			if (typeof v !== 'string') return t('valExpectedText');
			if (kind.max !== undefined && v.length > kind.max)
				return fill(t('valMaxChars'), { max: kind.max });
			if (kind.format === 'email' && !/^[^@\s]+@[^@\s]+$/.test(v)) return t('valExpectedEmail');
			if (kind.format === 'url' && !URL.canParse(v)) return t('valExpectedUrl');
			if (kind.format === 'phone' && !/^\+?[\d\s()-]{5,}$/.test(v)) return t('valExpectedPhone');
			return null;
		case 'int':
			return typeof v !== 'number' || !Number.isInteger(v) ? t('valExpectedInt') : range(v, kind);
		case 'number':
			return typeof v !== 'number' || !Number.isFinite(v) ? t('valExpectedNumber') : range(v, kind);
		case 'decimal': {
			const p = parse(kind, String(v), t);
			return 'error' in p ? p.error : range(Number(String(v)), kind);
		}
		case 'money':
			return /^-?\d+(\.\d+)?$/.test(String(v)) ? null : t('valExpectedDecimal');
		case 'date':
			return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? null : t('valExpectedDate');
		case 'instant':
			return Number.isNaN(Date.parse(String(v))) ? t('valExpectedInstant') : null;
		case 'enum':
			return kind.values.includes(String(v))
				? null
				: fill(t('valExpectedOneOf'), { values: kind.values.join(', ') });
		case 'period': {
			if (!value_object(v)) return t('valExpectedPeriod');
			const [a, b] = kind.of === 'date' ? [v['from'], v['to']] : [v['start'], v['end']];
			if (a === null || a === undefined) return t('valPeriodNeedsStart');
			// empty or inverted periods are refused: a date period is inclusive, an instant one closed-open
			if (
				b !== null &&
				b !== undefined &&
				(kind.of === 'date'
					? String(b) < String(a)
					: Date.parse(String(b)) <= Date.parse(String(a)))
			)
				return t('valPeriodInverted');
			return null;
		}
		case 'point':
			return isPoint(v) && validPoint(v) ? null : t('valExpectedPoint');
		case 'file':
			return (Arr.isArray<Value>(v) ? v.length > MAX_FILES : false)
				? fill(t('valMaxFiles'), { max: MAX_FILES })
				: null;
		default:
			return null;
	}
}
/** Every problem of a structured value by dotted path (`lines.0.amount`), as decode reports them. */
export function problems(
	kind: Kind,
	value: Value | undefined,
	at = '',
	t: UiTextLookup = default_ui_text
): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (k: Kind, v: Value | undefined, path: string) => {
		const p = problem(k, v, t);
		if (p !== null) {
			out.set(path, p);
			return;
		}
		const x = v ?? null;
		if (x === null) return;
		const object = value_object(x) ? x : null;
		const join = (key: string | number) => (path === '' ? String(key) : `${path}.${key}`);
		if (k.many === true && Arr.isArray<Value>(x))
			x.forEach((item, i) => walk(item_kind(k), item, join(i)));
		else if (k.kind === 'object' && object !== null)
			for (const [f, fk] of Object.entries(k.fields)) walk(fk, object[f], join(f));
		else if (k.kind === 'json' && k.shape !== undefined) walk(k.shape, x, path);
		else if (k.kind === 'record' && object !== null)
			for (const [key, item] of Object.entries(object)) walk(k.of, item, join(key));
		else if (k.kind === 'union' && 'arms' in k && object !== null) {
			const arm = k.arms[String(object[k.by])];
			if (arm === undefined)
				out.set(
					join(k.by),
					fill(t('valExpectedOneOf'), { values: Object.keys(k.arms).join(', ') })
				);
			else for (const [f, fk] of Object.entries(arm)) walk(fk, object[f], join(f));
		}
	};
	walk(kind, value, at);
	return out;
}

/** The value a new form starts from: the literal default, else empty (a clock `{ var }` default fails its kind's decode and stays to the host). */
export function initial(kind: Kind): Value {
	const d = kind.default;
	if (d !== undefined) {
		const schema = input_schema(kind);
		if (Schema.is(schema)(d)) return d;
		const result = Schema.decodeUnknownResult(schema)(d);
		if (Result.isSuccess(result)) return result.success;
	}
	if (kind.many === true) return [];
	switch (kind.kind) {
		case 'state':
			return kind.initial;
		case 'object':
			return kind.optional
				? null
				: Object.fromEntries(Object.entries(kind.fields).map(([f, k]) => [f, initial(k)]));
		case 'record':
			return kind.optional ? null : {};
		case 'bool':
			return kind.optional ? null : false;
		default:
			return null;
	}
}
/** A union value switched to another arm: the tag, then each of that arm's fields at its initial value. */
export function armValue(kind: Extract<KindOf<'union'>, { by: string }>, tag: string): Value {
	return {
		[kind.by]: tag,
		...Object.fromEntries(Object.entries(kind.arms[tag] ?? {}).map(([f, k]) => [f, initial(k)]))
	};
}

/** An arc's value (a polymorphic relation): `{ model, id }`, as the engine reads and writes it. */
export const arcOf = (x: Value | undefined): { model: string; id: string } | null =>
	value_object(x) && typeof x['model'] === 'string' && typeof x['id'] === 'string'
		? { model: x['model'], id: x['id'] }
		: null;
/** State edges out of `from` (the state machine's `to`), for a badge's move menu. */
export const edgesFrom = (kind: KindOf<'state'>, from: string): readonly string[] =>
	kind.states[from]?.to ?? [];
/** A stable tone per state name, so the same state reads the same colour on every page. */
const SUCCESS = /^(approv|done|complet|paid|won|closed|activ|sealed|sent|accept|confirm|deliver)/;
export function tone(state: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
	const words = state
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
	const any = (re: RegExp) => words.some((w) => re.test(w));
	// a negation first, so `inactive`, `unpaid` and `not_sent` never read as a success
	if (
		words.some(
			(w) =>
				w === 'not' ||
				w === 'non' ||
				(/^(un|in|non)/.test(w) && SUCCESS.test(w.replace(/^(un|in|non)/, '')))
		)
	)
		return 'neutral';
	if (any(/^(draft|new|open$|pending|queued|skip)/)) return 'neutral'; // `open`, never `opened` (an email read)
	if (any(/^(reject|cancel|void|fail|lost|declin|terminat|block|bounc|complain|undeliver)/))
		return 'danger';
	if (any(SUCCESS)) return 'success';
	if (any(/^(hold|review|wait|overdue|expir|chang|defer)/)) return 'warning';
	return 'info';
}

/** `like` over the label's text and patterned `seq` fields: the search of a model that declares no `search.text`; none when nothing is typed or searchable. */
export const likePattern = (text: string): string =>
	`%${text
		.trim()
		.split(/\s+/)
		.map((word) => word.replace(/[%_\\]/g, '\\$&'))
		.join('%')}%`;
export function likeWhere(
	target: { readonly fields: Fields } | undefined,
	labels: readonly string[],
	q: string
): Json | undefined {
	const text = q.trim();
	const searchable = labels.filter((f) => {
		const k = target?.fields[f];
		return k === undefined || k.kind === 'text' || (k.kind === 'seq' && k.pattern !== undefined);
	});
	return text === '' || searchable.length === 0
		? undefined
		: { or: searchable.map((f) => ({ [f]: { like: likePattern(text) } })) };
}
/**
 * A picker's read request root layer (`query({ [of]: picker_read(…) })`): the target's `search.text` when it declares one, else `like` over the label's text and
 * patterned `seq` fields; sorted by `order_by`, else by the first sortable label field (a typed search ranks instead).
 */
export function picker_read(
	target: { readonly search?: readonly string[]; readonly fields: Fields } | undefined,
	labels: readonly string[],
	o: {
		where?: Json | undefined;
		order_by?: Json | undefined;
		limit: number;
		as_of?: 'approved' | undefined;
	},
	q: string
): { readonly [k: string]: Json } {
	const text = q.trim(),
		indexed = (target?.search?.length ?? 0) > 0;
	const w = indexed ? undefined : likeWhere(target, labels, q);
	const like = w === undefined ? [] : [w];
	const all: Json[] = [...(o.where === undefined ? [] : [o.where]), ...like];
	const label = labels.find((f) => {
		const k = target?.fields[f];
		return k !== undefined && sortable(k);
	});
	const order_by =
		o.order_by ??
		((indexed && text !== '') || label === undefined ? undefined : { [label]: 'asc' });
	return {
		fields: [...labels],
		limit: o.limit,
		...(all.length === 0 ? {} : { where: all.length === 1 ? (all[0] ?? {}) : { and: all } }),
		...(order_by === undefined ? {} : { order_by }),
		...(indexed && text !== '' ? { search: text } : {}),
		...(o.as_of === undefined ? {} : { as_of: o.as_of })
	};
}
