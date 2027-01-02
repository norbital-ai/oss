// Word and PowerPoint by office_oxide, a program that reads doc, docx and pptx into one document model: hidden text and
// deleted revisions left out, footnotes, text boxes, content controls, merged cells and nested tables kept. The
// OpenDocument formats, ppt and rtf go through LibreOffice, their reference reader, into the formats it reads.
import { basename, extname, join } from 'node:path';
import { Effect, Schema } from 'effect';
import { escape, inline, picture, type Block, type Images } from '../blocks.ts';
import { PICTURES_BYTES, RESERVE_BYTES } from '../budget.kernel.ts';
import { assertRegularFile, confined } from '../confined.ts';
import { scratch, tool } from './tools.ts';

interface Node {
	readonly type?: string | undefined;
	readonly text?: string | undefined;
	readonly bold?: boolean | undefined;
	readonly italic?: boolean | undefined;
	readonly marker?: string | null | undefined;
	readonly note_id?: number | undefined;
	readonly level?: number | undefined;
	readonly ordered?: boolean | undefined;
	readonly alt_text?: string | null | undefined;
	readonly data?: string | null | undefined;
	readonly format?: string | null | undefined;
	readonly content?: string | readonly Node[] | undefined;
	readonly rows?:
		| readonly { readonly is_header?: boolean | undefined; readonly cells: readonly Cell[] }[]
		| undefined;
	readonly items?: readonly Item[] | undefined;
}
interface Cell {
	readonly content: readonly Node[];
	readonly col_span?: number | undefined;
	readonly row_span?: number | undefined;
}
interface Item {
	readonly content: readonly Node[];
	readonly nested?: Node | null | undefined;
}
const Nodes: Schema.Codec<readonly Node[], unknown> = Schema.Array(
	Schema.suspend(() => NodeSchema)
);
const CellSchema: Schema.Codec<Cell, unknown> = Schema.Struct({
	content: Nodes,
	col_span: Schema.optional(Schema.Number),
	row_span: Schema.optional(Schema.Number)
});
const ItemSchema: Schema.Codec<Item, unknown> = Schema.Struct({
	content: Nodes,
	nested: Schema.optional(Schema.NullOr(Schema.suspend(() => NodeSchema)))
});
// open by design: a type this reader has not met decodes, and its text still lands
const NodeSchema: Schema.Codec<Node, unknown> = Schema.Struct({
	type: Schema.optional(Schema.String),
	text: Schema.optional(Schema.String),
	bold: Schema.optional(Schema.Boolean),
	italic: Schema.optional(Schema.Boolean),
	marker: Schema.optional(Schema.NullOr(Schema.String)),
	note_id: Schema.optional(Schema.Number),
	level: Schema.optional(Schema.Number),
	ordered: Schema.optional(Schema.Boolean),
	alt_text: Schema.optional(Schema.NullOr(Schema.String)),
	data: Schema.optional(Schema.NullOr(Schema.String)),
	format: Schema.optional(Schema.NullOr(Schema.String)),
	content: Schema.optional(Schema.Union([Schema.String, Nodes])),
	rows: Schema.optional(
		Schema.Array(
			Schema.Struct({ is_header: Schema.optional(Schema.Boolean), cells: Schema.Array(CellSchema) })
		)
	),
	items: Schema.optional(Schema.Array(ItemSchema))
});
const Part = Schema.NullOr(Schema.Struct({ content: Nodes }));
const Section = Schema.Struct({
	title: Schema.optional(Schema.NullOr(Schema.String)),
	elements: Nodes,
	header: Schema.optional(Part),
	footer: Schema.optional(Part),
	first_page_header: Schema.optional(Part),
	first_page_footer: Schema.optional(Part),
	even_page_header: Schema.optional(Part),
	even_page_footer: Schema.optional(Part),
	speaker_notes: Schema.optional(Schema.NullOr(Nodes))
});
const Document = Schema.fromJsonString(
	Schema.Struct({
		metadata: Schema.optional(
			Schema.Struct({ warnings: Schema.optional(Schema.Array(Schema.String)) })
		),
		sections: Schema.Array(Section)
	})
);

