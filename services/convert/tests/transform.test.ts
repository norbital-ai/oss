import { parser } from './parsers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, test } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { service } from '../src/server.ts';
import { transformer, type Transformer } from '../src/transform.ts';

const dir = mkdtempSync(join(tmpdir(), 'convert-transform-'));
const run = (ffmpeg: readonly string[], ...files: { name: string; path: string }[]) =>
	Effect.runPromise(
		transformer(20_000)({ files: files.map((file) => ({ mime: '', ...file })), ffmpeg })
	);
/** A file as it is kept: by no name of its own, so nothing goes by its extension. */
const made = (name: string, ...args: string[]) => {
	const path = join(dir, name),
		kept = path.replace('.', '-');
	execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, path]);
	renameSync(path, kept);
	return kept;
};
const PATTERN = ['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x200:rate=5'];
const SOUND = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2'];
/** Width and height as a PNG's header states them. */
const sizeOf = (png: string | undefined) => {
	const head = Buffer.from(png ?? '', 'base64');
	return [head.readUInt32BE(16), head.readUInt32BE(20)];
};

parser(
	'a picture is cropped, turned and written on, and a video becomes a sheet of its frames',
	async () => {
		const photo = { name: 'photo', path: made('photo.jpg', ...PATTERN, '-frames:v', '1') },
			video = {
				name: 'video',
				path: made(
					'video.mp4',
					...PATTERN,
					...SOUND,
					'-c:v',
					'libx264',
					'-pix_fmt',
					'yuv420p',
					'-c:a',
					'aac'
				)
			};
		const { files, log } = await run(
			['-i', 'photo', '-vf', 'crop=iw/2:ih:0:0,transpose=1,scale=400:-1', 'turned.png'],
			photo
		);
		assert.deepEqual(
			[files.map(({ name }) => name), sizeOf(files[0]?.bytes), log],
			[['turned.png'], [400, 320], '']
		);
		assert.equal(
			(await run(['-i', 'photo', '-vf', "drawtext=text='Checked':fontsize=30", 'noted.png'], photo))
				.files.length,
			1
		);
		const sheet = await run(
			[
				'ffmpeg',
				'-i',
				'video',
				'-vf',
				'fps=2,scale=160:-1,tile=2x2',
				'-frames:v',
				'1',
				'sheet.png'
			],
			video
		);
		assert.deepEqual(sizeOf(sheet.files[0]?.bytes), [320, 200]);
		const beside = await run(
			[
				'-i',
				'photo',
				'-i',
				'video',
				'-filter_complex',
				'[0:v][1:v]hstack',
				'-frames:v',
				'1',
				'both.png'
			],
			photo,
			video
		);
		assert.deepEqual(sizeOf(beside.files[0]?.bytes), [640, 200]);
		assert.deepEqual(
			(await run(['-i', 'video', '-frames:v', '2', 'f%d.png'], video)).files.map(
				({ name }) => name
			),
			['f1.png', 'f2.png']
		);
	}
);
parser('asked to write nothing, it says what a file is', async () => {
	const clip = {
		name: 'clip',
		path: made('clip.mp4', ...PATTERN, ...SOUND, '-pix_fmt', 'yuv420p')
	};
	const { files, log } = await run(['-i', 'clip'], clip);
	assert.equal(files.length, 0);
	const { log: loud } = await run(['-i', 'clip', '-af', 'volumedetect', '-f', 'null', '-'], clip);
	assert.match(loud, /mean_volume: -\d/);
	assert.match(log, /from 'clip'[\s\S]*Duration: 00:00:02[\s\S]*320x200/);
});
parser(
	'its arguments reach neither another file, the network nor a place outside its own',
	async () => {
		const other = join(dir, 'another-tenant');
		writeFileSync(other, 'private');
		const photo = { name: 'photo', path: made('own.jpg', ...PATTERN, '-frames:v', '1') };
		for (const [ffmpeg, refusal] of [
			[['-i', 'photo', '-vf', `drawtext=textfile=${other}`, 'a.png'], /Permission denied/],
			[['-i', 'photo', '-vf', `movie=${other}[b];[in][b]overlay`, 'a.png'], /Permission denied/],
			[
				['-i', 'photo', '-vf', 'movie=/proc/1/environ[b];[in][b]overlay', 'a.png'],
				/Permission denied/
			],
			[['-i', 'photo', '-f', 'mpegts', 'tcp://1.1.1.1:80'], /Network is unreachable/],
			[['-i', 'photo', join(dir, 'escaped.png')], /Permission denied|Could not open file/],
			[['-i', other, 'a.png'], /name one of the files given \(photo\)/]
		] as const)
			await assert.rejects(run(ffmpeg, photo), refusal, ffmpeg.join(' '));
		assert.throws(() => readFileSync(join(dir, 'escaped.png')));
		// the converter's own keys are in its environment, never in the program's
		assert.equal(
			(await run(['-i', 'photo', '-metadata', 'comment=${CONVERT_AI_API_KEY}', 'a.png'], photo))
				.files.length,
			1
		);
	}
);
parser('a decoder nothing here needs is never opened', async () => {
	const film = { name: 'film', path: made('film.mkv', ...PATTERN, '-c:v', 'magicyuv') };
	await assert.rejects(
		run(['-i', 'film', '-frames:v', '1', 'a.png'], film),
		/not on whitelist|Decoder not found|Invalid data/i
	);
});
parser('an Office file prints to PDF, and a file that is none is refused', async () => {
	const path = join(dir, 'quote.docx');
	execFileSync('pandoc', ['-f', 'markdown', '-o', path], { input: '# Quote\n\nTotal 报价 120' });
	const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
	const { files } = await Effect.runPromise(
		transformer(20_000)({ files: [{ name: 'Quote v2.docx', mime, path }], to: 'pdf' })
	);
	const [pdf] = files;
	assert.equal(pdf?.name, 'Quote v2.pdf');
	const text = execFileSync('pdftotext', ['-', '-'], {
		input: Buffer.from(pdf?.bytes ?? '', 'base64')
	}).toString();
	assert.match(text, /Total 报价 120/);
	await assert.rejects(
		Effect.runPromise(
			transformer(20_000)({ files: [{ name: 'a.jpg', mime: 'image/jpeg', path }], to: 'pdf' })
		),
		/a\.jpg is no document/
	);
});

