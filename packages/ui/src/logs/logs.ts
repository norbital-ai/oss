// Shared compact log viewer model: row types, semantic tone mapping, compact timestamp formatting,
// client-side density histogram bucketing, JSON payload syntax preview, and JSONL/CSV serialization.
import type { Json } from '@norbital-ai/store';
import type { Value } from '@norbital-ai/store/kind';
import { Result } from 'effect';
import { lazy } from '../utilities/lazy.svelte.js';

/** One log level. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Semantic row tone mapped to Layer 2 CSS variables (never raw hex or `dark:` overrides). */
export type LogTone = 'info' | 'good' | 'warn' | 'error';

/** Timestamp display style in the `⋮` options menu. */
export type LogTimeFormat = 'compact' | 'relative' | 'utc';

/** Client-side sort order of loaded rows. */
export type LogSortOrder = 'newest' | 'oldest';

/** Pivot filter requested from an inspector metadata row (e.g. "Filter by this invocation"). */
export type LogPivot = {
	readonly field: string;
	readonly op?: 'eq' | 'in' | 'like';
	readonly value: string;
	readonly label?: string;
};

/** One structured metadata row shown in `<LogInspector>` with optional Copy and Pivot-filter controls. */
export type LogMetaItem = {
	readonly key: string;
	readonly label: string;
	readonly value: string;
	readonly mono?: boolean;
	readonly copy?: string;
	readonly pivot?: LogPivot;
};

/** One consumer-supplied navigation or domain action button shown in `<LogInspector>`. */
export type LogViewerAction = {
	readonly label: string;
	readonly icon?: string;
	readonly href?: string;
	readonly on_click?: () => void;
};

/** One custom column between Level and Message. */
export type LogViewerColumn = {
	readonly key: string;
	readonly label: string;
	readonly width?: string;
	readonly hide_narrow?: boolean;
};

/** One row rendered by `<LogViewer>`. */
export type LogViewerEntry = {
	readonly id: string;
	readonly at: string | number;
	readonly level: LogLevel;
	/** Semantic row tone; defaults from `level`. */
	readonly tone?: LogTone;
	/** Short uppercase tag rendered in the Level column; defaults from `level`. */
	readonly tag?: string;
	/** Optional repeat count pill rendered at row end (e.g. `(3)`). */
	readonly count?: number;
	/** Source column value (connection name, automation, run, peer). */
	readonly source?: string | null;
	/** Event column value (e.g. `connection.state`, `run.failed`). */
	readonly event?: string | null;
	/** Primary single-line or wrapped message text. */
	readonly message: string;
	/** Additional column values keyed by `LogViewerColumn.key`. */
	readonly columns?: Readonly<Record<string, string | null | undefined>>;
	/** Structured metadata shown in `<LogInspector>`. */
	readonly meta?: readonly LogMetaItem[];
	/** Structured JSON payload rendered via `<StructuredData>` in `<LogInspector>`. */
	readonly payload?: Value;
	/** Consumer navigation/action buttons shown in `<LogInspector>`. */
	readonly actions?: readonly LogViewerAction[];
	/** Row field map evaluated by local `ViewPopover` filters when filtering loaded rows client-side. */
	readonly fields?: Readonly<Record<string, Value>>;
	/** Raw JSON record emitted for JSONL export (defaults to normalized entry object). */
	readonly raw?: Json;
};

/** One client-side density bar bucket computed from the loaded rows' timestamps. */
export type LogDensityBucket = {
	readonly start: number;
	readonly end: number;
	readonly total: number;
	readonly warn: number;
	readonly error: number;
};

/** Compact row height in px (`py-1` + `leading-5` = 28px). */
export const ROW_HEIGHT = 28;

/** Virtualization threshold: render directly at or below 100 rows, virtualize above. */
export const VIRTUAL_THRESHOLD = 100;

/** A preview never highlights more than this many characters: the line truncates long before. */
const PREVIEW = 400;

/** One highlighted run of a preview; `cls` is empty for unstyled text. */
export type LogToken = { readonly text: string; readonly cls: string };

