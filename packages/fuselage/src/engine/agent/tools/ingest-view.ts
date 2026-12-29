// What `read_file` shows of an ingest: its lines or the lines that hold a text, its data's summary, a page or an image.
import { Effect, Option, Schema } from 'effect';
import { FacilityFailure } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import {
	dataSummary,
	grep,
	imagesIn,
	isUtf8Text,
	StoredFile,
	TEXT_MIME,
	WINDOW_IMAGES
} from '../ingest.ts';
import type { readFileTool } from './definitions.ts';
import { sourceFile } from './files.ts';
import { err, ok } from './helpers.ts';
import type { Ingest } from './ingests.ts';
import { pageOf } from './page.ts';
import { showPicture } from './picture.ts';
import type { ToolContext } from './types.ts';

export type ReadFileInput = Effect.Success<ReturnType<typeof readFileTool.decode>>;

/** One page of a stored PDF as a picture. */
export const pagePicture = Effect.fn('AgentTool.pagePicture')(function* (
	x: ToolContext,
	source: string,
	page: number,
	password?: string
) {
	const file = yield* sourceFile(x, source);
	if (file === undefined || x.ingest === undefined)
		return yield* FacilityFailure.invalid('The file is no longer stored.');
	const got = yield* x.ingest(file, { page, ...(password === undefined ? {} : { password }) });
	const picture = 'unsupported' in got ? undefined : got.images[0];
	return picture ?? (yield* FacilityFailure.invalid(`${file.name} has no page ${page} to show.`));
});

