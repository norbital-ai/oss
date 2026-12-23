// What `read_file` shows of an ingest: its lines or the lines that hold a text, its data's summary, a page or an image.
import { Effect, Option, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { dataSummary, grep, imagesIn, StoredFile, WINDOW_IMAGES } from '../ingest.ts';
import type { readFileTool } from './definitions.ts';
import { sourceFile } from './files.ts';
import { err, ok } from './helpers.ts';
import type { Ingest } from './ingests.ts';
import { pageOf } from './page.ts';
import { showPicture } from './picture.ts';
import type { ToolContext } from './types.ts';

export type ReadFileInput = Effect.Success<ReturnType<typeof readFileTool.decode>>;

const showPage = Effect.fnUntraced(function* (
	x: ToolContext,
	entry: {
		readonly id: string;
		readonly name: string;
		readonly source: string;
	},
	page: number,
	{ password }: ReadFileInput
) {
	const source = yield* sourceFile(x, entry.source);
	if (source === undefined || x.ingest === undefined) return err('The file is no longer stored.');
	const got = yield* x.ingest(source, { page, ...(password === undefined ? {} : { password }) });
	const picture = 'unsupported' in got ? undefined : got.images[0];
	if (picture === undefined) return err(`${entry.name} has no page ${page} to show.`);
	const { mime, bytes } = picture;
	const attached = yield* showPicture(x, {
		mime,
		bytes,
		name: `${entry.name} page ${page}`,
		id: `${entry.id}#page-${page}`
	});
	return ok({ page, attached });
});

/** A data ingest at a glance: a sheet is named as the data file names it, so a script reading the file finds the same key. */
const summaryOf = (
	output: string,
	name: string,
	file: StoredFile,
	text: string,
	images: number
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
		...(Array.isArray(summary)
			? {
					sheets: summary,
					note: `its rows: ${run}; input.files[0].bytes hold JSON { sheets: [{ name, columns, rows }] }${pictures}`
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
	const { db, files } = x.engine,
		{ name, ingest } = entry,
		o = ingest.output;
	if (ingest.status === 'ingesting')
		return ok({
			note: `Still being read: wait { jobs: ['${ingest.job ?? o}'] } returns when it ends.`
		});
	if (!('files' in entry) || files === undefined) {
		const reason = ingest.status === 'failed' ? ingest.error : undefined;
		return err(`The ingest of ${name} failed: ${reason ?? 'its files are not stored'}.`);
	}
	const rows = yield* db.rows(StoredFile, {
		text: `SELECT id, name, mime, size, key FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
		params: [JSON.stringify(entry.files.map((f) => f.id))]
	});
	const byId = new Map(rows.map((f) => [f.id, f])),
		main = byId.get(entry.id);
	if (main === undefined) return err(`The ingest ${o} is no longer stored: ingest the file again.`);
	const images = new Map(
		entry.files.flatMap(({ id }) => {
			const file = byId.get(id),
				image = file?.name.split('/images/')[1];
			return file === undefined || image === undefined ? [] : [[image, file] as const];
		})
	);
	const show = Effect.fn('AgentTool.showImage')(function* (image: string, file: StoredFile) {
		const bytes = yield* files.get(file.key, file.size);
		return yield* showPicture(x, {
			mime: file.mime,
			bytes,
			name: `${o} ${image}`,
			id: `${entry.id}#${image}`
		});
	});
	if (i.page !== undefined)
		return yield* showPage(x, { id: entry.id, name, source: ingest.source }, i.page, i);

	if (i.image !== undefined) {
		const image = [...images.keys()][i.image - 1],
			file = image === undefined ? undefined : images.get(image);
		if (image === undefined || file === undefined)
			return err(`${o} has ${images.size} images; image is 1-based.`);
		return ok({ image, attached: yield* show(image, file) });
	}

	const text = new TextDecoder().decode(yield* files.get(main.key, main.size));
	if (main.mime === 'application/json')
		return i.text
			? err(`${o} is data, not lines: find it with run_js { files: [{ id: '${main.id}' }] }.`)
			: summaryOf(o, name, main, text, images.size);
	if (i.text) return ok(hitsOf(o, text, i.text, i));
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
