// `ffmpeg`: pictures, video and sound changed by its own command line, run by the host's converter: what it writes comes
// into the turn's view, is saved for the person, or both. And a video as `read_file` shows it.
import { FacilityFailure, type IngestFile, Port } from '@norbital-ai/host-api';
import { sha256_hex } from '@norbital-ai/store';
import { Effect } from 'effect';
import type { Convert } from '../../ports.ts';
import { route } from '../ingest.ts';
import { output_type, RUN_JS } from '../run-js.ts';
import { ffmpegTool } from './definitions.ts';
import { canRead, type SourceFile, sourceFile, storeFile } from './files.ts';
import { attach, err, ok, told } from './helpers.ts';
import { imageOf, pagePicture } from './ingest-view.ts';
import { findIngest } from './ingests.ts';
import { type AddTool, CallOrigin, type ToolContext } from './types.ts';

/**
 * The steps of a turn that may look closer at one picture: a model unsure of a mark looks again without end. A video,
 * whose frames differ, takes twice as many.
 */
const LOOKS = 3;
/** The frames `read_file` shows of a video, and the length in seconds past which it takes them from keyframes alone. */
const FRAMES = 12;
const LONG = 120;

type Transforms = NonNullable<Convert['Service']['transform']>;

/** `<file id>`, `<file id>#page=2` or `<file id>#image=1`, as a file for the converter. */
const inputOf = Effect.fn('AgentTool.mediaInput')(function* (x: ToolContext, named: string) {
	const [, id = named, part, n] = /^(.*)#(page|image)=(\d+)$/.exec(named) ?? [];
	const { source, found } = yield* findIngest(x, id, undefined),
		file = yield* sourceFile(x, source);
	if (file === undefined || !(yield* canRead(x, source)))
		return yield* FacilityFailure.invalid(`-i ${named}: no file you can read has this id.`);
	const given = (picture: { readonly mime: string; readonly bytes: Uint8Array }): IngestFile => ({
		name: named,
		mime: picture.mime,
		sha256: sha256_hex(picture.bytes),
		bytes: picture.bytes
	});
	if (part === 'page') return given(yield* pagePicture(x, source, Number(n)));
	if (part === 'image') {
		if (found === undefined)
			return yield* FacilityFailure.invalid(
				`-i ${named}: read_file { id } first, to list its images.`
			);
		const { file: image } = yield* imageOf(x, found, Number(n)),
			files = x.engine.files;
		if (files === undefined) return yield* FacilityFailure.invalid('This host stores no files.');
		return given({ mime: image.mime, bytes: yield* files.get(image.key, image.size) });
	}
	if (route(file.mime, file.name) === 'convert')
		return yield* FacilityFailure.invalid(
			`${file.name} is a document: name a page of a PDF (-i ${id}#page=1) or an image in it (-i ${id}#image=1).`
		);
	return { name: named, mime: file.mime, sha256: file.sha256, key: file.key };
});

/** A video as `read_file` shows it: frames spread over its length on one sheet, each stamped with its time. */
export const showVideo = Effect.fn('AgentTool.showVideo')(function* (
	x: ToolContext,
	transform: Transforms,
	{ id, name, mime, sha256, key }: SourceFile
) {
	const run = (args: readonly string[]) =>
		transform([{ name: id, mime, sha256, key }], { ffmpeg: args }).pipe(
			Port.call('convert.transform', RUN_JS.wallMs)
		);
	const { log } = yield* run(['-i', id]),
		lines = log
			.split('\n')
			.flatMap((line) => (/Duration:|Stream #/.test(line) ? [line.trim()] : [])),
		[, h, m, s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(log) ?? [],
		seconds = Number(h) * 3600 + Number(m) * 60 + Number(s);
	if (!(seconds > 0) || !log.includes('Video:'))
		return ok({ lines, note: 'It has no frames to show.' });
	const args = [
		...(seconds > LONG ? ['-skip_frame', 'nokey'] : []),
		...['-i', id, '-vf'],
		`fps=${FRAMES}/${seconds}:round=up,scale=400:400:force_original_aspect_ratio=decrease,drawtext=text='%{pts\\:hms}':fontsize=24:box=1,tile=4x3`,
		...['-frames:v', '1', 'frames.jpg']
	];
	const [sheet] = (yield* run(args)).files;
	if (sheet === undefined) return ok({ lines, note: 'It has no frames to show.' });
	const seen = attach(x.files, {
		mime: 'image/jpeg',
		bytes: sheet.bytes,
		name: `${name}, ${FRAMES} frames`,
		id: `${id}#frames`
	});
	return ok({
		attached: `${told(sheet.bytes, seen)}: ${FRAMES} frames in reading order, one every ${(seconds / FRAMES).toFixed(1)} s, each stamped with its time`,
		lines,
		note: `Made with tools.ffmpeg({ args: ${JSON.stringify(args)} }); -ss and -t before -i look closer at a part. Its sound as text: ['-i', id, '-vn', 'sound.mp3'], then read_file.`
	});
});

export function bindMedia(x: ToolContext, add: AddTool): void {
	const { convert, files } = x.engine,
		transform = convert?.transform;
	if (transform === undefined || files === undefined) return;
	add(ffmpegTool, function* ({ args, save = false }) {
		const named = [...new Set(args.filter((_, at) => args[at - 1] === '-i'))],
			[first] = named;
		if (first === undefined)
			return err("Name a file by its id after an -i: args: ['-i', id, …, 'out.jpg'].");
		const inputs = yield* Effect.forEach(named, (one) => inputOf(x, one), { concurrency: 4 }),
			{ files: written, log } = yield* transform(inputs, { ffmpeg: args }).pipe(
				Port.call('convert.transform', RUN_JS.wallMs)
			);
		if (written.length === 0) return ok({ files: [], log });
		const step = (yield* CallOrigin)?.message ?? x.turn,
			looks = x.looks.get(first) ?? new Set(),
			most = inputs.some(({ mime }) => mime.startsWith('video/')) ? LOOKS * 2 : LOOKS;
		const saved: { id: string; name: string; mime: string; size: number }[] = [],
			views: string[] = [];
		for (const { name, bytes } of written) {
			const type = output_type(bytes, name);
			if ('refused' in type) return err(`${name} is ${type.refused}: it is not kept.`);
			const { mime } = type,
				picture = mime.startsWith('image/');
			if (save || !picture) saved.push(yield* storeFile(x, files, { name, mime, bytes }));
			if (!picture) continue;
			if (!save && looks.size >= most && !looks.has(step))
				return err(
					`You looked closer at ${first} in ${most} steps: no further look shows more of it. Go on with the likeliest reading of what is still unclear, and say in the answer that it is uncertain. A picture the person asked for takes save: true.`
				);
			if (!save) x.looks.set(first, looks.add(step));
			const seen = attach(x.files, {
				mime,
				bytes,
				name: `${name}, made from ${named.join(', ')}`,
				id: `${sha256_hex(bytes)}#look`
			});
			views.push(`${name}: ${told(bytes, seen)}${save ? '' : ', not saved'}`);
		}
		return ok({ files: saved, ...(views.length === 0 ? {} : { shown: views.join('\n') }) });
	});
}