/** The stored files of an ingest that ended: its text or data, and its images by name in their order. */
const storedOf = Effect.fnUntraced(function* (x: ToolContext, entry: Ingest) {
	const { ingest, name } = entry;
	if (!('files' in entry)) {
		const reason = ingest.status === 'failed' ? ingest.error : undefined;
		return yield* FacilityFailure.invalid(
			`The ingest of ${name} failed: ${reason ?? 'its files are not stored'}.`
		);
	}
	const rows = yield* x.engine.db.rows(StoredFile, {
		text: `SELECT id, name, mime, size, key FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
		params: [JSON.stringify(entry.files.map((f) => f.id))]
	});
	const byId = new Map(rows.map((f) => [f.id, f])),
		main = byId.get(entry.id);
	if (main === undefined)
		return yield* FacilityFailure.invalid(
			`The ingest ${ingest.output} is no longer stored: ingest the file again.`
		);
	const images = new Map(
		entry.files.flatMap(({ id }) => {
			const file = byId.get(id),
				image = file?.name.split('/images/')[1];
			return file === undefined || image === undefined ? [] : [[image, file] as const];
		})
	);
	return { id: entry.id, main, images };
});
/** The `n`th image of a document that was read (1-based). */
export const imageOf = Effect.fn('AgentTool.imageOf')(function* (
	x: ToolContext,
	entry: Ingest,
	n: number
) {
	const { id, images } = yield* storedOf(x, entry),
		[image, file] = [...images][n - 1] ?? [];
	if (image === undefined || file === undefined)
		return yield* FacilityFailure.invalid(
			`${entry.ingest.output} has ${images.size} images; image is 1-based.`
		);
	return { id, image, file };
});

/** A data file that is text as it was sent (a CSV, a JSON), whole where it is short. */
const writtenText = Effect.fnUntraced(function* (x: ToolContext, { ingest }: Ingest) {
	const file = ingest.entry === undefined ? yield* sourceFile(x, ingest.source) : undefined;
	if (file === undefined || x.engine.files === undefined) return undefined;
	if (file.size > WHOLE_TEXT_BYTES || !TEXT_MIME.test(file.mime)) return undefined;
	const bytes = yield* x.engine.files.get(file.key, file.size);
	return isUtf8Text(bytes) ? new TextDecoder().decode(bytes) : undefined;
});
/** The longest data file answered with its text beside its summary. */
const WHOLE_TEXT_BYTES = 16 * 1024;

/**
 * A data ingest at a glance: a sheet is named as the data file names it, so a script reading the file finds the same key.
 * `source`: the stored file it was read from, when this turn may print it to PDF as it is laid out.
 */
const summaryOf = (
	output: string,
	name: string,
	file: StoredFile,
	text: string,
	images: number,
	source: string | undefined,
	written: string | undefined
) => {
	const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text);
	if (Option.isNone(json))
		return err(`The ingest ${output} is no longer readable: ingest the file again.`);
	const summary = dataSummary(json.value),
		run = `run_js { files: [{ id: '${file.id}' }] }`,
		pictures = images === 0 ? '' : `; its images: read_file { id: ${output}, image: n }`;
	return ok({
		output,
		file: name,
		...(written === undefined ? {} : { text: written }),
		...(Array.isArray(summary)
			? {
					sheets: summary,
					note: `its rows: ${run}; input.files[0].bytes hold JSON { sheets: [{ name, columns, rows }] }${source === undefined ? '' : `; the sheet itself as a PDF: ctx.convert.document({ file: { id: '${source}' } }, { to: 'pdf', name: 'sheet.pdf' })`}${pictures}`
				}
			: { data: summary, note: `its data: ${run}${pictures}` })
	});
};

const hitsOf = (output: string, html: string, text: string, i: ReadFileInput): Json => {
	const skip = Math.max(0, (i.offset ?? 1) - 1),
		{ total, hits } = grep(html, text, Math.min(50, Math.max(1, i.limit ?? 50)), 'html', skip),
		note =
			total === 0
				? `No line of ${output} holds '${text}'.`
				: total > hits.length
					? `${total - hits.length} more hits`
					: undefined;
	return {
		output,
		total,
		hits,
		...(skip + hits.length < total ? { next: skip + hits.length + 1 } : {}),
		...(note === undefined ? {} : { note })
	};
};

export const readIngest = Effect.fn('AgentTool.readIngest')(function* (
	x: ToolContext,
	entry: Ingest,
	i: ReadFileInput
) {
	const { files } = x.engine,
		{ name, ingest } = entry,
		o = ingest.output;
	if (ingest.status === 'ingesting')
		return ok({
			note: `Still being read: wait { jobs: ['${ingest.job ?? o}'] } returns when it ends.`
		});
	if (files === undefined) return err('This host stores no files.');
	const { id, main, images } = yield* storedOf(x, entry);
	const show = Effect.fn('AgentTool.showImage')(function* (image: string, file: StoredFile) {
		const bytes = yield* files.get(file.key, file.size);
		return yield* showPicture(x, {
			mime: file.mime,
			bytes,
			name: `${o} ${image}`,
			id: `${id}#${image}`
		});
	});
	if (i.page !== undefined) {
		const picture = yield* pagePicture(x, ingest.source, i.page, i.password);
		const attached = yield* showPicture(x, {
			mime: picture.mime,
			bytes: picture.bytes,
			name: `${name} page ${i.page}`,
			id: `${id}#page-${i.page}`
		});
		return ok({ page: i.page, attached });
	}
	if (i.image !== undefined) {
		const { image, file } = yield* imageOf(x, entry, i.image);
		return ok({ image, attached: yield* show(image, file) });
	}

	const text = new TextDecoder().decode(yield* files.get(main.key, main.size)),
		printable =
			x.mode === 'agent' && x.engine.convert?.transform !== undefined && ingest.entry === undefined;
	if (main.mime === 'application/json')
		return i.find
			? err(`${o} is data, not lines: find it with run_js { files: [{ id: '${main.id}' }] }.`)
			: summaryOf(
					o,
					name,
					main,
					text,
					images.size,
					printable ? ingest.source : undefined,
					yield* writtenText(x, entry)
				);
	if (i.find) return ok(hitsOf(o, text, i.find, i));
	const lines = yield* pageOf({ heading: `Read ${name} (${o})`, id: o, text, format: 'html' }, i),
		inLines = imagesIn(lines, [...images.keys()]),
		shown = inLines.slice(0, WINDOW_IMAGES);
	const views = yield* Effect.forEach(shown, (image) => {
		const file = images.get(image);
		return file === undefined
			? Effect.succeed([])
			: Effect.map(show(image, file), (view) => [`${image}: ${view}`]);
	});
	return ok(
		[
			...lines,
			...views.flat(),
			...(inLines.length > shown.length
				? [`${inLines.length - shown.length} more images: read_file { id: ${o}, image: n }`]
				: [])
		].join('\n')
	);
});
