// What the README's "Limits" promises at its own sizes: an ordinary file passes, one past a limit keeps all of it that
// fits and says what it left out, and only what could take the converter's memory from the others is refused. The large
// inputs are made here.
import { parser } from './parsers.ts';
import { zip } from './zip.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, onTestFinished, test } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { ingester } from '../src/ingest.ts';
import { readTo, spawned } from '../src/job.ts';
import { service } from '../src/server.ts';
import { transformer } from '../src/transform.ts';

const MiB = 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), 'convert-limits-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const text = (s: string) => new TextEncoder().encode(s);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const Parsed = Schema.fromJsonString(
	Schema.Struct({
		html: Schema.optionalKey(Schema.String),
		json: Schema.optionalKey(Schema.Unknown),
		images: Schema.Array(Schema.Struct({ bytes: Schema.String })),
		meta: Schema.Struct({
			stats: Schema.Struct({ pages: Schema.NullOr(Schema.Number), bytes: Schema.Number })
		})
	})
);
/** A file read as a job reads it, from the disk in a process of its own: its answer, and its pictures' size in MiB. */
const read = async (name: string, mime: string, bytes: Uint8Array, options = {}) => {
	const path = join(dir, name),
		out = `${path}.answer`;
	writeFileSync(path, bytes);
	await Effect.runPromise(spawned(120_000)({ name, mime, path, out, options }));
	const { images, ...answer } = Schema.decodeUnknownSync(Parsed)(readFileSync(out, 'utf8'));
	const size = images.reduce((sum, { bytes }) => sum + Buffer.byteLength(bytes, 'base64'), 0);
	return { ...answer, carried: Math.round(size / MiB), first: images[0]?.bytes ?? '' };
};
const html = async (...file: Parameters<typeof read>) => {
	const { html: document, ...rest } = await read(...file);
	if (document === undefined) throw new Error(`${file[0]} is no document`);
	return { html: document, ...rest };
};
const words = (s: string, sought: RegExp) => s.match(sought)?.length ?? 0;
/** A PNG's bytes: its header says `width` by `height`, its data holds one row of nothing. */
const png = (width: number, height: number) => {
	const chunk = (type: string, data: Uint8Array) => {
		const body = Buffer.concat([Buffer.from(type), data]),
			size = Buffer.alloc(4),
			sum = Buffer.alloc(4);
		size.writeUInt32BE(data.length);
		sum.writeUInt32BE(crc32(body));
		return Buffer.concat([size, body, sum]);
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(width, 0);
	head.writeUInt32BE(height, 4);
	head.set([8, 2], 8);
	return Buffer.concat([
		Buffer.from('89504e470d0a1a0a', 'hex'),
		chunk('IHDR', head),
		chunk('IDAT', deflateSync(Buffer.alloc(1024))),
		chunk('IEND', Buffer.alloc(0))
	]);
};
/** Width and height as a JPEG's frame header states them. */
const jpegSize = (bytes: Buffer) => {
	for (let at = 2; at < bytes.length; at += 2 + bytes.readUInt16BE(at + 2))
		if ([0xc0, 0xc1, 0xc2].includes(bytes[at + 1] ?? 0))
			return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
	return [];
};
/** A 64 by 48 JPEG brought to `size` bytes by comments of noise. */
const jpeg = (size: number) => {
	const seed = execFileSync(
		'ffmpeg',
		'-loglevel error -f lavfi -i testsrc=size=64x48 -frames:v 1 -f mjpeg -'.split(' ')
	);
	const noise: Buffer[] = [];
	for (let left = size - seed.length; left > 4; left -= 65_537) {
		const body = randomBytes(Math.min(left - 4, 65_533)),
			head = Buffer.from([0xff, 0xfe, 0, 0]);
		head.writeUInt16BE(body.length + 2, 2);
		noise.push(head, body);
	}
	return Buffer.concat([seed.subarray(0, 2), ...noise, seed.subarray(2)]);
};
/** A PDF of `pages` pages, each its number as text, a picture of its own where given one, at `size` points. */
const pdf = (
	pages: number,
	picture?: (page: number) => Buffer | undefined,
	[width, height]: readonly [number, number] = [595, 842]
) => {
	const out: Buffer[] = [],
		offsets: number[] = [];
	let at = 0;
	const put = (...parts: (string | Buffer)[]) => {
		for (const part of parts) {
			const bytes = typeof part === 'string' ? Buffer.from(part) : part;
			out.push(bytes);
			at += bytes.length;
		}
	};
	const object = (n: number, dictionary: string, stream?: Buffer) => {
		offsets[n] = at;
		put(`${n} 0 obj\n`);
		if (stream === undefined) put(`<< ${dictionary} >>`);
		else put(`<< ${dictionary} /Length ${stream.length} >>\nstream\n`, stream, '\nendstream');
		put('\nendobj\n');
	};
	const first = (page: number) => 1 + page * 3;
	put('%PDF-1.4\n');
	object(1, '/Type /Catalog /Pages 2 0 R');
	const kids = Array.from({ length: pages }, (_, i) => `${first(i + 1)} 0 R`).join(' ');
	object(2, `/Type /Pages /Count ${pages} /Kids [${kids}]`);
	object(3, '/Type /Font /Subtype /Type1 /BaseFont /Helvetica');
	for (let page = 1; page <= pages; page++) {
		const n = first(page),
			drawn = picture?.(page);
		object(
			n,
			`/Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${n + 1} 0 R
			/Resources << /Font << /F 3 0 R >> ${drawn ? `/XObject << /I ${n + 2} 0 R >>` : ''} >>`
		);
		object(
			n + 1,
			'',
			Buffer.from(
				`BT /F 12 Tf 40 700 Td (Page number ${page}) Tj ET${drawn ? ' q 200 0 0 150 40 400 cm /I Do Q' : ''}`
			)
		);
		if (drawn)
			object(
				n + 2,
				'/Type /XObject /Subtype /Image /Width 64 /Height 48 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode',
				drawn
			);
		else object(n + 2, '');
	}
	const table = at,
		size = offsets.length;
	put(`xref\n0 ${size}\n0000000000 65535 f \n`);
	for (let n = 1; n < size; n++) put(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
	put(`trailer << /Size ${size} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`);
	return Buffer.concat(out);
};
const NS = 'http://schemas.openxmlformats.org';
const REL = `${NS}/officeDocument/2006/relationships`;
const relations = (...targets: (readonly [type: string, target: string])[]) =>
	text(
		`<Relationships xmlns="${NS}/package/2006/relationships">${targets.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`
	);
/** A Word file of pictures, each after its own line of text. */
const docx = (pictures: readonly Buffer[]) =>
	zip(
		{
			'[Content_Types].xml': text(
				`<Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="${DOCX}.main+xml"/></Types>`
			),
			'_rels/.rels': relations(['officeDocument', 'word/document.xml']),
			'word/_rels/document.xml.rels': relations(
				...pictures.map((_, i) => ['image', `media/${i}.jpg`] as const)
			),
			'word/document.xml': text(
				`<w:document xmlns:w="${NS}/wordprocessingml/2006/main" xmlns:wp="${NS}/drawingml/2006/wordprocessingDrawing" xmlns:a="${NS}/drawingml/2006/main" xmlns:pic="${NS}/drawingml/2006/picture" xmlns:r="${REL}"><w:body>${pictures
					.map(
						(_, i) =>
							`<w:p><w:r><w:t>Photo ${i + 1} 照片</w:t></w:r></w:p><w:p><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="${i + 1}" name="p"/><a:graphic><a:graphicData uri="${NS}/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${i + 1}" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId${i + 1}"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
					)
					.join('')}</w:body></w:document>`
			),
			...Object.fromEntries(pictures.map((bytes, i) => [`word/media/${i}.jpg`, bytes]))
		},
		0
	);
/** A workbook of one sheet: its rows as XML, and pictures one below the other. */
const xlsx = (rows: string, pictures: readonly Buffer[] = []) => {
	const drawn = pictures.length > 0;
	return zip({
		'[Content_Types].xml': text(
			`<Types xmlns="${NS}/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="${XLSX}.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${XLSX.replace('.sheet', '.worksheet')}+xml"/></Types>`
		),
		'_rels/.rels': relations(['officeDocument', 'xl/workbook.xml']),
		'xl/workbook.xml': text(
			`<workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
		),
		'xl/_rels/workbook.xml.rels': relations(['worksheet', 'worksheets/sheet1.xml']),
		'xl/worksheets/sheet1.xml': text(
			`<worksheet xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${REL}"><sheetData>${rows}</sheetData>${drawn ? '<drawing r:id="rId1"/>' : ''}</worksheet>`
		),
		...(drawn
			? {
					'xl/worksheets/_rels/sheet1.xml.rels': relations(['drawing', '../drawings/drawing1.xml']),
					'xl/drawings/drawing1.xml': text(
						`<xdr:wsDr xmlns:xdr="${NS}/drawingml/2006/spreadsheetDrawing" xmlns:a="${NS}/drawingml/2006/main" xmlns:r="${REL}">${pictures.map((_, i) => `<xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>${i}</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId${i + 1}"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor>`).join('')}</xdr:wsDr>`
					),
					'xl/drawings/_rels/drawing1.xml.rels': relations(
						...pictures.map((_, i) => ['image', `../media/${i}.jpg`] as const)
					),
					...Object.fromEntries(pictures.map((bytes, i) => [`xl/media/${i}.jpg`, bytes]))
				}
			: {})
	});
};
const Book = Schema.Struct({
	sheets: Schema.Array(
		Schema.Struct({
			columns: Schema.Array(Schema.String),
			rows: Schema.Array(Schema.Array(Schema.Unknown)),
			images: Schema.optionalKey(Schema.Array(Schema.Struct({ row: Schema.Number }))),
			images_left_out: Schema.optionalKey(Schema.Number)
		})
	)
});
const book = async (name: string, bytes: Uint8Array, mime = XLSX) => {
	const { json, carried } = await read(name, mime, bytes);
	const [sheet] = Schema.decodeUnknownSync(Book)(json).sheets;
	if (sheet === undefined) throw new Error(`${name} has no sheet`);
	return { sheet, carried };
};