test('a file is sent once, by its digest, and any job of the same caller names it', async () => {
	const seen: string[] = [];
	const transform: Transformer = (asked) =>
		Effect.sync(() => {
			seen.push(readFileSync(asked.files[0]?.path ?? '', 'utf8'));
			return { files: [{ name: 'out.png', bytes: 'AAAA' }], log: '' };
		});
	const svc = service({
		keys: ['k1', 'k2'],
		database: join(dir, 'jobs.db'),
		pollMs: 20,
		convert: () => Effect.succeed(new Uint8Array()),
		transform
	});
	afterAll(() => svc.stop());
	await new Promise<void>((done) => svc.server.listen(0, done));
	const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Number }))(
		svc.server.address()
	);
	const call = (path: string, method: string, body?: string, key = 'k1') =>
		fetch(`http://localhost:${port}${path}`, {
			method,
			headers: { authorization: `Bearer ${key}` },
			...(body === undefined ? {} : { body })
		});
	const sha256 = createHash('sha256').update('photo').digest('hex'),
		job = JSON.stringify({
			files: [{ name: 'p', mime: 'image/jpeg', sha256 }],
			ffmpeg: ['-i', 'p', 'out.png']
		});

	assert.equal((await call('/v1/transform', 'POST', job)).status, 404);
	assert.equal((await call(`/v1/kept/${sha256}`, 'PUT', 'another')).status, 400);
	assert.equal((await call(`/v1/kept/${sha256}`, 'PUT', 'photo')).status, 201);
	for (const _ of [1, 2])
		assert.match(
			await (await call('/v1/transform?lane=acme', 'POST', job)).text(),
			/event: result\ndata: \{"files":\[\{"name":"out\.png","bytes":"AAAA"\}\],"log":""\}/
		);
	assert.deepEqual(seen, ['photo', 'photo']);
	assert.equal((await call('/v1/transform', 'POST', job, 'k2')).status, 404);
	assert.equal((await call('/v1/transform', 'POST', '{"files":[]}')).status, 400);
});