const MIME: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif' };
const nodes = (content: Node['content']) => (typeof content === 'string' ? [] : (content ?? []));
/** A run of the same weight and slant stays one `strong` or `em`, however the file cut it. */
const htmlOf = (content: Node['content']) => {
	const runs: { html: string; strong: boolean; em: boolean }[] = [];
	for (const n of nodes(content)) {
		const strong = n.bold === true,
			em = n.italic === true,
			html =
				n.type === 'text'
					? escape(n.text ?? '')
					: n.type === 'line_break'
						? '<br>'
						: n.type === 'footnote_ref' || n.type === 'endnote_ref'
							? `[${escape(String(n.marker ?? n.note_id ?? ''))}]`
							: '';
		const last = runs.at(-1);
		if (last !== undefined && last.strong === strong && last.em === em) last.html += html;
		else if (html !== '') runs.push({ html, strong, em });
	}
	return runs.map((run) => inline(run.html, run)).join('');
};
const blocks = (elements: readonly Node[], drawn: (image: Node) => Block[]): Block[] =>
	elements.flatMap((n): Block[] => {
		switch (n.type) {
			case 'heading':
				return [{ t: 'h', level: n.level ?? 1, html: htmlOf(n.content) }];
			case 'paragraph': {
				const html = htmlOf(n.content);
				return html === '' ? [] : [{ t: 'p', html }];
			}
			case 'code_block':
				return [{ t: 'pre', text: typeof n.content === 'string' ? n.content : '' }];
			case 'list':
				return [
					{
						t: 'list',
						ordered: n.ordered === true,
						items: (n.items ?? []).map((item) => [
							...blocks(item.content, drawn),
							...(item.nested ? blocks([{ ...item.nested, type: 'list' }], drawn) : [])
						])
					}
				];
			case 'table':
				return [
					{
						t: 'table',
						rows: (n.rows ?? []).map((row) =>
							row.cells.map((cell) => ({
								// a cell running down out of the head would leave it: such a table has no head
								header: row.is_header === true && row.cells.every((c) => (c.row_span ?? 1) === 1),
								colspan: cell.col_span ?? 1,
								rowspan: cell.row_span ?? 1,
								blocks: blocks(cell.content, drawn)
							}))
						)
					}
				];
			case 'image':
				return drawn(n);
			case 'footnote':
			case 'endnote':
				return blocks(nodes(n.content), drawn).map((b, i) =>
					i === 0 && b.t === 'p'
						? { ...b, html: `[${escape(String(n.marker ?? n.note_id ?? ''))}] ${b.html}` }
						: b
				);
			default:
				return blocks(nodes(n.content), drawn);
		}
	});

