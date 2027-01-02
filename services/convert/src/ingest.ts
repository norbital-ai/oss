// Ingest, never OCR. A document is `{ kind: 'document', html, images }`; a dataset `{ kind: 'data', json, images }`.
// The router picks one reader per format; every document reader builds blocks for the one writer (blocks.ts):
//   docx doc pptx                office_oxide (readers/office.ts)
//   odt odp ppt rtf              LibreOffice into docx or pptx, then office_oxide
//   xlsx xls · ods               Calamine (readers/workbook.ts) · LibreOffice into xlsx, then Calamine
//   pdf                          MuPDF's trace of each page, our layout (readers/pdf.ts); pictures from Poppler
//   html                         parse5 (readers/html.ts), then only the allowed elements survive
//   txt → <pre> · png jpeg gif webp → one <img> · audio → the transcription model, one <section> per segment
//   csv tsv → typed sheets · json → itself, parsed
//   zip tar tgz                  from the disk (readers/archive.ts): the files listed, or one by `entry` streamed out and read as its own type
//   video, CAD, anything else → 415 (no parser); inside an archive, UTF-8 text is read as text
import { constants } from 'node:fs';
import { open, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import officeCrypto from 'officecrypto-tool';
import { escape, Images, picture, write, type Block, type Image } from './blocks.ts';
import { assertRegularFile, readRegularFile } from './confined.ts';
import { fromDisk, route, type Kind } from './route.ts';
import { find } from './readers/archive.ts';
import { html } from './readers/html.ts';
import { converted, office } from './readers/office.ts';
import { readPdf } from './readers/pdf.ts';
import { named, scratch, tool, type NamedFile } from './readers/tools.ts';
import { workbook } from './readers/workbook.ts';
import { parseCsv, sheet, typed, type Sheets } from './sheets.ts';
import type { TranscribeOptions, Transcriber, Usage } from './transcribe.ts';
import {
	chargeByteBudget,
	computeIngestPageCount,
	drawnDpi,
	ENTRY_TEXT_BYTES,
	LOCKED_BYTES
} from './budget.kernel.ts';

/** What a file parses to: a document's sanitised HTML, or a dataset's JSON; either with its pictures. */
export type Parsed =
	| { kind: 'document'; html: string; images: Image[] }
	| { kind: 'data'; json: unknown; images: Image[] };
/** The job's own facts, beside the parse: what it cost, and the transcription model's usage. */
export type Meta = {
	usage?: Usage;
	stats: { pages: number | null; bytes: number; cpuMs: number; wallMs: number };
};
export type Ingested = Parsed & { meta: Meta };
/**
 * `path` is the file on the volume, for the readers that take it from there. `password` opens a locked PDF or Office
 * file; `entry` is a path inside an archive (on into an archive inside it), read as its own type.
 */
export type IngestRequest = {
	name: string;
	mime: string;
	bytes: Uint8Array;
	path?: string;
	options?: TranscribeOptions & { password?: string; entry?: string };
};
export class IngestFailed extends Schema.TaggedError<IngestFailed>()('IngestFailed', {
	message: Schema.String
}) {}
export type Ingester = (request: IngestRequest) => Effect.Effect<Ingested, IngestFailed>;

// ---------- csv, tsv ----------
/** One sheet named after the file, its values typed from their text. */
export const csv = (source: string, name: string): Sheets => ({
	sheets: [
		sheet(
			name.replace(/\.[^.]*$/, ''),
			parseCsv(source).map((r) => r.map(typed))
		)
	]
});

export type IngestOptions = {
	/** Audio's transcription model; absent, audio is refused before it is queued. */
	transcribe?: Transcriber;
};

/** The Office formats officecrypto-tool opens: ECMA-376 agile and standard encryption, and the binary formats' RC4. */
const OFFICE = /^(xlsx|xls|docx|doc|pptx|ppt)$/;
const locked = (name: string) =>
	new IngestFailed({ message: `${name} is password-protected: read it again with its password` });
const refused = (name: string) =>
	new IngestFailed({ message: `the password does not open ${name}` });
/** A file officecrypto-tool cannot parse as a container (an older binary format) is not one it can open either. */
const encrypted = (bytes: Buffer) => {
	try {
		return officeCrypto.isEncrypted(bytes);
	} catch {
		return false;
	}
};
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
/**
 * The size of an OLE2 file, the container a locked Office file is in, or undefined for any other: its first 8 bytes say,
 * without following symlinks, so no OOXML zip is read into RAM to find it unlocked.
 */
const ole2Size = async (path: string): Promise<number | undefined> => {
	const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const info = await fd.stat();
		if (!info.isFile()) throw new Error(`Refusing non-regular file: ${path}`);
		const head = Buffer.alloc(OLE2_MAGIC.length);
		const { bytesRead } = await fd.read(head, 0, head.length, 0);
		return bytesRead === OLE2_MAGIC.length && head.equals(OLE2_MAGIC) ? info.size : undefined;
	} finally {
		await fd.close();
	}
};
/**
 * The file as the readers take it: a locked PDF or Office file opened with `password` into a copy of its own, anything
 * else as it is. An error never quotes the command line, which holds the password.
 */
