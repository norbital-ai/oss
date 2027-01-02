// Files in, files out: ffmpeg over pictures, video and sound with the caller's own arguments, or an Office file printed to
// PDF by LibreOffice. What a run leaves in its directory is its answer, so nothing here reads the arguments for outputs.
import { io } from './process.ts';
import { lstat, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { JOB_BYTES, PICTURE_PIXELS } from './budget.kernel.ts';
import { assertRegularFile, confined, OUT_BYTES, readRegularFile } from './confined.ts';
import type { ProcessFailed } from './process.ts';
import { converted } from './readers/office.ts';
import { scratch } from './readers/tools.ts';
import { route } from './route.ts';
import type { StoredTransform } from './schemas.ts';
import { opens, SEEN } from './opens.ts';

export type Transformed = {
	readonly files: readonly { readonly name: string; readonly bytes: string }[];
	/** What ffmpeg said, where it wrote nothing: `-i <file>` alone describes it, and `-f null -` answers what a filter measured. */
	readonly log: string;
};
export type Transformer = (asked: typeof StoredTransform.Type) => Effect.Effect<Transformed, Error>;

class TransformFailed extends Schema.TaggedError<TransformFailed>()('TransformFailed', {
	message: Schema.String
}) {}
const invalid = (message: string) => Effect.fail(new TransformFailed({ message }));

const NO_OUTPUT = 'At least one output file must be specified';
const TOO_MUCH = `That wrote over ${OUT_BYTES / 1024 / 1024} MiB: make it smaller or shorter.`;
const FILES = 100;
const FORBIDDEN_FLAGS =
	/^-(?:\/.*|(?:report|max_alloc|max_pixels|progress|attach|dump_attachment|vstats|vstats_file|print_graphs_file|sdp_file|passlogfile|headers|method|filter(?:_complex)?_script|protocol_whitelist|format_whitelist|codec_whitelist|pre|vpre|apre|spre|fpre)(?::.*)?)$/i;
const FORMAT_FLAG = /^-f(?::.*)?$/i;
const INPUT_FLAG = /^-i(?::.*)?$/i;
const FILTER_FLAGS = /^-(?:vf|af|lavfi|filter(?:_complex)?)(?::.*)?$/i;
const FORBIDDEN_FORMATS = new Set(['lavfi', 'tee']);
const FORBIDDEN_FILTERS =
	/(?:^|[,;\]])\s*(a?movie|subtitles|ass|lavfi|a?sendcmd|removelogo|lut3d|haldclut|a?metadata|psnr|ssim|libvmaf)(?=$|[\s@=:;,\[])/i;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const normalizeFilterGraph = (graph: string) => graph.replace(/\\(.)/gs, '$1').replaceAll("'", '');

/** Validates caller ffmpeg args, resolves `-i` names, and returns the exact confined argv and Landlock read paths. */
export const ffmpegPlan = (
	asked: Extract<typeof StoredTransform.Type, { ffmpeg: unknown }>
):
	| { readonly ok: true; readonly argv: readonly string[]; readonly reads: readonly string[] }
	| { readonly ok: false; readonly message: string } => {
	const inputs = new Map(asked.files.map((file) => [file.name, file.path]));
	const args = asked.ffmpeg[0] === 'ffmpeg' ? asked.ffmpeg.slice(1) : asked.ffmpeg;
	for (const arg of args) {
		if (FORBIDDEN_FLAGS.test(arg) || (INPUT_FLAG.test(arg) && arg !== '-i'))
			return { ok: false, message: `ffmpeg flag ${arg} is not permitted.` };
	}
	const reads = new Set<string>();
	// the largest single block: JPEG's encoder asks for 12 bytes a pixel at once, so a picture of `PICTURE_PIXELS` still fits
	const resolved = ['-hide_banner', '-nostdin', '-nostats', '-y', '-max_alloc', String(JOB_BYTES)];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? '';
		if (arg === '-i') {
			const name = args[++i];
			const path = name === undefined ? undefined : inputs.get(name);
			if (path === undefined)
				return {
					ok: false,
					message: `-i ${name ?? ''}: name one of the files given (${[...inputs.keys()].join(', ')}).`
				};
			reads.add(path);
			resolved.push(...opens(SEEN), '-max_pixels', String(PICTURE_PIXELS), '-i', path);
			continue;
		}
		if (FORMAT_FLAG.test(arg)) {
			const format = args[++i];
			if (format === undefined || format.startsWith('-') || !/^[a-z0-9_+-]+$/i.test(format))
				return { ok: false, message: `ffmpeg flag ${arg} requires a valid format name.` };
			if (FORBIDDEN_FORMATS.has(format.toLowerCase()))
				return { ok: false, message: `ffmpeg format ${format} is not permitted.` };
			resolved.push(arg, format);
			continue;
		}
		if (FILTER_FLAGS.test(arg)) {
			const graph = args[++i];
			if (graph === undefined || graph.startsWith('-'))
				return { ok: false, message: `ffmpeg flag ${arg} requires a value.` };
			const forbidden = FORBIDDEN_FILTERS.exec(normalizeFilterGraph(graph));
			if (forbidden !== null)
				return { ok: false, message: `ffmpeg filter ${forbidden[1]} is not permitted.` };
			resolved.push(arg, graph);
			continue;
		}
		if (arg !== '-' && !arg.startsWith('-') && URL_SCHEME.test(arg))
			return { ok: false, message: `ffmpeg output target ${arg} is not permitted.` };
		resolved.push(arg);
	}
	return { ok: true, argv: resolved, reads: [...reads] };
};
/** ffmpeg's own words, the scratch paths it was given read as the names the caller knows. */
const named = (text: string, inputs: ReadonlyMap<string, string>) =>
	[...inputs].reduce((said, [name, path]) => said.replaceAll(path, name), text.trim());
