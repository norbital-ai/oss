// xlsx and xls by Calamine: typed cells and merges, past what a JavaScript XML reader holds. Its cells carry no drawings,
// so a picture on a sheet is read from the package's own drawing parts.
import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';
import { openFile, type SheetResult } from 'calamine-node';
import { Effect, Schema } from 'effect';
import type { Images } from '../blocks.ts';
import {
	ARCHIVE_LIMITS,
	chargeByteBudget,
	checkZipEntryBudget,
	LOCKED_BYTES
} from '../budget.kernel.ts';
import { assertRegularFile } from '../confined.ts';
import { MAX_DIRECTORY_BYTES } from './archive.ts';
import {
	cellCount,
	letters,
	MAX_CELLS,
	sheet,
	type Anchor,
	type Formula,
	type Sheet,
	type Value
} from '../sheets.ts';

const IMAGE: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp'
};
const CENTRAL = 0x06054b50;
const CENTRAL_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
/** The end record of a zip: 22 bytes, and a comment of up to 65,535. */
const TAIL = 65_557;
const OLE2 = 0xe011cfd0;
const range = async (file: FileHandle, position: number, length: number) => {
	const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
	return buffer.subarray(0, bytesRead);
};
type Part = { readonly size: number; readonly read: () => Promise<Buffer> };
/**
 * The package's parts, from its directory. Calamine believes whatever size a part states, so each is inflated here
 * first, as a stream and held nowhere, against the limits of an archive; a part is in memory only once it is read.
 */