const unlocked = (file: NamedFile, ext: string, name: string, password: string | undefined) =>
	Effect.gen(function* () {
		if (ext === 'pdf') {
			if (password === undefined) return file;
			const dir = yield* scratch,
				open = join(dir, 'input.pdf');
			// ponytail: mutool takes the password only on its command line, which only this container's user can see
			yield* tool('mutool', ['clean', '-D', '-p', password, file.path, open], {
				reads: [file.readPath],
				work: dir
			}).pipe(
				Effect.mapError((error) =>
					/password/i.test(error.message)
						? refused(name)
						: new IngestFailed({ message: `${name} could not be opened` })
				)
			);
			yield* Effect.try({
				try: () => assertRegularFile(open),
				catch: () => new IngestFailed({ message: `${name} could not be opened` })
			});
			return { path: open, readPath: open };
		}
		if (!OFFICE.test(ext)) return file;
		const size = yield* Effect.tryPromise({
			try: () => ole2Size(file.readPath),
			catch: () => new IngestFailed({ message: `${name} could not be read` })
		});
		if (size === undefined) return file;
		if (size > LOCKED_BYTES)
			return password === undefined
				? file
				: yield* new IngestFailed({
						message: `${name} is over ${LOCKED_BYTES / 1024 / 1024} MiB, the most a password opens`
					});
		const bytes = yield* Effect.tryPromise({
			try: () => readRegularFile(file.readPath),
			catch: () => new IngestFailed({ message: `${name} could not be read` })
		});
		if (!encrypted(bytes)) return file;
		if (password === undefined) return yield* locked(name);
		const open = yield* Effect.tryPromise({
			try: () => officeCrypto.decrypt(bytes, { password }),
			catch: () => refused(name)
		});
		const copy = join(yield* scratch, `input.${ext}`);
		yield* Effect.tryPromise({
			try: () => writeFile(copy, open),
			catch: () => new IngestFailed({ message: `${name} could not be opened` })
		});
		return { path: copy, readPath: copy };
	});

const PAGE_DPI = 200;
/** One page as a picture: at 200 dpi, a page too large for that at the most `PICTURE_PIXELS` holds. */
const pageImage = (path: string, n: number, images: Images, readPath = path) =>
	Effect.gen(function* () {
		const range = ['-f', `${n}`, '-l', `${n}`],
			info = (yield* tool('pdfinfo', ['-box', ...range, path], { reads: [readPath] })).toString(),
			[, x0, y0, x1, y1] =
				/MediaBox:\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/.exec(info)?.map(Number) ?? [],
			dpi = drawnDpi(Number(x1) - Number(x0), Number(y1) - Number(y0), PAGE_DPI),
			drawn = yield* tool(
				'pdftoppm',
				[...range, '-r', `${dpi}`, '-gray', '-jpeg', '-singlefile', path],
				{ reads: [readPath] }
			);
		return [
			{
				t: 'section',
				kind: 'page',
				n,
				blocks: [picture(images.add(drawn, 'image/jpeg'), '')]
			}
		] satisfies Block[];
	});

