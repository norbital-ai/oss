import { parser } from './parsers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, test } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { assertRegularFile, confined, confinedCommand, readRegularFile } from '../src/confined.ts';
import { service } from '../src/server.ts';
import { ffmpegPlan, transformer, type Transformer } from '../src/transform.ts';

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
			[['-i', 'photo', '-vf', 'drawtext=textfile=/proc/1/environ', 'a.png'], /Permission denied/],
			[
				['-i', 'photo', '-vf', `movie=${other}[b];[in][b]overlay`, 'a.png'],
				/filter movie is not permitted/
			],
			[
				['-i', 'photo', '-vf', 'movie=/proc/1/environ[b];[in][b]overlay', 'a.png'],
				/filter movie is not permitted/
			],
			[['-i', 'photo', '-report', 'a.png'], /flag -report is not permitted/],
			[['-i', 'photo', '-f', 'mpegts', 'tcp://1.1.1.1:80'], /Network is unreachable|not permitted/],
			[['-i', 'photo', join(dir, 'escaped.png')], /Permission denied|Could not open file/],
			[['-i', other, 'a.png'], /name one of the files given \(photo\)/]
		] as const)
			await assert.rejects(run(ffmpeg, photo), refusal, ffmpeg.join(' '));
		// Even a file listed in `files` is unreadable by Landlock unless referenced by `-i`
		await assert.rejects(
			run(['-i', 'photo', '-vf', `drawtext=textfile=${other}`, 'a.png'], photo, {
				name: 'unused',
				path: other
			}),
			/Permission denied/
		);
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

test('ffmpegPlan bounds memory and the pixels of every input, confines reads to -i inputs, and rejects dangerous flags and filters', async () => {
	const used = { name: 'photo', mime: 'image/jpeg', path: '/spool/photo' };
	const unused = { name: 'other', mime: 'image/jpeg', path: '/spool/other' };
	const ok = ffmpegPlan({
		files: [used, unused],
		ffmpeg: ['-i', 'photo', '-vf', 'scale=320:-1', 'out.png']
	});
	assert.equal(ok.ok, true);
	if (ok.ok) {
		assert.deepEqual(ok.reads, ['/spool/photo']);
		const allocAt = ok.argv.indexOf('-max_alloc');
		assert.ok(allocAt >= 0 && allocAt < ok.argv.indexOf('-i'));
		assert.equal(ok.argv[allocAt + 1], String(896 * 1024 * 1024));
		const inputAt = ok.argv.indexOf('-i');
		assert.deepEqual(ok.argv.slice(inputAt - 2, inputAt), ['-max_pixels', '67108864']);
	}
	for (const [args, pattern] of [
		[['-i', 'photo', '-report', 'a.png'], /flag -report is not permitted/],
		[['-i', 'photo', '-max_alloc', '999999999', 'a.png'], /flag -max_alloc is not permitted/],
		[['-max_pixels:v', '999999999', '-i', 'photo', 'a.png'], /flag -max_pixels:v is not permitted/],
		[['-i', 'photo', '-filter_script', 'f.txt', 'a.png'], /flag -filter_script is not permitted/],
		[
			['-i', 'photo', '-filter_script:v', 'f.txt', 'a.png'],
			/flag -filter_script:v is not permitted/
		],
		[
			['-i', 'photo', '-filter_complex_script', 'f.txt', 'a.png'],
			/flag -filter_complex_script is not permitted/
		],
		[['-i', 'photo', '-/vf', 'f.txt', 'a.png'], /flag -\/vf is not permitted/],
		[['-f', 'lavfi', '-i', 'photo', 'a.png'], /format lavfi is not permitted/],
		[['-i', 'photo', '-vf', 'movie=/etc/passwd', 'a.png'], /filter movie is not permitted/],
		[
			['-i', 'photo', '-vf', 'm\\ovie=/etc/passwd[b];[in][b]overlay', 'a.png'],
			/filter movie is not permitted/
		],
		[['-i', 'photo', '-af', 'amovie=/etc/passwd', 'a.wav'], /filter amovie is not permitted/],
		[['-i', 'photo', '-filter:v', 'subtitles=a.srt', 'a.png'], /filter subtitles is not permitted/],
		[['-i', 'photo', '-vf', 'scale=10:10,ass=a.ass', 'a.png'], /filter ass is not permitted/],
		[
			['-i', 'photo', '-filter_complex', 'lavfi=color=red', 'a.png'],
			/filter lavfi is not permitted/
		],
		[['-i', 'photo', '-lavfi', '[0:v]movie=a.png', 'a.png'], /filter movie is not permitted/],
		[['-i', 'photo', '-max_alloc:0', '999999999', 'a.png'], /flag -max_alloc:0 is not permitted/],
		[['-f:0', 'lavfi', '-i', 'photo', 'a.png'], /format lavfi is not permitted/],
		[['-i', 'photo', '-lavfi:0', '[0:v]movie=a.png', 'a.png'], /filter movie is not permitted/],
		[['-i', 'photo', '-lavfi:0', '-vf', 'a.png'], /flag -lavfi:0 requires a value/],
		[['-hwaccel_device', '-f', '-max_alloc', '2147483647'], /flag -max_alloc is not permitted/],
		[['-i', 'photo', '-f', '-i', 'a.png'], /flag -f requires a valid format name/],
		[['-i:0', 'photo', 'a.png'], /flag -i:0 is not permitted/],
		[
			['-i', 'photo', '-protocol_whitelist', 'file,http', 'a.png'],
			/flag -protocol_whitelist is not permitted/
		],
		[['-i', 'photo', '-vf', 'movie@a+b=/etc/passwd', 'a.png'], /filter movie is not permitted/],
		[['-i', 'photo', '-vf', 'movie\\\n=/etc/passwd', 'a.png'], /filter movie is not permitted/]
	] as const) {
		const res = ffmpegPlan({ files: [used], ffmpeg: args });
		assert.equal(res.ok, false, args.join(' '));
		if (!res.ok) assert.match(res.message, pattern);
		await assert.rejects(
			Effect.runPromise(transformer(5_000)({ files: [used], ffmpeg: args })),
			pattern
		);
	}
});