// the JSON parser loads with the first payload shown: until then a payload is one plain run
const payload = lazy(() => import('./log-tokens.js'));

/**
 * A message's one-line preview: its lead text, then its trailing JSON payload (also one JSON-encoded as a string)
 * compacted and highlighted. A message without a JSON payload is a single plain run.
 */
export function logPreview(message: string): readonly LogToken[] {
	const at = message.search(/[[{"]/);
	const value =
		at < 0
			? undefined
			: Result.getOrUndefined(
					Result.try(() => {
						const parsed: unknown = JSON.parse(message.slice(at));
						if (typeof parsed !== 'string') return parsed;
						const inner: unknown = JSON.parse(parsed);
						return inner;
					})
				);
	if (value === null || typeof value !== 'object')
		return [{ text: message.slice(0, PREVIEW), cls: '' }];
	const json = JSON.stringify(value).slice(0, PREVIEW);
	return [
		{ text: message.slice(0, at), cls: '' },
		...(payload()?.json_tokens(json) ?? [{ text: json, cls: '' }])
	];
}

/** Semantic tone for a log row. */
export const toneOf = (entry: Pick<LogViewerEntry, 'level' | 'tone'>): LogTone =>
	entry.tone ?? (entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : 'info');

/** Short uppercase label for a log row's Level/Status column. */
export const tagOf = (entry: Pick<LogViewerEntry, 'level' | 'tag'>): string =>
	entry.tag ??
	(entry.level === 'error'
		? 'ERR'
		: entry.level === 'warn'
			? 'WARN'
			: entry.level === 'debug'
				? 'DBG'
				: 'INFO');

/** Converts a log timestamp to epoch milliseconds (returns `NaN` if unparseable). */
export const timestampMs = (at: string | number): number =>
	typeof at === 'number' ? at : Date.parse(at);

const MONTHS = [
	'JAN',
	'FEB',
	'MAR',
	'APR',
	'MAY',
	'JUN',
	'JUL',
	'AUG',
	'SEP',
	'OCT',
	'NOV',
	'DEC'
] as const;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Formatted calendar date, clock time, UTC ISO string, and tooltip title for a log timestamp. */
export type FormattedLogTime = {
	readonly date: string;
	readonly time: string;
	readonly iso: string;
	readonly title: string;
};

/** Formats a log entry timestamp for compact local, relative, or UTC ISO display, with full ISO + local tooltip. */
export function formatLogTime(
	at: string | number,
	format: LogTimeFormat,
	locale = 'en',
	nowMs = Date.now()
): FormattedLogTime {
	const ms = timestampMs(at);
	if (!Number.isFinite(ms)) {
		const raw = String(at);
		return { date: '', time: raw, iso: raw, title: raw };
	}
	const d = new Date(ms);
	const iso = d.toISOString();
	const localFull = d.toLocaleString(locale, {
		year: 'numeric',
		month: 'short',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: false
	});
	const title = `${iso} · ${localFull}`;
	if (format === 'utc') {
		return {
			date: iso.slice(0, 10),
			time: iso.slice(11, 22) + 'Z',
			iso,
			title
		};
	}
	if (format === 'relative') {
		const diffSec = Math.round((nowMs - ms) / 1000);
		const abs = Math.abs(diffSec);
		const suffix = diffSec >= 0 ? 'ago' : 'ahead';
		const rel =
			abs < 5
				? 'just now'
				: abs < 60
					? `${abs}s ${suffix}`
					: abs < 3600
						? `${Math.floor(abs / 60)}m ${suffix}`
						: abs < 86400
							? `${Math.floor(abs / 3600)}h ${suffix}`
							: `${Math.floor(abs / 86400)}d ${suffix}`;
		return { date: '', time: rel, iso, title };
	}
	const mon = MONTHS[d.getMonth()] ?? 'JAN';
	const day = pad2(d.getDate());
	const hh = pad2(d.getHours());
	const mm = pad2(d.getMinutes());
	const ss = pad2(d.getSeconds());
	const cs = pad2(Math.floor(d.getMilliseconds() / 10));
	return {
		date: `${mon} ${day}`,
		time: `${hh}:${mm}:${ss}.${cs}`,
		iso,
		title
	};
}

/** Computes client-side density histogram buckets from loaded rows' timestamps. Returns `[]` for `< 2` valid rows. */
export function densityBuckets(
	entries: readonly LogViewerEntry[],
	bucketCount = 48
): readonly LogDensityBucket[] {
	if (entries.length < 2 || bucketCount < 1) return [];
	let min = Infinity;
	let max = -Infinity;
	const samples: { ms: number; tone: LogTone }[] = [];
	for (const entry of entries) {
		const ms = timestampMs(entry.at);
		if (!Number.isFinite(ms)) continue;
		if (ms < min) min = ms;
		if (ms > max) max = ms;
		samples.push({ ms, tone: toneOf(entry) });
	}
	if (samples.length < 2) return [];
	const span = Math.max(1, max - min);
	const step = span / bucketCount;
	const counts = Array.from({ length: bucketCount }, (_, i) => ({
		start: Math.round(min + i * step),
		end: Math.round(min + (i + 1) * step),
		total: 0,
		warn: 0,
		error: 0
	}));
	for (const sample of samples) {
		const index = Math.min(bucketCount - 1, Math.max(0, Math.floor((sample.ms - min) / step)));
		const bucket = counts[index];
		if (bucket === undefined) continue;
		bucket.total++;
		if (sample.tone === 'error') bucket.error++;
		else if (sample.tone === 'warn') bucket.warn++;
	}
	return counts;
}

/** Formats an epoch ms timestamp as short `HH:MM:SS` tick label for the density strip. */
export function densityTick(ms: number): string {
	const d = new Date(ms);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Serializes entries to newline-delimited JSON (JSONL). */
export function entriesToJsonl(entries: readonly LogViewerEntry[]): string {
	return entries
		.map((entry) =>
			JSON.stringify(
				entry.raw ?? {
					id: entry.id,
					at: typeof entry.at === 'number' ? new Date(entry.at).toISOString() : entry.at,
					level: entry.level,
					...(entry.source ? { source: entry.source } : {}),
					...(entry.event ? { event: entry.event } : {}),
					message: entry.message,
					...(entry.payload === undefined ? {} : { payload: entry.payload })
				}
			)
		)
		.join('\n');
}

const csvCell = (value: string): string =>
	/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

/** Serializes entries to RFC 4180 CSV with UTF-8 BOM-free header. */
export function entriesToCsv(
	entries: readonly LogViewerEntry[],
	columns: readonly LogViewerColumn[]
): string {
	const header = ['time', 'level', ...columns.map((c) => c.key), 'message'];
	const lines = [header.map(csvCell).join(',')];
	for (const entry of entries) {
		const iso =
			typeof entry.at === 'number'
				? new Date(entry.at).toISOString()
				: Number.isFinite(Date.parse(entry.at))
					? new Date(Date.parse(entry.at)).toISOString()
					: String(entry.at);
		const cells = [
			iso,
			tagOf(entry),
			...columns.map((col) => {
				const explicit = entry.columns?.[col.key];
				if (explicit !== undefined && explicit !== null) return explicit;
				if (col.key === 'source') return entry.source ?? '';
				if (col.key === 'event') return entry.event ?? '';
				return '';
			}),
			entry.message
		];
		lines.push(cells.map(csvCell).join(','));
	}
	return lines.join('\n');
}

/** Builds a flat field map for local `ViewPopover` condition matching on a `LogViewerEntry`. */
export function entryFilterFields(entry: LogViewerEntry): Readonly<Record<string, Value>> {
	const iso = typeof entry.at === 'number' ? new Date(entry.at).toISOString() : String(entry.at);
	const base: Record<string, Value> = {
		level: entry.level,
		at: iso,
		source: entry.source ?? null,
		event: entry.event ?? null,
		message: entry.message
	};
	if (entry.columns !== undefined) {
		for (const [key, val] of Object.entries(entry.columns)) {
			base[key] = val ?? null;
		}
	}
	if (entry.fields !== undefined) {
		for (const [key, val] of Object.entries(entry.fields)) {
			base[key] = val;
		}
	}
	return base;
}