const isText = (bytes: Uint8Array) => {
	if (bytes.includes(0)) return false;
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		return true;
	} catch {
		return false;
	}
};
const count = (n: number) => n.toLocaleString('en-US');
const entryBytes = (path: string, name: string) =>
	Effect.tryPromise({
		try: async () => {
			const size = (await stat(path)).size;
			if (!chargeByteBudget(0, size, ENTRY_TEXT_BYTES).ok)
				throw new Error(
					`${name}: ${count(size)} bytes, over ${ENTRY_TEXT_BYTES / 1024 / 1024} MiB to read`
				);
			return new Uint8Array(await readRegularFile(path, { maxBytes: ENTRY_TEXT_BYTES }));
		},
		catch: (cause) =>
			new IngestFailed({ message: cause instanceof Error ? cause.message : String(cause) })
	});

export function ingester(o: IngestOptions = {}): Ingester {
	const failed = (cause: unknown) =>
		new IngestFailed({ message: cause instanceof Error ? cause.message : String(cause) });
	const ingest = Effect.fn('Convert.ingest')(function* (
		given: IngestRequest,
		entry = false
	): Effect.fn.Return<Ingested, IngestFailed> {
		const routed = route(given.name, given.mime);
		// an archive's entry lies in a file: a reader that takes bytes reads them, at most `ENTRY_TEXT_BYTES`
		const request =
			entry && given.path !== undefined && (!routed.ok || !fromDisk(routed.reader))
				? { ...given, bytes: yield* entryBytes(given.path, given.name) }
				: given;
		// an archive's entry has no type of its own: UTF-8 text is text, anything else is named by its size
		const r: typeof routed = routed.ok
			? routed
			: entry && isText(request.bytes)
				? { ok: true, ext: 'txt', kind: 'text', reader: 'pre', mime: 'text/plain' }
				: routed;
		if (!r.ok)
			return yield* new IngestFailed({
				message: entry
					? `${request.name}: ${count(request.bytes.byteLength)} bytes, binary; ${r.message}`
					: r.message
			});
		const cpu = process.cpuUsage();
		const t0 = performance.now();
		const images = new Images();
		let usage: Usage | undefined;
		const text = () => Buffer.from(request.bytes).toString('utf8');
		const sync = <A>(f: () => A) => Effect.try({ try: f, catch: failed });
		// the engines tell a format by its extension, and a spooled file has none
		const file = Effect.flatMap(named(request, `input.${r.ext}`), (namedFile) =>
			unlocked(namedFile, r.ext, request.name, request.options?.password)
		);
		const standard = (to: string) =>
			Effect.flatMap(file, (namedFile) => converted(namedFile.path, to, namedFile.readPath));
		const regular = (path: string) =>
			Effect.try({ try: () => assertRegularFile(path), catch: failed });
		let blocks: Block[] = [];
		let json: unknown;
		switch (r.reader) {
			case 'html':
				blocks = yield* sync(() => html(text(), images));
				break;
			case 'office':
				blocks = yield* Effect.scoped(
					Effect.flatMap(file, (namedFile) =>
						office(namedFile.path, r.kind === 'slides', images, namedFile.readPath)
					)
				).pipe(Effect.mapError(failed));
				break;
			case 'libreoffice':
				if (r.ext === 'ods')
					json = yield* Effect.scoped(
						Effect.flatMap(standard('xlsx'), (path) =>
							Effect.andThen(regular(path), workbook(path, images))
						)
					).pipe(Effect.mapError(failed));
				else
					blocks = yield* Effect.scoped(
						Effect.flatMap(standard(r.kind === 'slides' ? 'pptx' : 'docx'), (path) =>
							Effect.andThen(regular(path), office(path, r.kind === 'slides', images))
						)
					).pipe(Effect.mapError(failed));
				break;
			case 'pre':
				blocks = [{ t: 'pre', text: text() }];
				break;
			case 'image':
				blocks = [picture(images.add(request.bytes, r.mime), request.name)];
				break;
			case 'audio': {
				if (!o.transcribe)
					return yield* new IngestFailed({ message: 'this converter has no transcription model' });
				const { transcribe } = o,
					heard = yield* Effect.scoped(
						Effect.flatMap(named(request, 'recording'), ({ readPath }) =>
							transcribe(readPath, request.options ?? {})
						)
					).pipe(Effect.mapError(failed));
				usage = heard.usage;
				blocks = heard.transcript.segments.map((s) => ({
					t: 'turn',
					speaker: s.speaker,
					start: s.start,
					end: s.end,
					html: escape(s.text)
				}));
				break;
			}
			case 'pdf': {
				const { page, pictures } = request.options ?? {};
				blocks = yield* Effect.scoped(
					Effect.flatMap(file, (namedFile) =>
						page === undefined
							? readPdf(namedFile.path, images, pictures !== false, namedFile.readPath)
							: pageImage(namedFile.path, page, images, namedFile.readPath)
					)
				).pipe(
					// Poppler names a missing user password; the command line it quotes holds no password
					Effect.mapError((error) =>
						/Incorrect password/.test(error.message) ? locked(request.name) : failed(error)
					)
				);
				break;
			}
			case 'workbook':
				json = yield* Effect.scoped(
					Effect.flatMap(file, (namedFile) => workbook(namedFile.path, images, namedFile.readPath))
				).pipe(Effect.mapError(failed));
				break;
			case 'csv':
				json = yield* sync(() => csv(text(), request.name));
				break;
			case 'json':
				json = yield* sync((): unknown => JSON.parse(text()));
				break;
			case 'archive': {
				const { entry, ...rest } = request.options ?? {};
				// the archive stays on the disk: a listing reads its directory, an entry streams into a file of its own
				const found = yield* Effect.scoped(
					Effect.gen(function* () {
						const archive = yield* named(request, `input.${r.ext}`),
							dir = yield* scratch;
						let n = 0;
						const got = yield* Effect.tryPromise({
							try: () =>
								find(archive.readPath, r.ext, entry ?? '', async (name) =>
									join(dir, `${++n}-${name}`)
								),
							catch: failed
						});
						if ('folder' in got) return got;
						return yield* ingest(
							{
								name: got.file.name,
								mime: '',
								path: got.file.path,
								bytes: new Uint8Array(),
								options: rest
							},
							true
						);
					})
				).pipe(Effect.mapError((error) => (error instanceof IngestFailed ? error : failed(error))));
				if (!('folder' in found)) return found;
				blocks = [
					{
						t: 'pre',
						text: found.folder.map((file) => `${file.path}  ${count(file.size)} bytes`).join('\n')
					}
				];
				break;
			}
		}
		const used = process.cpuUsage(cpu),
			{ path } = request,
			size =
				path === undefined
					? request.bytes.byteLength
					: (yield* Effect.tryPromise({ try: () => stat(path), catch: failed })).size;
		const sections = blocks.filter((b) => b.t === 'section').length;
		const sheets =
			Schema.is(Schema.Struct({ sheets: Schema.Array(Schema.Unknown) }))(json) &&
			r.reader !== 'json'
				? json.sheets.length
				: 0;
		const parsed: Parsed =
			r.kind === 'sheets'
				? { kind: 'data', json, images: images.list }
				: { kind: 'document', html: write(blocks), images: images.list };
		return {
			...parsed,
			meta: {
				...(usage ? { usage } : {}),
				stats: {
					pages: computeIngestPageCount(sections, sheets),
					bytes: size,
					cpuMs: Math.round((used.user + used.system) / 1000),
					wallMs: Math.round(performance.now() - t0)
				}
			}
		};
	});
	return (request) => ingest(request);
}