const failed = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));
const DATA = '"data": "';
/** The model's JSON with each picture cut out and its number in its place: as text they would be held four times over. */
const cut = (json: Buffer) => {
	const pictures: Buffer[] = [],
		rest: Buffer[] = [];
	let from = 0;
	for (let at = json.indexOf(DATA); at !== -1; at = json.indexOf(DATA, from)) {
		const start = at + DATA.length;
		rest.push(json.subarray(from, start), Buffer.from(String(pictures.length)));
		from = json.indexOf('"', start);
		pictures.push(json.subarray(start, from));
	}
	return { pictures, text: Buffer.concat([...rest, json.subarray(from)]).toString() };
};
/** A document's blocks: slides a section each, the title the model holds apart; a page's header and footer once. */
export const officeBlocks = (json: Buffer, slides: boolean, images: Images) =>
	Effect.gen(function* () {
		const { pictures, text } = cut(json),
			{ metadata, sections } = yield* Schema.decodeUnknownEffect(Document)(text).pipe(
				Effect.mapError(failed)
			),
			// it says once that pictures past its memory are left out, and keeps the place of each
			short =
				metadata?.warnings?.some((said) => said.includes('image bytes were left out')) === true,
			drawn = (n: Node): Block[] => {
				const mime = MIME[n.format ?? ''],
					data = n.data ? pictures[Number(n.data)] : undefined,
					alt = n.alt_text ?? '';
				// emf, wmf, tiff and bmp have no browser pixels
				if (mime === undefined) return [];
				if (data === undefined) return short ? [picture(undefined, alt)] : [];
				return [picture(images.add(Buffer.from(data.toString('latin1'), 'base64'), mime), alt)];
			};
		if (slides)
			return sections.map((s, i): Block => {
				const body = blocks(s.elements, drawn),
					title = escape(s.title ?? ''),
					titled = title === '' || body.some((b) => b.t === 'h' && b.html === title);
				return {
					t: 'section',
					kind: 'slide',
					n: i + 1,
					blocks: [
						...(titled ? [] : [{ t: 'h' as const, level: 1, html: title }]),
						...body,
						...blocks(s.speaker_notes ?? [], drawn)
					]
				};
			});
		const seen = new Set<string>();
		const once = sections.flatMap((s) =>
			[
				s.first_page_header,
				s.header,
				s.even_page_header,
				s.first_page_footer,
				s.footer,
				s.even_page_footer
			].flatMap((part) => {
				const id = JSON.stringify(part?.content ?? []);
				if (part === undefined || part === null || seen.has(id)) return [];
				seen.add(id);
				return blocks(part.content, drawn);
			})
		);
		return [...sections.flatMap((s) => blocks(s.elements, drawn)), ...once];
	});
const LIBREOFFICE_READS = [
	'read-file,read-dir:/etc/libreoffice',
	'read-file:/etc/passwd',
	'read-file:/etc/nsswitch.conf',
	'read-file:/etc/localtime',
	'read-file:/proc/cpuinfo',
	'read-file:/proc/meminfo',
	'read-file:/proc/stat',
	'read-file,read-dir:/sys/devices/system/cpu',
	// LibreOffice hardcodes /tmp/OSL_PIPE_* for single-instance IPC even with --nolockcheck/XDG_RUNTIME_DIR; no read/list/write access to /tmp is granted.
	'make-sock,remove-file:/tmp'
];
const LIBREOFFICE_WORK_RIGHTS = ['remove-dir', 'refer'];

/**
 * office_oxide over a file on disk, its name telling the format. Its pictures take half the memory it is given: it leaves
 * out those past that.
 */
export const office = (path: string, slides: boolean, images: Images, readPath = path) =>
	tool('office-oxide', ['ir', '--limit', `memory_bytes=${2 * PICTURES_BYTES}`, path], {
		reads: [readPath]
	}).pipe(Effect.flatMap((stdout) => officeBlocks(stdout, slides, images)));
/**
 * `path` converted by LibreOffice, in a profile of its own: the path of the file it wrote. Without `timeoutMs` it runs
 * until the read it is part of ends.
 */
export const converted = (path: string, to: string, readPath = path, timeoutMs?: number) =>
	Effect.gen(function* () {
		const out = yield* scratch;
		yield* confined(
			'soffice',
			[
				'--headless',
				'--norestore',
				`-env:UserInstallation=file://${out}/profile`,
				'--convert-to',
				to,
				'--outdir',
				out,
				path
			],
			{
				reads: [readPath],
				extraReads: LIBREOFFICE_READS,
				extraWorkRights: LIBREOFFICE_WORK_RIGHTS,
				work: out,
				fileBytes: RESERVE_BYTES,
				...(timeoutMs === undefined ? {} : { timeoutMs }),
				captureStdout: false
			}
		).pipe(Effect.mapError((failure) => new Error(failure.message)));
		const result = join(out, `${basename(path, extname(path))}.${to}`);
		yield* Effect.try({ try: () => assertRegularFile(result), catch: failed });
		return result;
	});
