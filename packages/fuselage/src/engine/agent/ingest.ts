// Every file the agent reads is one canonical form, sanitised HTML (one block element per line) and its images,
// made by the host's ingest port (Norbital Convert, and the host's transcript of a scanned page): no reader here; audio is Convert's diarised
// transcript, and a spreadsheet, CSV or JSON is `data` (typed cells, no HTML). An image is its own `<img>` and plain text
// its own lines. This module routes a file, renders those two, derives a document's index and an audio transcript from
// its HTML, keeps the shared cache (`ingest/<sha256>/…` in the file store) and windows a stored ingest by line.
import { Deferred, Effect, Option, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import {
	IngestIndexSchema,
	type IngestIndex,
	type Transcript
} from '../../decl/runtime/facilities.ts';
import { type Ingested, uuidv7 } from '@norbital-ai/host-api';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import type { LiveShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import type { Files } from '../ports.ts';
import { row } from '../system/rows.ts';
import { size } from './context.ts';
import { given } from './json.ts';
import { sequenceRanges } from './request.ts';
import { attachmentMime, convertedTypes, SVG } from '../../protocol/attachments.ts';
export { isArchive, isWorkbook } from '../../protocol/attachments.ts';

export const TEXT_MIME = /^(text\/|application\/(json|csv|xml|[\w.-]+\+(json|xml))$)/;

/** What a file with no parser answers: its name, type and size, and that it is binary. */
export const unparsed = (name: string, mime: string, size: number) =>
	`${name} (${mime || 'unknown type'}, ${size.toLocaleString('en-US')} bytes): binary; no parser for this format.`;

/** An unknown type at most this large is looked at: UTF-8 text without a NUL is read as text. */
export const TEXT_SNIFF_BYTES = 16 * 1024 * 1024;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
/** Whether `bytes` is valid UTF-8. */
export const isValidUtf8 = (bytes: Uint8Array): boolean => {
	try {
		utf8Decoder.decode(bytes);
		return true;
	} catch {
		return false;
	}
};
/** The control characters text may hold: tab, line feed, form feed, carriage return and escape. Any other is binary. */
const TEXT_CONTROLS = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x1b]);
export const isUtf8Text = (bytes: Uint8Array) =>
	!bytes.some((b) => b < 0x20 && !TEXT_CONTROLS.has(b)) && isValidUtf8(bytes);
/** How a file is read: by Convert (a document; audio as a transcript; a video's frames), here (an image, plain text), or not at all. */
export type Route = 'convert' | 'image' | 'text' | 'audio' | 'video' | 'unsupported';
/** By media type, then (for an unnamed type) by extension. `audio/mp4` (m4a) is audio. */
export function route(type: string, name: string): Route {
	const mime = attachmentMime(type, name);
	if (convertedTypes.has(mime)) return 'convert';
	if (mime === SVG) return 'text';
	if (mime.startsWith('image/')) return 'image';
	if (mime.startsWith('audio/')) return 'audio';
	if (mime.startsWith('video/')) return 'video';
	if (TEXT_MIME.test(mime)) return 'text';
	return 'unsupported';
}

const esc = (s: string) =>
	s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
const local = (html: string, bytes: number, images: Ingested['images'] = []): Ingested => ({
	kind: 'document',
	html,
	images,
	meta: { stats: { pages: null, bytes, cpuMs: 0, wallMs: 0 } }
});
export const sourceLines = (text: string): string[] =>
	text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);

/** Plain text as itself: each line one paragraph, so line n of the HTML is line n of the file. */
export const textIngest = (bytes: Uint8Array): Ingested =>
	local(
		sourceLines(new TextDecoder().decode(bytes))
			.map((line) => `<p>${esc(line)}</p>`)
			.join('\n'),
		bytes.length
	);
/** An image as one reference to itself: the model reads its pixels. */
export function imageIngest(file: { name: string; mime: string; bytes: Uint8Array }): Ingested {
	const name = `image-1.${file.mime.split('/')[1]?.replace(/\W.*$/, '') || 'png'}`;
	return local(`<img src="${name}" alt="${esc(file.name)}">`, file.bytes.length, [
		{ name, mime: file.mime, bytes: file.bytes }
	]);
}