const ffmpeg = (args: readonly string[], name: string, path: string) =>
	Effect.runPromise(
		transformer(60_000)({ files: [{ name, mime: 'image/jpeg', path }], ffmpeg: args })
	);
parser(
	'a phone photo of 24 or 48 megapixels is turned, scaled and written as PNG',
	async () => {
		for (const [width, height] of [
			[6048, 4032],
			[8064, 6048]
		] as const) {
			// as it is kept: under no name of its own
			const photo = join(dir, `photo-${width}`);
			execFileSync('ffmpeg', [
				...'-loglevel error -y -f lavfi -i'.split(' '),
				`testsrc2=size=${width}x${height}`,
				...'-frames:v 1 -pix_fmt yuvj420p -q:v 4 -f mjpeg'.split(' '),
				photo
			]);
			const turned = await ffmpeg(
				['-i', 'photo', '-vf', 'transpose=1', 'turned.jpg'],
				'photo',
				photo
			);
			assert.deepEqual(jpegSize(Buffer.from(turned.files[0]?.bytes ?? '', 'base64')), [
				height,
				width
			]);
			const other = await ffmpeg(
				['-i', 'photo', '-vf', 'scale=1600:-1', 'small.jpg', 'whole.png'],
				'photo',
				photo
			);
			const [small, whole] = other.files.map(({ bytes }) => Buffer.from(bytes, 'base64'));
			assert.deepEqual(jpegSize(small ?? Buffer.alloc(0))[0], 1600);
			assert.deepEqual([whole?.readUInt32BE(16), whole?.readUInt32BE(20)], [width, height]);
			await assert.rejects(
				ffmpeg(['-i', 'photo', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'raw'], 'photo', photo),
				/That wrote over 64 MiB/
			);
		}
	},
	120_000
);
parser(
	'a picture that claims more pixels than memory holds is refused before one is made',
	async () => {
		for (const side of [100_000, 16_000]) {
			const path = join(dir, `bomb-${side}`);
			writeFileSync(path, png(side, side));
			await assert.rejects(
				ffmpeg(['-i', 'bomb', '-vf', 'scale=100:-1', 'a.jpg'], 'bomb', path),
				new RegExp(`${side}x${side} pixels, over the 67,108,864 one may have`)
			);
			assert.match((await ffmpeg(['-i', 'bomb'], 'bomb', path)).log, /Stream #0:0: Video: png/);
		}
	}
);

parser(
	'a document answers with 90 MiB of pictures; past 128 it leaves out what does not fit, in its place, and keeps its text',
	async () => {
		const photos = new Array<Buffer>(5).fill(jpeg(30 * MiB));
		for (const [name, mime, make] of [
			['photos.docx', DOCX, docx],
			[
				'photos.pdf',
				'application/pdf',
				(some: Buffer[]) => pdf(some.length, (page) => some[page - 1])
			]
		] as const) {
			const whole = await html(name, mime, make(photos.slice(0, 3)));
			assert.equal(whole.carried, 90, name);
			assert.doesNotMatch(whole.html, /left out|not shown/, name);
			const part = await html(name, mime, make(photos));
			assert.equal(part.carried, 120, name);
			assert.equal(words(part.html, /<img /g), 4, name);
			assert.equal(words(part.html, /(Photo|Page number) \d/g), 5, name);
			assert.match(part.html, /\[picture left out: one answer carries 128 MiB of pictures\]/, name);
		}
	},
	60_000
);
test('a workbook with more pictures than an answer carries keeps its cells, the pictures that fit, and a count of the rest', async () => {
	const photos = new Array<Buffer>(5).fill(randomBytes(30 * MiB));
	const { sheet, carried } = await book(
		'photos.xlsx',
		xlsx('<row r="1"><c r="A1"><v>7</v></c></row>', photos)
	);
	assert.deepEqual(sheet.rows[0], [7]);
	assert.equal(carried, 120);
	assert.deepEqual([sheet.images?.map(({ row }) => row), sheet.images_left_out], [[0, 1, 2, 3], 1]);
}, 60_000);

parser(
	'a PDF of over 2,000 pages is read to its last page, and any page of it is a picture',
	async () => {
		const bytes = pdf(2001);
		const { html: out, meta } = await html('long.pdf', 'application/pdf', bytes);
		assert.equal(meta.stats.pages, 2001);
		assert.equal(meta.stats.bytes, bytes.length);
		assert.deepEqual(
			[...out.matchAll(/<section data-page="(\d+)">\n<p>Page number (\d+)<\/p>/g)].map((m) => [
				m[1],
				m[2]
			]),
			Array.from({ length: 2001 }, (_, i) => [`${i + 1}`, `${i + 1}`])
		);
		const last = await html('long.pdf', 'application/pdf', bytes, { page: 2001 });
		assert.equal(words(last.html, /<img /g), 1);
	},
	60_000
);
parser(
	'a page is drawn at 200 dpi, and one too large for that as large as memory allows',
	async () => {
		const drawn = async (size: readonly [number, number]) => {
			const { first } = await html('page.pdf', 'application/pdf', pdf(1, undefined, size), {
				page: 1
			});
			return jpegSize(Buffer.from(first, 'base64'));
		};
		// A3: 297 by 420 mm
		assert.deepEqual(await drawn([841.89, 1190.55]), [2339, 3308]);
		const [width = 0, height = 0] = await drawn([14_400, 14_400]);
		assert.ok(width * height <= 64 * MiB && width * height > 63 * MiB, `${width} by ${height}`);
	}
);

test('a workbook of two million cells is read', async () => {
	const names = Array.from('ABCDEFGHIJKLMNOPQRST');
	const rows = Array.from(
		{ length: 100_000 },
		(_, r) =>
			`<row r="${r + 1}">${names.map((name, c) => `<c r="${name}${r + 1}"><v>${r * 20 + c}</v></c>`).join('')}</row>`
	);
	const { sheet } = await book('full.xlsx', xlsx(rows.join('')));
	assert.equal(sheet.rows.length * sheet.columns.length, 2_000_000);
	assert.equal(sheet.rows.at(-1)?.at(-1), 1_999_999);
}, 60_000);
test('an old workbook is read with an Office file on one of its sheets, and at over 64 MiB', async () => {
	const xls = fixture('tables.xls'),
		rows = (await book('tables.xls', xls, 'application/vnd.ms-excel')).sheet.rows;
	for (const more of [fixture('tables.docx'), Buffer.alloc(65 * MiB)])
		assert.deepEqual(
			(await book('more.xls', Buffer.concat([xls, more]), 'application/vnd.ms-excel')).sheet.rows,
			rows
		);
});
test('a text of a million lines is read', async () => {
	const lines = Array.from({ length: 1_000_000 }, (_, i) => `line ${i}`).join('\n');
	assert.equal((await html('log.txt', 'text/plain', text(lines))).html, `<pre>\n${lines}\n</pre>`);
});

test('a file over 20 MiB goes to the raw route: JSON of its bytes says so, and a recording has the limit of a file', async () => {
	const svc = service({
		keys: ['k'],
		database: join(dir, 'jobs.db'),
		pollMs: 20,
		convert: () => Effect.die('not a conversion'),
		ingest: readTo(ingester({ transcribe: (recording) => Effect.die(recording) })),
		transcribes: true
	});
	onTestFinished(() => svc.stop());
	await new Promise<void>((ready) => svc.server.listen(0, ready));
	const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Number }))(
		svc.server.address()
	);
	const call = (path: string, body?: string | Uint8Array<ArrayBuffer>) =>
		fetch(`http://localhost:${port}${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: { authorization: 'Bearer k' },
			...(body === undefined ? {} : { body })
		});
	const Job = Schema.Struct({ id: Schema.String });
	const value = JSON.stringify({
		rows: Array.from({ length: 1_000_000 }, (_, i) => ({ id: i, n: 'name' }))
	});
	assert.ok(value.length > 20 * MiB);
	const json = JSON.stringify({
		name: 'rows.json',
		mime: 'application/json',
		bytes: Buffer.from(value).toString('base64')
	});
	const refused = await call('/v1/ingest', json);
	assert.equal(refused.status, 413);
	assert.match(await refused.text(), /\/v1\/ingest\/raw/);
	const raw = await call('/v1/ingest/raw?name=rows.json&mime=application/json', value);
	assert.equal(raw.status, 202);
	const { id } = Schema.decodeUnknownSync(Job)(await raw.json());
	await (await call(`/v1/jobs/${id}/events`)).text();
	const answer = await (await call(`/v1/jobs/${id}/result`)).text();
	assert.ok(answer.includes('{"id":999999,"n":"name"}'));
	const recording = await call(
		'/v1/ingest/raw?name=meeting.mp4&mime=video/mp4',
		new Uint8Array(65 * MiB)
	);
	assert.equal(recording.status, 202);
}, 60_000);

parser(
	'a locked PDF over 64 MiB opens with its password',
	async () => {
		const open = join(dir, 'open.pdf'),
			locked = join(dir, 'locked.pdf');
		const photo = jpeg(25 * MiB);
		writeFileSync(
			open,
			pdf(3, () => photo)
		);
		execFileSync('mutool', ['clean', '-E', 'aes-256', '-U', 'secret', '-O', 'owner', open, locked]);
		const out = await html('locked.pdf', 'application/pdf', readFileSync(locked), {
			password: 'secret'
		});
		assert.equal(out.carried, 75);
	},
	60_000
);
parser(
	'the engine of a read past its wall ends with it',
	async () => {
		const cells = Array.from(
			{ length: 400_000 },
			(_, i) =>
				`<table:table-row><table:table-cell office:value-type="float" office:value="${i}"><text:p>${i}</text:p></table:table-cell></table:table-row>`
		);
		const urn = 'urn:oasis:names:tc:opendocument:xmlns';
		const path = join(dir, 'slow.ods');
		writeFileSync(
			path,
			zip({
				mimetype: text('application/vnd.oasis.opendocument.spreadsheet'),
				'META-INF/manifest.xml': text(
					`<manifest:manifest xmlns:manifest="${urn}:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`
				),
				'content.xml': text(
					`<office:document-content xmlns:office="${urn}:office:1.0" xmlns:table="${urn}:table:1.0" xmlns:text="${urn}:text:1.0"><office:body><office:spreadsheet><table:table table:name="A">${cells.join('')}</table:table></office:spreadsheet></office:body></office:document-content>`
				)
			})
		);
		const running = () =>
			execFileSync('ps', ['-eo', 'stat,args'])
				.toString()
				.split('\n')
				.filter(
					(line) => !line.startsWith('Z') && line.includes('soffice') && line.includes('slow.ods')
				);
		const mime = 'application/vnd.oasis.opendocument.spreadsheet';
		const read = Effect.runPromise(
			Effect.flip(spawned(1500)({ name: 'slow.ods', mime, path, out: join(dir, 'slow.out') }))
		);
		await new Promise((later) => setTimeout(later, 1000));
		assert.ok(running().length > 0, 'LibreOffice is at work');
		assert.match((await read).message, /longer than 2 s/);
		assert.deepEqual(running(), []);
	},
	30_000
);