async function unzip(path: string, file: FileHandle, length: number): Promise<Map<string, Part>> {
	const tail = await range(file, Math.max(0, length - TAIL), Math.min(length, TAIL));
	let at = tail.length - 22;
	while (
		at >= 0 &&
		!(tail.readUInt32LE(at) === CENTRAL && tail.readUInt16LE(at + 20) === tail.length - at - 22)
	)
		at--;
	if (at < 0) throw new Error('The workbook zip directory is damaged.');
	const disk = tail.readUInt16LE(at + 4),
		cdDisk = tail.readUInt16LE(at + 6),
		diskEntries = tail.readUInt16LE(at + 8),
		count = tail.readUInt16LE(at + 10),
		cdSize = tail.readUInt32LE(at + 12),
		cdOffset = tail.readUInt32LE(at + 16);
	if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
		throw new Error('A zip64 workbook is not supported.');
	if (disk !== 0 || cdDisk !== 0 || diskEntries !== count || count === 0)
		throw new Error('The workbook zip directory is damaged.');
	if (count > ARCHIVE_LIMITS.entries)
		throw new Error(`The workbook has over ${ARCHIVE_LIMITS.entries} entries.`);
	if (cdOffset + cdSize !== length - tail.length + at || cdSize > MAX_DIRECTORY_BYTES)
		throw new Error('The workbook zip directory is damaged.');
	const directory = await range(file, cdOffset, cdSize);
	const parts = new Map<string, Part>();
	let unpacked = 0;
	for (let at = 0, n = count; n > 0; n--) {
		if (at + 46 > directory.length || directory.readUInt32LE(at) !== CENTRAL_ENTRY)
			throw new Error('The workbook zip directory is damaged.');
		const flags = directory.readUInt16LE(at + 8),
			method = directory.readUInt16LE(at + 10),
			packed = directory.readUInt32LE(at + 20),
			size = directory.readUInt32LE(at + 24),
			nameEnd = at + 46 + directory.readUInt16LE(at + 28),
			next = nameEnd + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32),
			local = directory.readUInt32LE(at + 42);
		if (next > directory.length) throw new Error('The workbook zip directory is damaged.');
		const name = directory.toString('utf8', at + 46, nameEnd);
		at = next;
		const verdict = checkZipEntryBudget({ flags, method, packed, size });
		if (!verdict.ok) throw new Error(`Workbook entry ${name} refused (${verdict.reason}).`);
		const head = await range(file, local, 30);
		if (head.length < 30 || head.readUInt32LE(0) !== LOCAL_ENTRY)
			throw new Error(`Workbook entry ${name} is damaged.`);
		const start = local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
		if (start + packed > length) throw new Error(`Workbook entry ${name} is damaged.`);
		/** Hands the part over as it unpacks, and fails past the size it states: how much it was. */
		const unpack = async (take: (chunk: Buffer) => void) => {
			if (packed === 0) return 0;
			let seen = 0;
			const counted = new Writable({
				write(chunk: Buffer, _, done) {
					seen += chunk.length;
					if (seen <= verdict.inflateLimit) {
						take(chunk);
						done();
					} else done(new Error(`Workbook entry ${name} unpacks past its byte budget.`));
				}
			});
			const source = createReadStream(path, { start, end: start + packed - 1 });
			await (method === 0
				? pipeline(source, counted)
				: pipeline(source, createInflateRaw(), counted));
			return seen;
		};
		const charged = chargeByteBudget(
			unpacked,
			method === 0 ? size : await unpack(() => {}),
			ARCHIVE_LIMITS.bytes
		);
		if (!charged.ok) throw new Error('The workbook exceeds the zip inflation budget.');
		unpacked = charged.nextSeen;
		parts.set(name, {
			size,
			read: async () => {
				const chunks: Buffer[] = [];
				await unpack((chunk) => void chunks.push(chunk));
				return Buffer.concat(chunks);
			}
		});
	}
	return parts;
}
const posix = (base: string, relative: string) => {
	const parts = relative.startsWith('/') ? [] : base.split('/').slice(0, -1);
	for (const part of relative.replace(/^\//, '').split('/'))
		if (part === '..') parts.pop();
		else if (part !== '.') parts.push(part);
	return parts.join('/');
};
const attr = (tag: string, name: string) =>
	new RegExp(`(?:^|\\s)(?:\\w+:)?${name}="([^"]*)"`).exec(tag)?.[1];
const tags = (xml: string, name: string) =>
	xml.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>`, 'g')) ?? [];
const isWordChar = (code: number) =>
	(code >= 48 && code <= 57) ||
	(code >= 65 && code <= 90) ||
	(code >= 97 && code <= 122) ||
	code === 95;
const isTagBoundary = (code: number, closing: boolean) =>
	code === 62 ||
	code === 32 ||
	code === 9 ||
	code === 10 ||
	code === 13 ||
	(!closing && code === 47);

/** Linear O(n) scan for `<[ns:]localName...>` or `</[ns:]localName...>`. */
const findTag = (
	xml: string,
	localName: string,
	from: number,
	end: number,
	closing: boolean
): { readonly start: number; readonly end: number } | undefined => {
	let pos = from;
	while (pos < end) {
		const at = xml.indexOf(localName, pos);
		if (at === -1 || at + localName.length >= end) return undefined;
		pos = at + localName.length;
		if (!isTagBoundary(xml.charCodeAt(pos), closing)) continue;
		let j = at - 1;
		if (j >= from && xml.charCodeAt(j) === 58) {
			const prefixEnd = j;
			j--;
			while (j >= from && isWordChar(xml.charCodeAt(j))) j--;
			if (j === prefixEnd - 1) continue;
		}
		let tagStart: number;
		if (closing) {
			if (j < from + 1 || xml.charCodeAt(j) !== 47 || xml.charCodeAt(j - 1) !== 60) continue;
			tagStart = j - 1;
		} else {
			if (j < from || xml.charCodeAt(j) !== 60) continue;
			tagStart = j;
		}
		const close = xml.indexOf('>', pos);
		if (close === -1 || close >= end) return undefined;
		if (!closing && xml.charCodeAt(close - 1) === 47) {
			pos = close + 1;
			continue;
		}
		return { start: tagStart, end: close + 1 };
	}
	return undefined;
};

const readTagDigits = (xml: string, start: number, end: number): number | undefined => {
	let i = start;
	while (i < end) {
		const code = xml.charCodeAt(i);
		if (code < 48 || code > 57) break;
		i++;
	}
	if (i === start || i >= end || xml.charCodeAt(i) !== 60) return undefined;
	return Number(xml.slice(start, i));
};

/** Linear O(n) extraction of drawing anchor elements and their `<from><col>/<row>` coordinates. */
export const parseDrawingAnchors = (
	drawn: string
): readonly { readonly xml: string; readonly row: number; readonly col: number }[] => {
	const found: { readonly xml: string; readonly row: number; readonly col: number }[] = [];
	let pos = 0;
	let two = findTag(drawn, 'twoCellAnchor', 0, drawn.length, false);
	let one = findTag(drawn, 'oneCellAnchor', 0, drawn.length, false);
	while (pos < drawn.length && (two !== undefined || one !== undefined)) {
		if (two !== undefined && two.start < pos)
			two = findTag(drawn, 'twoCellAnchor', pos, drawn.length, false);
		if (one !== undefined && one.start < pos)
			one = findTag(drawn, 'oneCellAnchor', pos, drawn.length, false);
		const chosen =
			two !== undefined && (one === undefined || two.start < one.start)
				? { kind: 'twoCellAnchor' as const, tag: two }
				: one !== undefined
					? { kind: 'oneCellAnchor' as const, tag: one }
					: undefined;
		if (chosen === undefined) break;
		const close = findTag(drawn, chosen.kind, chosen.tag.end, drawn.length, true);
		if (close === undefined) {
			if (chosen.kind === 'twoCellAnchor') two = undefined;
			else one = undefined;
			continue;
		}
		pos = close.end;
		const fromOpen = findTag(drawn, 'from', chosen.tag.end, close.start, false);
		if (fromOpen === undefined) continue;
		const fromClose = findTag(drawn, 'from', fromOpen.end, close.start, true);
		const fromEnd = fromClose === undefined ? close.start : fromClose.start;
		const colOpen = findTag(drawn, 'col', fromOpen.end, fromEnd, false);
		const rowOpen = findTag(drawn, 'row', fromOpen.end, fromEnd, false);
		if (colOpen === undefined || rowOpen === undefined) continue;
		const col = readTagDigits(drawn, colOpen.end, fromEnd);
		const row = readTagDigits(drawn, rowOpen.end, fromEnd);
		if (col === undefined || row === undefined) continue;
		found.push({ xml: drawn.slice(chosen.tag.start, close.end), row, col });
	}
	return found;
};
const xml = async (zip: Map<string, Part>, part: string | undefined) =>
	part === undefined ? undefined : (await zip.get(part)?.read())?.toString('utf8');
/** A part's relationships: id to package path. */
const relations = async (zip: Map<string, Part>, part: string) =>
	new Map(
		tags(
			(await xml(zip, posix(part, `_rels/${part.split('/').pop()}.rels`))) ?? '',
			'Relationship'
		).flatMap((tag) =>
			attr(tag, 'TargetMode') === 'External'
				? []
				: [[attr(tag, 'Id') ?? '', posix(part, attr(tag, 'Target') ?? '')]]
		)
	);
/** Each sheet's pictures, by the sheet's name: stored as images, anchored at their top-left cell, or counted as left out. */
async function pictures(zip: Map<string, Part>, images: Images) {
	const found = new Map<string, { readonly anchors: Anchor[]; readonly leftOut: number }>(),
		added = new Map<string, string | undefined>(),
		book = (await xml(zip, 'xl/workbook.xml')) ?? '',
		sheets = await relations(zip, 'xl/workbook.xml');
	for (const tag of tags(book, 'sheet')) {
		const path = sheets.get(attr(tag, 'id') ?? ''),
			sheetRels = path === undefined ? undefined : await relations(zip, path);
		if (path === undefined || sheetRels === undefined || sheetRels.size === 0) continue;
		const drawing = tags((await xml(zip, path)) ?? '', 'drawing')[0],
			part = drawing === undefined ? undefined : sheetRels.get(attr(drawing, 'id') ?? ''),
			drawn = await xml(zip, part);
		if (drawn === undefined || part === undefined) continue;
		const media = await relations(zip, part),
			anchors: Anchor[] = [];
		let leftOut = 0;
		for (const anchor of parseDrawingAnchors(drawn)) {
			const blip = tags(anchor.xml, 'blip')[0],
				target = blip === undefined ? undefined : media.get(attr(blip, 'embed') ?? ''),
				mime = IMAGE[target?.split('.').pop()?.toLowerCase() ?? ''],
				image = target === undefined ? undefined : zip.get(target);
			if (mime === undefined || target === undefined || image === undefined) continue;
			if (!added.has(target))
				added.set(
					target,
					images.fits(image.size) ? images.add(await image.read(), mime) : undefined
				);
			const name = added.get(target);
			if (name === undefined) leftOut += 1;
			else anchors.push({ name, row: anchor.row, col: anchor.col });
		}
		found.set(attr(tag, 'name')?.replace(/&amp;/g, '&') ?? '', { anchors, leftOut });
	}
	return found;
}
const Special = Schema.Struct({
	kind: Schema.String,
	value: Schema.Union([Schema.String, Schema.Number])
});
const pad = (n: number | undefined, width = 2) => String(n ?? 0).padStart(width, '0');
/** A datetime as ISO: a date, a date and time, or a time alone (a serial below one day). */
const iso = (serial: number, calendar: readonly number[]) => {
	const [year, month, day, hour, minute, second] = calendar,
		date = `${pad(year, 4)}-${pad(month)}-${pad(day)}`,
		time = `${pad(hour)}:${pad(minute)}:${pad(second)}`;
	return serial < 1 ? time : Number.isInteger(serial) ? date : `${date}T${time}`;
};
const Calendar = Schema.Struct({ value: Schema.Number, calendar: Schema.Array(Schema.Number) });
/** A cell as the model's value: an empty string is an empty cell; an integer past a double stays exact, as text. */
const value = (cell: unknown): Value => {
	if (cell === '' || cell === null || cell === undefined) return null;
	if (typeof cell === 'string' || typeof cell === 'number' || typeof cell === 'boolean')
		return cell;
	if (!Schema.is(Special)(cell)) return null;
	if (cell.kind === 'datetime' && Schema.is(Calendar)(cell)) return iso(cell.value, cell.calendar);
	return cell.value;
};
// Keep the formula addresses in the original sheet's coordinates, even when row 1 becomes column names.
const formulasOf = (source: SheetResult): Formula[] => {
	const found: Formula[] = [];
	const { row, column } = source.origin ?? { row: 0, column: 0 };
	for (const [r, cells] of source.rows.entries()) {
		for (const [c, formula] of cells.entries()) {
			if (typeof formula === 'string' && formula !== '')
				found.push({ cell: letters(column + c) + (row + r + 1), formula });
		}
	}
	return found;
};

/** Read saved values and expressions separately. Neither pass runs workbook code or evaluates formulas. */
export const workbook = (path: string, images: Images, readPath = path) =>
	Effect.tryPromise({
		try: async () => {
			assertRegularFile(readPath);
			await using file = await open(readPath);
			const { size } = await file.stat(),
				magic = Buffer.alloc(8);
			await file.read(magic, 0, 8, 0);
			const zipped = magic.toString('latin1', 0, 2) === 'PK';
			if (!zipped && path.toLowerCase().endsWith('.xlsx'))
				throw new Error('The workbook is not a valid ZIP archive.');
			// an xls may hold a docx somebody put on a sheet; anything else with a zip at its end is not what it says
			if (
				!zipped &&
				magic.readUInt32LE(0) !== OLE2 &&
				(await range(file, Math.max(0, size - TAIL), TAIL)).includes('PK\x05\x06', 0, 'latin1')
			)
				throw new Error('The workbook contains an embedded ZIP archive.');
			const anchored = zipped
				? await pictures(await unzip(readPath, file, size), images)
				: undefined;
			// a package is read from the disk a part at a time, an xls whole
			if (!zipped && size > LOCKED_BYTES)
				throw new Error(`The workbook is over ${LOCKED_BYTES / 1024 / 1024} MiB.`);
			await using book = await openFile(readPath, { maxInputBytes: size });
			const sheets: Sheet[] = [];
			let remaining = MAX_CELLS;
			for (const info of book.sheets) {
				if (info.kind !== 'worksheet') continue;
				const one = await book.readSheet(info.index, { maxCells: remaining });
				const expressions = await book.readSheet(info.index, {
					content: 'formulas',
					includeMergedCells: false,
					maxCells: remaining
				});
				const { row, column } = one.origin ?? { row: 0, column: 0 };
				const height = Math.max(
					row + one.rowCount,
					(expressions.origin?.row ?? 0) + expressions.rowCount
				);
				const width = Math.max(
					column + one.columnCount,
					(expressions.origin?.column ?? 0) + expressions.columnCount,
					(one.mergedCells ?? []).reduce((n, m) => Math.max(n, m.end.column + 1), 0)
				);
				// Calamine bounds the used range. Also count the blanks before its origin and between ranges.
				remaining -= cellCount(height, width, remaining);
				const grid = Array.from({ length: height }, (_, r) => {
					const cells = one.rows[r - row];
					return Array.from({ length: width }, (_, c) => value(cells?.[c - column]));
				});
				const merges = (one.mergedCells ?? []).map((m) => ({
					row: m.start.row,
					col: m.start.column,
					rows: m.end.row - m.start.row + 1,
					cols: m.end.column - m.start.column + 1
				}));
				const drawn = anchored?.get(one.name);
				const parsed = sheet(one.name, grid, merges, drawn?.anchors);
				if (drawn !== undefined && drawn.leftOut > 0) parsed.images_left_out = drawn.leftOut;
				const formulas = formulasOf(expressions);
				if (formulas.length) parsed.formulas = formulas;
				if (one.visibility === 'hidden' || one.visibility === 'very-hidden') parsed.hidden = true;
				sheets.push(parsed);
			}
			return { sheets };
		},
		catch: (cause) =>
			cause instanceof Error ? cause : new Error('The workbook could not be read.')
	});