// ── what the HTML holds ──
const attr = (line: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(line)?.[1];
const unescaped = (text: string) =>
	text.replace(/&(amp|lt|gt|quot);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[e] ?? '');
const plain = (html: string) => unescaped(html.replace(/<[^>]+>/g, ''));
const SECTION = /^<section data-(page|slide|speaker)="([^"]*)"/;
/** Convert's line for a PDF page read for its text that has none: a scan, or a drawing. */
const NO_TEXT = '<p>No text on this page.</p>';
/** The first `parts` that fit in `budget` characters, joined; `…` stands for the rest. */
const joined = (parts: readonly string[], separator: string, budget: number): string => {
	const kept: string[] = [];
	let length = 0;
	for (const part of parts) {
		if (length + part.length > budget) return [...kept, '…'].join(separator);
		kept.push(part);
		length += part.length + separator.length;
	}
	return kept.join(separator);
};
/** Page numbers as ranges, up to what an index line holds: 1–3, 9, … */
const pageRanges = (pages: readonly number[]) =>
	joined(
		sequenceRanges(pages).map(([first, last]) => (first === last ? `${first}` : `${first}–${last}`)),
		', ',
		298
	);
/** The level of a page's, slide's or speaker's entry in an outline, below every heading's. */
const SECTION_LEVEL = 7;
type Entry = { title: string; level: number; from: number; to: number };
/** What a line opens, with its entry in the outline: a section, or a heading, which runs to the document's end until `indexOf` finds the next. */
type Mark = { readonly kind: string; readonly value: string; readonly entry: Entry };
const markOf = (line: string, from: number, to: number, end: number): Mark[] => {
	const [, level, heading] = /^<h([1-6])>(.*)<\/h\1>$/.exec(line) ?? [];
	if (heading !== undefined)
		return [
			{ kind: 'heading', value: '', entry: { title: plain(heading), level: Number(level), from, to: end } }
		];
	const [, kind, value = ''] = SECTION.exec(line) ?? [];
	if (kind === undefined) return [];
	const said = /<time>([^<]*)<\/time>/.exec(line)?.[1] ?? '';
	const title =
		kind === 'speaker' ? `${value} ${said}`.trim() : `${kind === 'page' ? 'Page' : 'Slide'} ${value}`;
	return [{ kind, value, entry: { title, level: SECTION_LEVEL, from, to } }];
};
/** The marks' entries in order; a speaker's consecutive segments are one. */
const outlineOf = (marks: readonly Mark[]): Entry[] => {
	const outline: Entry[] = [];
	for (const [k, { kind, value, entry }] of marks.entries()) {
		const before = marks[k - 1],
			last = outline.at(-1);
		if (last !== undefined && kind === 'speaker' && before?.kind === kind && before.value === value)
			last.to = entry.to;
		else outline.push(entry);
	}
	return outline;
};
/** A document's index from its HTML: lines, page and slide counts, outline with line ranges, tables and image names. */
export function indexOf(html: string): IngestIndex {
	const lines = html.split('\n'),
		spans = blocks(lines);
	const marks = lines.flatMap((line, i) =>
		markOf(line, i + 1, spans[i]?.[1] ?? i + 1, lines.length)
	);
	const outline = outlineOf(marks),
		pages = marks.filter(({ kind }) => kind === 'page');
	// a heading runs to the line before the next heading at its level or above
	for (const [k, entry] of outline.entries())
		if (entry.level < SECTION_LEVEL) {
			const next = outline.find((x, j) => j > k && x.level <= entry.level);
			entry.to = next === undefined ? lines.length : next.from - 1;
		}
	const textless = pages.filter(({ entry }) => lines[entry.from]?.trim() === NO_TEXT);
	return {
		lines: lines.length,
		pages: pages.length,
		slides: marks.filter(({ kind }) => kind === 'slide').length,
		outline,
		tables: html.match(/<table\b/g)?.length ?? 0,
		images: [...new Set(imageNames(html))],
		...(textless.length === 0
			? {}
			: { no_text: pageRanges(textless.map(({ value }) => Number(value))) })
	};
}
/** An audio ingest's transcript from its speaker sections (none: not a recording); its length is the last segment's end. */
export function transcriptOf(html: string): Transcript | undefined {
	const segments = html.split('\n').flatMap((line) => {
		const speaker = line.startsWith('<section ') ? attr(line, 'data-speaker') : undefined;
		if (speaker === undefined) return [];
		return [
			{
				speaker: plain(speaker),
				start: Number(attr(line, 'data-start') ?? 0),
				end: Number(attr(line, 'data-end') ?? 0),
				text: plain(line.replace(/<time>[^<]*<\/time>/, '')).trim()
			}
		];
	});
	const last = segments.at(-1);
	return last === undefined
		? undefined
		: {
				duration_ms: Math.round(last.end * 1000),
				speakers: [...new Set(segments.map((s) => s.speaker))],
				segments
			};
}
const clock = (seconds: number) =>
	[Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60]
		.map((n) => String(n).padStart(2, '0'))
		.join(':');