test('HTML files are refused on /v1/transform to PDF', async () => {
	const page = join(dir, 'page.html');
	writeFileSync(page, '<h1>Hello</h1>');
	for (const [name, mime] of [
		['page.html', 'text/html'],
		['page.htm', 'text/html; charset=utf-8'],
		['doc.xhtml', 'application/xhtml+xml'],
		['page.html', 'application/octet-stream']
	] as const) {
		await assert.rejects(
			Effect.runPromise(transformer(20_000)({ files: [{ name, mime, path: page }], to: 'pdf' })),
			new RegExp(`${name.replace('.', '\\.')} is no document`)
		);
	}
});

test('confinedCommand sets PATH with /usr/local/bin, enables PID/IPC unshare, rejects symlink reads, and never exposes whole /proc', () => {
	const target = join(dir, 'real-input.txt');
	const link = join(dir, 'link-input.txt');
	const work = mkdtempSync(join(dir, 'work-'));
	const workLink = join(dir, 'work-link');
	writeFileSync(target, 'ok');
	symlinkSync(target, link);
	symlinkSync(work, workLink);
	assert.throws(
		() =>
			confinedCommand('pandoc', ['--version'], {
				reads: [link],
				work
			}),
		/Refusing non-regular file/
	);
	assert.throws(
		() =>
			confinedCommand('pandoc', ['--version'], {
				reads: [target],
				work: workLink
			}),
		/Refusing non-directory work path/
	);
	const { file, argv } = confinedCommand('pandoc', ['--version'], {
		reads: [target],
		work,
		extraReads: ['read-file:/proc/cpuinfo'],
		extraWorkRights: ['remove-dir', 'refer']
	});
	assert.equal(file, '/usr/bin/env');
	assert.ok(argv.includes('PATH=/usr/local/bin:/usr/bin:/bin'));
	assert.ok(argv.includes('LANG=C.UTF-8'));
	assert.ok(argv.includes('--pid'));
	assert.ok(argv.includes('--fork'));
	assert.ok(argv.includes('--ipc'));
	assert.ok(argv.includes('--kill-child'));
	assert.ok(argv.includes(`path-beneath:read-file:${target}`));
	assert.ok(
		argv.some(
			(arg) =>
				arg.startsWith('path-beneath:') &&
				arg.includes('remove-dir,refer:') &&
				arg.endsWith(`:${work}`)
		)
	);
	assert.equal(
		argv.some((arg) => /path-beneath:[^:]+:\/proc$/.test(arg)),
		false
	);
});

