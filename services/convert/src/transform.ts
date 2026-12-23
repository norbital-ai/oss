// Files in, files out: ffmpeg over pictures, video and sound with the caller's own arguments, or an Office file printed to
// PDF by LibreOffice. What a run leaves in its directory is its answer, so nothing here reads the arguments for outputs.
import { readdir, readFile, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { confined, OUT_BYTES } from './confined.ts';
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
const io = <A>(work: () => Promise<A>) =>
	Effect.tryPromise({
		try: work,
		catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
	});

const NO_OUTPUT = 'At least one output file must be specified';
const FILES = 100;
/** ffmpeg's own words, the scratch paths it was given read as the names the caller knows. */
const named = (text: string, inputs: ReadonlyMap<string, string>) =>
	[...inputs].reduce((said, [name, path]) => said.replaceAll(path, name), text.trim());
const said = (failure: ProcessFailed, inputs: ReadonlyMap<string, string>, timeoutMs: number) =>
	failure.kind === 'timeout'
		? `ffmpeg took longer than ${timeoutMs / 1000} s: take less of it (-ss, -t), or a smaller scale.`
		: named(failure.stderr, inputs);

const media = (
	asked: Extract<typeof StoredTransform.Type, { ffmpeg: unknown }>,
	work: string,
	timeoutMs: number
) =>
	Effect.gen(function* () {
		const inputs = new Map(asked.files.map((file) => [file.name, file.path])),
			args = asked.ffmpeg[0] === 'ffmpeg' ? asked.ffmpeg.slice(1) : asked.ffmpeg;
		const unknown = args.find((arg, at) => args[at - 1] === '-i' && !inputs.has(arg));
		if (unknown !== undefined)
			return yield* invalid(
				`-i ${unknown}: name one of the files given (${[...inputs.keys()].join(', ')}).`
			);
		return yield* confined(
			'ffmpeg',
			[
				...['-hide_banner', '-nostdin', '-nostats', '-y'],
				...args.flatMap((arg, at) =>
					arg === '-i'
						? [...opens(SEEN), arg]
						: [args[at - 1] === '-i' ? (inputs.get(arg) ?? arg) : arg]
				)
			],
			{ reads: [...inputs.values()], work, timeoutMs }
		).pipe(
			Effect.map((stderr) => named(stderr.toString('utf8'), inputs)),
			Effect.catchTag('ProcessFailed', (failure) => {
				const text = said(failure, inputs, timeoutMs);
				return text.includes(NO_OUTPUT)
					? Effect.succeed(text.replace(NO_OUTPUT, '').trim())
					: invalid(text.split('\n').slice(-12).join('\n') || failure.message);
			})
		);
	});

const printed = (asked: Extract<typeof StoredTransform.Type, { to: unknown }>, work: string) =>
	Effect.gen(function* () {
		const [file] = asked.files,
			where = route(file.name, file.mime);
		if (
			!where.ok ||
			!['document', 'slides', 'sheets'].includes(where.kind) ||
			where.reader === 'json'
		)
			return yield* invalid(
				`${file.name} is no document, slides or spreadsheet: only those convert to PDF.`
			);
		const link = join(work, `out.${where.ext}`),
			pdf = yield* Effect.andThen(
				io(() => symlink(file.path, link)),
				converted(link, 'pdf')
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
					out = 'ffmpeg' in asked ? yield* left(work) : yield* printed(asked, work);
				if (out.length > FILES)
					return yield* invalid(
						`That wrote ${out.length} files, over ${FILES}: take fewer frames.`
					);
				const sizes = yield* io(() => Promise.all(out.map(({ path }) => stat(path))));
				if (sizes.reduce((sum, { size }) => sum + size, 0) > OUT_BYTES)
					return yield* invalid(
						`That wrote over ${OUT_BYTES / 1024 / 1024} MiB: make it smaller or shorter.`
					);
				const files = yield* io(() =>
					Promise.all(
						out.map(async ({ name, path }) => ({ name, bytes: await readFile(path, 'base64') }))
					)
				);
				return { files, log: files.length === 0 ? log : '' };
			})
		);