// ── the cache: `ingest/<sha256>/…` in the file store, shared by every conversation ──
export const StoredFile = row('sys_file', ['id', 'name', 'mime', 'size', 'key']);
export type StoredFile = typeof StoredFile.Type;
const IndexJson = Schema.fromJsonString(IngestIndexSchema);
const flights = new WeakMap<object, Map<string, Deferred.Deferred<void>>>();
/**
 * One conversion per cache key at a time in an engine (`owner`, its live service): the first reader leads and the others
 * `wait` for it, then find its stored ingest; `done` ends the lead.
 * ponytail: in-process per tenant; a second host process reading the same bytes converts them again
 */
export const flight = (owner: object, key: string) => {
	const all = flights.get(owner) ?? new Map<string, Deferred.Deferred<void>>();
	flights.set(owner, all);
	const wait = all.get(key);
	if (wait !== undefined) return { wait, done: Effect.void };
	const mine = Deferred.makeUnsafe<void>();
	all.set(key, mine);
	return {
		wait: undefined,
		done: Effect.sync(() => {
			all.delete(key);
			Deferred.doneUnsafe(mine, Effect.void);
		})
	};
};
/** A stored ingest's files may be large; one read answers at most this many bytes. */
export const INGEST_BYTES = 256 * 1024 * 1024;
const prefix = (sha256: string) => `ingest/${sha256}/`;
/**
 * A stored ingest and every file it holds (paths below `ingest/<sha256>/`): a document's `main` file is its HTML, with
 * its index; a data ingest's is its `data.json`.
 */
export type Stash =
	| { kind: 'document'; main: StoredFile; index: IngestIndex; files: readonly StoredFile[] }
	| { kind: 'data'; main: StoredFile; files: readonly StoredFile[] };
/** An earlier ingest of the same bytes, or none: a document's holds its `index.json`, a data ingest's its `data.json`. */
export const cached = Effect.fn('Agents.ingestCached')(function* (
	db: TenantDbShape,
	files: Files['Service'],
	sha256: string
) {
	// ponytail: a prefix scan on sys_file.name; an index on (field, name) when ingests grow
	const rows = yield* db.rows(StoredFile, {
		text: `SELECT id, name, mime, size, key FROM sys_file WHERE field = 'sys_conversation.outputs' AND starts_with(name, $1) ORDER BY created_at`,
		params: [prefix(sha256)]
	});
	const byPath = new Map(rows.map((r) => [r.name.slice(prefix(sha256).length), r]));
	const all = [...byPath.values()],
		index = byPath.get('index.json'),
		html = all.find((r) => r.mime === 'text/html');
	if (index !== undefined && html !== undefined) {
		const decoded = Schema.decodeUnknownOption(IndexJson)(
			new TextDecoder().decode(yield* files.get(index.key, index.size))
		);
		if (Option.isSome(decoded))
			return { kind: 'document', main: html, index: decoded.value, files: all } satisfies Stash;
	}
	const data = byPath.get('data.json');
	return data === undefined
		? undefined
		: ({ kind: 'data', main: data, files: all } satisfies Stash);
});
/** Blobs stored at once by one document. */
const PUTS = 16;
/**
 * Stores an ingest under `ingest/<sha256>/`. A document: its HTML, images, a recording's `transcript.json` (for run_js)
 * and its `index.json`. Data: its images and `data.json` (the JSON as Convert answered it). Every file's bytes go up at
 * once and its rows land in one statement, so an ingest is found whole or not at all: a long document has thousands.
 */