test('assertRegularFile and readRegularFile reject symlinks and directories', async () => {
	const target = join(dir, 'regular-output.bin');
	const link = join(dir, 'symlink-output.bin');
	const sub = mkdtempSync(join(dir, 'subdir-'));
	writeFileSync(target, 'safe-bytes');
	symlinkSync(target, link);
	assertRegularFile(target);
	assert.equal((await readRegularFile(target)).toString('utf8'), 'safe-bytes');
	assert.throws(() => assertRegularFile(link), /Refusing non-regular file/);
	assert.throws(() => assertRegularFile(sub), /Refusing non-regular file/);
	await assert.rejects(readRegularFile(link));
	await assert.rejects(readRegularFile(sub));
});

parser(
	'confined subprocesses run in an isolated PID/IPC namespace and cannot signal outer processes',
	async () => {
		const work = mkdtempSync(join(dir, 'pidns-'));
		const stdout = await Effect.runPromise(
			confined(
				process.execPath,
				[
					'-e',
					`const out = { pid: process.pid, outer: '', all: '' };
try { process.kill(${process.pid}, 0); out.outer = 'ok'; } catch (e) { out.outer = e.code; }
try { process.kill(-1, 'SIGTERM'); out.all = 'ok'; } catch (e) { out.all = e.code; }
console.log(JSON.stringify(out));`
				],
				{ reads: [], work, timeoutMs: 10_000, captureStdout: true }
			)
		);
		const parsed = Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Struct({ pid: Schema.Number, outer: Schema.String, all: Schema.String })
			)
		)(stdout.toString('utf8').trim());
		assert.deepEqual(parsed, { pid: 1, outer: 'ESRCH', all: 'ESRCH' });
	}
);

test('ffmpegPlan rejects output URLs, side-channel flags, tee format, and file-reading filters', () => {
	const files = [{ name: 'a.png', mime: 'image/png', path: '/tmp/a.png' }];
	for (const ffmpeg of [
		['-i', 'a.png', '-f', 'rawvideo', 'http://127.0.0.1:8080/post'],
		['-i', 'a.png', '-f', 'rawvideo', 'udp://127.0.0.1:9999'],
		['-i', 'a.png', '-progress', 'http://127.0.0.1:8080/prog', 'out.png'],
		['-i', 'a.png', '-attach', '/etc/hosts', 'out.mkv'],
		['-i', 'a.png', '-headers', 'X-Test: 1', 'out.png'],
		['-i', 'a.png', '-method', 'POST', 'out.png'],
		['-i', 'a.png', '-f', 'tee', 'out.png'],
		['-i', 'a.png', '-vf', 'sendcmd=f=/etc/hosts', 'out.png'],
		['-i', 'a.png', '-vf', 'removelogo=/etc/hosts', 'out.png'],
		['-i', 'a.png', '-vf', 'lut3d=/etc/hosts', 'out.png']
	]) {
		const planned = ffmpegPlan({ files, ffmpeg });
		assert.equal(planned.ok, false, `expected refusal for ${ffmpeg.join(' ')}`);
	}
	const validTime = ffmpegPlan({
		files,
		ffmpeg: ['-ss', '00:00:01.5', '-i', 'a.png', '-vf', 'scale=100:-1', 'out.png']
	});
	assert.equal(validTime.ok, true);
});