const said = (failure: ProcessFailed, inputs: ReadonlyMap<string, string>, timeoutMs: number) => {
	if (failure.kind === 'timeout')
		return `ffmpeg took longer than ${timeoutMs / 1000} s: take less of it (-ss, -t), or a smaller scale.`;
	if (failure.signal === 'SIGKILL')
		return 'ffmpeg ran out of memory: take less of it (-ss, -t), or a smaller scale.';
	if (failure.stderr.includes('File too large')) return TOO_MUCH;
	// it says so once, and what fails for it after that fills the rest of its words; a file only described is not refused
	const large = /Picture size (\d+x\d+) /.exec(failure.stderr)?.[1];
	return large === undefined || failure.stderr.includes(NO_OUTPUT)
		? named(failure.stderr, inputs)
		: `A picture has ${large} pixels, over the ${PICTURE_PIXELS.toLocaleString('en-US')} one may have.`;
};

const media = (
	asked: Extract<typeof StoredTransform.Type, { ffmpeg: unknown }>,
	work: string,
	timeoutMs: number
) =>
	Effect.gen(function* () {
		const inputs = new Map(asked.files.map((file) => [file.name, file.path]));
		const plan = ffmpegPlan(asked);
		if (!plan.ok) return yield* invalid(plan.message);
		return yield* confined('ffmpeg', plan.argv, {
			reads: plan.reads,
			work,
			timeoutMs
		}).pipe(
			Effect.map((stderr) => named(stderr.toString('utf8'), inputs)),
			Effect.catchTag('ProcessFailed', (failure) => {
				const text = said(failure, inputs, timeoutMs);
				return text.includes(NO_OUTPUT)
					? Effect.succeed(text.replace(NO_OUTPUT, '').trim())
					: invalid(text.split('\n').slice(-12).join('\n') || failure.message);
			})
		);
	});

const printed = (
	asked: Extract<typeof StoredTransform.Type, { to: unknown }>,
	work: string,
	timeoutMs: number
) =>
	Effect.gen(function* () {
		const [file] = asked.files,
			where = route(file.name, file.mime);
		if (
			!where.ok ||
			!['document', 'slides', 'sheets'].includes(where.kind) ||
			where.reader === 'json' ||
			where.reader === 'html'
		)
			return yield* invalid(
				`${file.name} is no document, slides or spreadsheet: only those convert to PDF.`
			);
		const link = join(work, `out.${where.ext}`);
		yield* Effect.try({
			try: () => assertRegularFile(file.path),
			catch: (cause) =>
				new TransformFailed({ message: cause instanceof Error ? cause.message : String(cause) })
		});
		const pdf = yield* Effect.andThen(
			io(() => symlink(file.path, link)),
			converted(link, 'pdf', file.path, timeoutMs)
		);
		return [{ name: file.name.replace(/\.[^.]*$/, '') + '.pdf', path: pdf }];
	});

/** What a run left in its directory, whole. */
const left = (work: string) =>
	Effect.gen(function* () {
		const entries = yield* io(() => readdir(work, { withFileTypes: true }));
		return entries
			.filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
			.map(({ name }) => ({ name, path: join(work, name) }))
			.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
	});

export const transformer =
	(timeoutMs: number): Transformer =>
	(asked) =>
		Effect.scoped(
			Effect.gen(function* () {
				const work = yield* scratch,
					log = 'ffmpeg' in asked ? yield* media(asked, work, timeoutMs) : '',
					out = 'ffmpeg' in asked ? yield* left(work) : yield* printed(asked, work, timeoutMs);
				if (out.length > FILES)
					return yield* invalid(
						`That wrote ${out.length} files, over ${FILES}: take fewer frames.`
					);
				const sizes = yield* io(() =>
					Promise.all(
						out.map(async ({ path }) => {
							const info = await lstat(path);
							if (info.isSymbolicLink() || !info.isFile())
								throw new Error(`Refusing non-regular output file: ${path}`);
							return info;
						})
					)
				);
				if (sizes.reduce((sum, { size }) => sum + size, 0) > OUT_BYTES)
					return yield* invalid(TOO_MUCH);
				const files = yield* io(() =>
					Promise.all(
						out.map(async ({ name, path }) => ({
							name,
							bytes: (await readRegularFile(path, { maxBytes: OUT_BYTES })).toString('base64')
						}))
					)
				);
				return { files, log: files.length === 0 ? log : '' };
			})
		);