export const stash = Effect.fn('Agents.ingestStash')(function* (
	db: TenantDbShape,
	publish: LiveShape['publish'],
	files: Files['Service'],
	o: { sha256: string; base: string; member: string | null; now: string },
	ingested: Ingested
) {
	const encoder = new TextEncoder();
	type Part = { readonly path: string; readonly mime: string; readonly bytes: Uint8Array };
	const json = (path: string, value: unknown): Part => ({
		path,
		mime: 'application/json',
		bytes: encoder.encode(JSON.stringify(value))
	});
	const images = ingested.images.map(({ name, mime, bytes }): Part => ({ path: `images/${name}`, mime, bytes }));
	/** Stores the parts, the first of them always there, and publishes them to live readers as any engine write is. */
	const put = Effect.fn('Agents.ingestPutAll')(function* (parts: readonly [Part, ...Part[]]) {
		const stored = yield* Effect.forEach(
			parts,
			({ path, mime, bytes }) =>
				Effect.map(files.put(bytes, { name: path.split('/').pop() ?? path, mime }), ({ key, sha256 }) => ({
					file: { id: uuidv7(), name: `${prefix(o.sha256)}${path}`, mime, size: bytes.length, key },
					sha256
				})),
			{ concurrency: PUTS }
		);
		const chain = new Chain();
		capturePiece(chain, 'filed', 'sys_file', `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by)
			SELECT f.id::uuid, f.name, f.mime, f.size, f.key, f.sha256, 'sys_conversation.outputs', ${chain.p(o.now)}::timestamptz, ${chain.p(o.member)}
			FROM jsonb_to_recordset(${chain.p(JSON.stringify(stored.map(({ file, sha256 }) => ({ ...file, sha256 }))))}::jsonb)
				AS f(id text, name text, mime text, size bigint, key text, sha256 text)`);
		yield* nativeCommit(db.write, publish, chain, CapturedResult);
		return { main: stored[0].file, rest: stored.slice(1).map(({ file }) => file) };
	});
	if (ingested.kind === 'data') {
		const { main, rest } = yield* put([json('data.json', ingested.json), ...images]);
		return { kind: 'data', main, files: [...rest, main] } satisfies Stash;
	}
	const text = prose(ingested.html),
		index = indexOf(text),
		heard = transcriptOf(text);
	const { main, rest } = yield* put([
		{ path: `${o.base}.html`, mime: 'text/html', bytes: encoder.encode(text) },
		...images,
		...(heard === undefined ? [] : [json('transcript.json', heard)]),
		json('index.json', index)
	]);
	return { kind: 'document', main, index, files: [main, ...rest] } satisfies Stash;
});
/** An output entry's file list: each stored file by its path below the ingest, the reference a file field takes. */
export const entryFiles = (files: readonly StoredFile[]): Json =>
	files.map((f) => ({
		id: f.id,
		name: f.name.replace(/^ingest\/[^/]+\//, ''),
		mime: f.mime,
		size: f.size
	}));

// ── windows ──
/** One answer's lines: within the ~64 KB tool bound with room for its envelope. */
const WINDOW_BYTES = 56 * 1024;
/** Images a window shows at most. */
export const WINDOW_IMAGES = 8;
const OPENS = /<(table|section)\b/gi,
	CLOSES = /<\/(table|section)>/gi;
/** Each line's outermost `<table>` or `<section>` as its [first, last] line (1-based), or undefined outside one. */
export function blocks(lines: readonly string[]): ([number, number] | undefined)[] {
	const out: ([number, number] | undefined)[] = new Array(lines.length).fill(undefined);
	let depth = 0,
		start = 0;
	const close = (end: number) => out.fill([start, end], start - 1, end);
	for (const [i, line] of lines.entries()) {
		const opens = line.match(OPENS)?.length ?? 0;
		if (depth === 0 && opens === 0) continue;
		if (depth === 0) start = i + 1;
		depth = Math.max(0, depth + opens - (line.match(CLOSES)?.length ?? 0));
		if (depth === 0) close(i + 1);
	}
	// an element never closed runs to the end
	if (depth > 0) close(lines.length);
	return out;
}
const PLAIN = /^<p>([^<]*)<\/p>$/;
/** Each line as it reads: a paragraph of plain text, or a line inside a `<pre>`, is its text as written. */
const readable = (lines: readonly string[]) => {
	let pre = false;
	return lines.map((line) => {
		if (line === '<pre>') pre = true;
		else if (line === '</pre>') pre = false;
		else if (pre) return unescaped(line);
		const plain = PLAIN.exec(line)?.[1];
		return plain === undefined ? line : unescaped(plain);
	});
};
/** A document that is one `<pre>` (plain text, an archive's listing) as one paragraph per line: line n is the text's line n. */
export const prose = (html: string) => {
	const inner = /^<pre>\n([\s\S]*)\n<\/pre>$/.exec(html)?.[1];
	return inner === undefined || inner.includes('</pre>')
		? html
		: inner
				.split('\n')
				.map((line) => `<p>${line}</p>`)
				.join('\n');
};
type Format = 'html' | 'text';
type Spans = ReturnType<typeof blocks>;
/** A file's lines as they read, each with the block it is in; plain text has lines alone. */
const view = (
	content: string,
	format: Format
): { readonly lines: readonly string[]; readonly spans: Spans } => {
	if (format === 'text') return { lines: sourceLines(content), spans: [] };
	const lines = readable(content.split('\n'));
	return { lines, spans: blocks(lines) };
};
/** As many of a block's lines as fit in `bytes`, at least one. */
const cutTo = (block: readonly string[], bytes: number): string[] => {
	let left = bytes;
	const over = block.findIndex((line, k) => {
		left -= size(line);
		return left < 0 && k > 0;
	});
	return block.slice(0, over === -1 ? block.length : over);
};
/** Lines `first`–`last`, numbered, whole blocks at a time while they fit in `bytes`; a lone block over it is cut. */
const numbered = (
	all: readonly string[],
	spans: Spans,
	{ first, last, bytes }: { readonly first: number; readonly last: number; readonly bytes: number }
): string[] => {
	const lines: string[] = [];
	let left = bytes;
	for (let n = first; n <= last; ) {
		const span = spans[n - 1],
			end = span?.[0] === n ? span[1] : n;
		const block = all.slice(n - 1, end).map((line, k) => `${n + k}: ${line}`);
		left -= block.reduce((sum, line) => sum + size(line), 0);
		if (left < 0) return lines.length === 0 ? cutTo(block, bytes) : lines;
		lines.push(...block);
		n = end + 1;
	}
	return lines;
};
/**
 * Lines `from`–`to` within `bytes`, never cutting a table or section: a window starting inside one starts at its open,
 * one ending inside it runs to its close, and one that has no room for it stops before it. Only a lone block larger
 * than the bound is cut (the rest follows from `next`). Plain text uses exact line bounds and its smaller envelope.
 */
export function window(
	content: string,
	from = 1,
	to = Number.MAX_SAFE_INTEGER,
	bytes?: number,
	format: Format = 'html'
) {
	const { lines: all, spans } = view(content, format),
		total = all.length,
		start = Math.max(1, Math.trunc(from) || 1),
		requested = Math.min(total, Math.trunc(to) || total);
	const range =
		format === 'html'
			? { start: Math.min(total, start), last: Math.max(1, requested), until: total, bytes: WINDOW_BYTES }
			: { start, last: requested, until: requested, bytes: 40_000 };
	const first = spans[range.start - 1]?.[0] ?? range.start,
		lines = numbered(all, spans, { first, last: range.last, bytes: bytes ?? range.bytes }),
		end = first + lines.length - 1;
	return { total, from: first, to: end, lines, ...(end < range.until ? { next: end + 1 } : {}) };
}
const pageOf = (line: string): number | undefined => {
	const [, kind, value] = SECTION.exec(line) ?? [];
	return kind === 'page' ? Number(value) : undefined;
};
/** The lines holding `text` (case-insensitive), in `workspace_grep`'s line shape: a line inside a table or section names it whole. */
export function grep(content: string, text: string, limit: number, format: Format = 'html', skip = 0) {
	const { lines, spans } = view(content, format),
		html = format === 'html',
		want = text.toLowerCase(),
		// a|b finds either in a document: plain words, so no pattern can run away on a long one
		wants = html ? want.split('|').filter((word) => word !== '') : [want];
	let page: number | undefined;
	const found = lines.flatMap((line, i) => {
		if (html) page = pageOf(line) ?? page;
		const lower = line.toLowerCase();
		if (!wants.some((word) => lower.includes(word))) return [];
		const [from, to] = spans[i] ?? [i + 1, i + 1];
		return [given({ page, from, to, text: line.trim().slice(0, html ? 300 : 200) })];
	});
	return { total: found.length, hits: found.slice(skip, skip + limit) };
}
const imageNames = (html: string) =>
	[...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].flatMap((match) =>
		match[1] === undefined ? [] : [match[1]]
	);
/** The images a window's lines reference (`<img src="name">`), in order, each once. */
export const imagesIn = (lines: readonly string[], names: readonly string[]) => {
	const known = new Set(names);
	return [...new Set(lines.flatMap(imageNames))].filter((name) => known.has(name));
};

// ── the steering message ──
const n = (v: number) => v.toLocaleString('en-US');
const plural = (v: number, one: string) => `${n(v)} ${one}${v === 1 ? '' : 's'}`;
const counted = (count: number, units: string) => (count === 0 ? [] : [`${n(count)} ${units}`]);
const lengthOf = ({ pages, slides }: IngestIndex, transcript: Transcript | undefined) => {
	if (transcript === undefined)
		return pages > 0 ? counted(pages, 'pages') : counted(slides, 'slides');
	return [`${clock(transcript.duration_ms / 1000)} · ${plural(transcript.speakers.length, 'speaker')}`];
};
/** The finished document's counts in one line: its length (a recording's time and speakers), lines, images and tables. */
export const summary = (index: IngestIndex, transcript: Transcript | undefined): string =>
	[
		...lengthOf(index, transcript),
		`${n(index.lines)} lines`,
		...counted(index.images.length, 'images'),
		...counted(index.tables, 'tables'),
		...(index.no_text === undefined ? [] : [`no text on pages ${index.no_text}`])
	].join(' · ');
const Sheet = Schema.Struct({
	name: Schema.String,
	hidden: Schema.optionalKey(Schema.Boolean),
	formulas: Schema.optionalKey(Schema.Array(Schema.Struct({ cell: Schema.String, formula: Schema.String }))),
	columns: Schema.Array(Schema.String),
	rows: Schema.Array(Schema.Array(Schema.Json)),
	images: Schema.optionalKey(
		Schema.Array(Schema.Struct({ name: Schema.String, row: Schema.Number, col: Schema.Number }))
	)
});
type Sheet = typeof Sheet.Type;
const sheets = Schema.decodeUnknownOption(Schema.Struct({ sheets: Schema.Array(Sheet) }));
const sheetSummary = ({ name, hidden, columns, rows, formulas = [], images = [] }: Sheet) => ({
	name,
	...(hidden ? { hidden: true } : {}),
	columns,
	row_count: rows.length,
	...(formulas.length === 0
		? {}
		: {
				formula_count: formulas.length,
				first_formula_cells: formulas.slice(0, 5).map((f) => f.cell),
				formula_values: 'cached or missing, never recalculated. See formulas in data.json'
			}),
	first_rows: rows.slice(0, 5),
	...(images.length === 0 ? {} : { images })
});
/**
 * A data ingest at a glance: per sheet its name, columns, `row_count` (the count alone) and `first_rows` (the first five,
 * not the data) and image anchors; other JSON, its start.
 */
export function dataSummary(json: Json): Json {
	const data = sheets(json);
	if (Option.isSome(data)) return data.value.sheets.map(sheetSummary);
	const text = JSON.stringify(json);
	return { json: text.length > 2000 ? `${text.slice(0, 2000)}…` : text, bytes: text.length };
}
const sheetLine = ({ name, hidden, rows, formulas = [] }: Sheet) => {
	const computed = formulas.length === 0 ? '' : `, ${plural(formulas.length, 'formula')}`;
	return `${name} (${hidden ? 'hidden, ' : ''}${plural(rows.length, 'row')}${computed})`;
};
/** A data ingest in one line: its sheets with their row counts, or a JSON value's size. */
export function dataLine(json: Json): string {
	const data = sheets(json);
	return Option.isNone(data)
		? `a JSON value (${n(JSON.stringify(json).length)} bytes)`
		: data.value.sheets.map(sheetLine).join(' · ');
}
const range = ({ from, to }: Entry) => `L${n(from)}–${n(to)}`;
/** The outline as a map with line ranges: top sections, their next level in parentheses, within about 1.5 KB. */
export function outlineMap({ lines, outline }: IngestIndex): string {
	if (outline.length === 0) return `L1–${n(lines)}`;
	const top = Math.min(...outline.map((o) => o.level));
	const sections: { readonly entry: Entry; readonly subs: string[] }[] = [];
	for (const entry of outline) {
		if (entry.level === top) sections.push({ entry, subs: [] });
		if (entry.level === top + 1) sections.at(-1)?.subs.push(`${entry.title} ${range(entry)}`);
	}
	return joined(
		sections.map(({ entry, subs }) => {
			const below = subs.length === 0 ? '' : ` (${subs.join(', ')})`;
			return `${range(entry)} ${entry.title}${below}`;
		}),
		' · ',
		1500
	);
}
