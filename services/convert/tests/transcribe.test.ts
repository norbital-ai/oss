// Audio: chunk windows, chunk times placed on the recording's clock, overlaps merged, the whole path over a fake model
// endpoint (no network), and the HTTP answers for an unconfigured converter and a file with a video track.
import { parser } from './parsers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, test } from '@effect/vitest';
import { Effect } from 'effect';
import { type Converter } from '../src/convert.ts';
import { ingester } from '../src/ingest.ts';
import { readTo } from '../src/job.ts';
import { service } from '../src/server.ts';
import {
	FRAME_BYTES,
	merge,
	normaliseArgs,
	placed,
	transcriber,
	windows,
	type Segment
} from '../src/transcribe.ts';

const dir = mkdtempSync(join(tmpdir(), 'convert-audio-'));
/** A test recording written by ffmpeg: `seconds` of tone, with a test-pattern video track when `video`. */
const media = (name: string, seconds: number, video = false) => {
	const out = join(dir, name);
	execFileSync('ffmpeg', [
		'-hide_banner',
		'-loglevel',
		'error',
		'-y',
		'-f',
		'lavfi',
		'-i',
		`sine=frequency=440:duration=${seconds}`,
		...(video
			? ['-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=64x64:rate=5`, '-c:v', 'mpeg4']
			: []),
		'-c:a',
		'aac',
		'-shortest',
		out
	]);
	return readFileSync(out);
};
const seg = (speaker: string, start: number, end: number, text: string): Segment => ({
	speaker,
	start,
	end,
	text
});

test('chunk windows overlap by the overlap and end at the duration', () => {
	assert.deepEqual(windows(700, 300, 15), [
		{ start: 0, end: 300 },
		{ start: 285, end: 585 },
		{ start: 570, end: 700 }
	]);
	assert.deepEqual(windows(120, 300, 15), [{ start: 0, end: 120 }]);
});

test('chunk times are shifted to the recording clock, unless the model already answered absolute times', () => {
	const window = { start: 285, end: 585 };
	assert.deepEqual(placed([seg('S1', 0, 10, 'a'), seg('S2', 290, 300, 'b')], window), [
		seg('S1', 285, 295, 'a'),
		seg('S2', 575, 585, 'b')
	]);
	assert.deepEqual(placed([seg('S1', 286, 300, 'a'), seg('S2', 310, 330, 'b')], window), [
		seg('S1', 286, 300, 'a'),
		seg('S2', 310, 330, 'b')
	]);
});

test('an overlap is cut once: labels follow the voice heard in it, a repeated line goes', () => {
	const before = [
		seg('S1', 270, 280, 'we start on monday'),
		seg('S2', 281, 296, 'agreed the crane comes first')
	];
	const next = {
		start: 285,
		segments: [
			seg('S1', 286, 296, 'agreed the crane comes first'),
			seg('S2', 297, 310, 'and the scaffold after')
		]
	};
	const out = merge(before, 300, next, ['S1', 'S2']);
	assert.deepEqual(
		out.labels,
		new Map([
			['S1', 'S2'],
			['S2', 'S1']
		])
	);
	assert.deepEqual(
		out.segments.map((s) => `${s.speaker} ${s.text}`),
		['S1 we start on monday', 'S2 agreed the crane comes first', 'S1 and the scaffold after']
	);
});

test('permanent refusals stop the recording without reading or reflecting the provider body', async () => {
	for (const status of [400, 401, 403, 413, 422]) {
		let calls = 0,
			cancelled = 0;
		const transcribe = transcriber({
			baseUrl: 'https://example.test',
			apiKey: 'k',
			model: 'm',
			chunkSeconds: 2,
			overlapSeconds: 0,
			normalise: () => Effect.succeed(new Uint8Array(120 * FRAME_BYTES)),
			fetch: async () => {
				calls++;
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('private content'));
					},
					cancel() {
						cancelled++;
					}
				});
				return new Response(body, { status });
			}
		});
		const failure = await Effect.runPromise(Effect.flip(transcribe('recording', {})));
		assert.equal(calls, 1);
		assert.equal(cancelled, 1);
		assert.equal(failure.retry, false);
		assert.equal(failure.message, 'Transcription unavailable (HTTP ' + status + ').');
	}
});

test('an invalid transcript does not echo the recording in its diagnostic', async () => {
	const transcribe = transcriber({
		baseUrl: 'https://example.test',
		apiKey: 'k',
		model: 'm',
		normalise: () => Effect.succeed(new Uint8Array(FRAME_BYTES)),
		fetch: async () => Response.json({ choices: [{ message: { content: 'private content' } }] })
	});
	const failure = await Effect.runPromise(Effect.flip(transcribe('recording', {})));
	assert.equal(failure.message, 'The transcription service returned invalid JSON.');
	assert.equal(failure.retry, false);
});

test('a recording is heard chunk by chunk over the fake model, merged, sorted, its usage summed', async () => {
	const calls: string[] = [];
	const answers = [
		// chunk 1 (0-20 s): relative times
		{
			speakers: [{ label: 'S1', description: 'low voice' }],
			segments: [seg('S1', 1, 8, 'first line'), seg('S1', 9, 19.5, 'second line runs on')]
		},
		// chunk 2 (15-35 s): absolute times, and a segment out of order
		{
			speakers: [{ label: 'S1', description: 'low voice' }],
			segments: [seg('S1', 26, 30, 'fourth line'), seg('S1', 20, 25, 'third line')]
		}
	];
	const fake: typeof fetch = async (_url, init) => {
		calls.push(String(init?.body ?? ''));
		const answer = answers[calls.length - 1];
		if (answer === undefined) throw new Error(`unexpected call ${calls.length}`);
		return Response.json({
			id: `gen-${calls.length}`,
			choices: [{ message: { content: JSON.stringify({ language: 'en', ...answer }) } }],
			usage: { cost: 0.001, prompt_tokens: 1000, completion_tokens: 100 }
		});
	};
	const transcribe = transcriber({
		baseUrl: 'http://model.test/v1',
		apiKey: 'k',
		model: 'm',
		chunkSeconds: 20,
		overlapSeconds: 5,
		fetch: fake,
		normalise: () => Effect.succeed(new Uint8Array(834 * FRAME_BYTES))
	});
	const ingest = ingester({ transcribe });
	const out = await Effect.runPromise(
		ingest({ name: 'site.m4a', mime: 'audio/mp4', bytes: new Uint8Array([1]) })
	);
	if (out.kind !== 'document') throw new Error('a transcript is a document');
	assert.equal(calls.length, 2);
	assert.equal('reasoning' in JSON.parse(calls[0] ?? '{}'), false);
	assert.match(calls[1] ?? '', /Speakers heard so far/);
	// The transcript rides in the HTML, one section per segment; the model's usage is the job's meta, not the parse.
	assert.deepEqual(out.html.split('\n'), [
		'<section data-speaker="S1" data-start="1" data-end="8"><time>00:00:01</time> first line</section>',
		'<section data-speaker="S1" data-start="9" data-end="19.5"><time>00:00:09</time> second line runs on</section>',
		'<section data-speaker="S1" data-start="20" data-end="25"><time>00:00:20</time> third line</section>',
		'<section data-speaker="S1" data-start="26" data-end="30"><time>00:00:26</time> fourth line</section>'
	]);
	assert.deepEqual(out.images, []);
	assert.deepEqual(out.meta.usage, {
		calls: ['gen-1', 'gen-2'],
		model: 'm',
		input: 2000,
		output: 200,
		cost: 0.002
	});
	assert.equal(out.meta.stats.pages, null);
});

const running: { stop: () => Promise<void> }[] = [];
afterAll(() => Promise.all(running.map((s) => s.stop())));
const never: Converter = () => Effect.die('not a conversion');
async function start(transcribes: boolean) {
	const ingest = ingester({
		transcribe: () =>
			Effect.succeed({
				transcript: {
					language: 'en',
					durationMs: 2000,
					speakers: [],
					segments: [seg('S1', 0, 2, 'hello')]
				},
				usage: { calls: [], model: 'm', input: 0, output: 0, cost: 0 }
			})
	});
	const svc = service({
		keys: ['k1'],
		database: join(dir, `db-${running.length}.db`),
		pollMs: 20,
		convert: never,
		ingest: readTo(ingest),
		transcribes
	});
	running.push(svc);
	await new Promise<void>((r) => svc.server.listen(0, r));
	const address = svc.server.address();
	if (address === null || typeof address === 'string') throw new Error('no TCP address');
	return (name: string, mime: string, bytes: Uint8Array) =>
		fetch(`http://localhost:${address.port}/v1/ingest`, {
			method: 'POST',
			headers: { authorization: 'Bearer k1', 'content-type': 'application/json' },
			body: JSON.stringify({
				name,
				mime,
				bytes: Buffer.from(bytes).toString('base64'),
				options: { diarize: true }
			})
		});
}

test('audio without a transcription model is 503', async () => {
	const off = await start(false);
	const unavailable = await off('call.mp3', 'audio/mpeg', new Uint8Array([1]));
	assert.equal(unavailable.status, 503);
	assert.deepEqual(await unavailable.json(), {
		error: 'unavailable',
		message: 'this converter has no transcription model'
	});
});
parser('audio-only and video mp4 are transcribed', async () => {
	const on = await start(true);
	const video = await on('clip.mp4', 'video/mp4', media('clip.mp4', 1, true));
	assert.equal(video.status, 200);
	assert.match(
		await video.text(),
		/"kind":"document","html":"<section data-speaker=\\"S1\\" data-start=\\"0\\" data-end=\\"2\\"><time>00:00:00<\/time> hello<\/section>","images":\[\],"meta":\{"usage":/
	);
	const audio = await on('call.mp4', 'video/mp4', media('call.mp4', 1));
	assert.equal(audio.status, 200);
	assert.match(
		await audio.text(),
		/"kind":"document","html":"<section data-speaker=\\"S1\\" data-start=\\"0\\" data-end=\\"2\\"><time>00:00:00<\/time> hello<\/section>","images":\[\],"meta":\{"usage":/
	);
});

/** One second of tone as `args` encode it, beside a test pattern where they map one. */
const made = (name: string, ...args: string[]) => {
	const out = join(dir, name);
	execFileSync('ffmpeg', [
		'-hide_banner',
		'-loglevel',
		'error',
		'-y',
		'-f',
		'lavfi',
		'-i',
		'sine=frequency=440:duration=1',
		'-f',
		'lavfi',
		'-i',
		'testsrc=duration=1:size=128x128:rate=5',
		...args,
		out
	]);
	return readFileSync(out);
};
/** What the real confined ffmpeg makes of a recording: how long it was heard for. */
const listen = async (bytes: Uint8Array) => {
	const recording = join(dir, `heard-${crypto.randomUUID()}`);
	writeFileSync(recording, bytes);
	const { transcript } = await Effect.runPromise(
		transcriber({
			baseUrl: 'http://model.test/v1',
			apiKey: 'k',
			model: 'm',
			fetch: async () =>
				Response.json({
					choices: [{ message: { content: '{"language":"en","speakers":[],"segments":[]}' } }]
				})
		})(recording, {})
	);
	return { ms: transcript.durationMs };
};
/** What `normaliseArgs` tells ffmpeg to open, captured via FFREPORT outside the confined worker env. */
const reportOf = (bytes: Uint8Array) => {
	const id = crypto.randomUUID(),
		input = join(dir, `in-${id}`),
		output = join(dir, `out-${id}.mp3`),
		report = join(dir, `report-${id}`);
	writeFileSync(input, bytes);
	execFileSync('ffmpeg', [...normaliseArgs(input, output)], {
		env: { ...process.env, FFREPORT: `file=${report}:level=48` }
	});
	return readFileSync(report, 'utf8');
};
const SOUND = ['-map', '0:a'];
const FILM = ['-map', '0:a', '-map', '1:v', '-pix_fmt', 'yuv420p'];

// Ubuntu's ffmpeg carries many decoders nothing here needs: a file never chooses what decodes it.
parser('a film is heard without decoding its picture, whatever drew it', async () => {
	for (const [decoder, name, ...args] of [
		['magicyuv', 'magic.mkv', '-map', '0:a', '-map', '1:v', '-c:v', 'magicyuv', '-c:a', 'flac'],
		['h264', 'call.mp4', ...FILM, '-c:v', 'libx264', '-c:a', 'aac'],
		['hevc', 'phone.mov', ...FILM, '-c:v', 'libx265', '-c:a', 'aac'],
		['vp9', 'tab.webm', ...FILM, '-c:v', 'libvpx-vp9', '-c:a', 'libopus'],
		[
			'mjpeg',
			'cover.mp3',
			'-map',
			'0:a',
			'-map',
			'1:v',
			'-vf',
			'select=eq(n\\,0)',
			'-c:v',
			'mjpeg',
			'-c:a',
			'libmp3lame'
		]
	] as const) {
		const sample = made(name, ...args);
		const { ms } = await listen(sample);
		const opened = reportOf(sample);
		assert.ok(Math.abs(ms - 1000) < 250, `${name} was heard for ${ms} ms`);
		assert.match(opened, new RegExp(`Codec \\((lib)?${decoder}(-vp9)?\\) not on whitelist`), name);
		assert.doesNotMatch(opened, /\[magicyuv @ \w+\] (?!Codec)/, name);
	}
});
parser(
	'the recordings people send are heard',
	async () => {
		const amr = Buffer.concat([
			Buffer.from('#!AMR\n'),
			...Array.from({ length: 50 }, () => Buffer.from([0x3c, ...new Array<number>(31).fill(0)]))
		]);
		for (const [name, bytes] of [
			['voice.ogg', made('voice.ogg', ...SOUND, '-c:a', 'libopus')],
			['vorbis.ogg', made('vorbis.ogg', ...SOUND, '-c:a', 'libvorbis')],
			['memo.m4a', made('memo.m4a', ...SOUND, '-c:a', 'aac')],
			['lossless.m4a', made('lossless.m4a', ...SOUND, '-c:a', 'alac')],
			['raw.aac', made('raw.aac', ...SOUND, '-c:a', 'aac')],
			['song.mp3', made('song.mp3', ...SOUND, '-c:a', 'libmp3lame')],
			['song.flac', made('song.flac', ...SOUND, '-c:a', 'flac')],
			['pcm.wav', made('pcm.wav', ...SOUND, '-c:a', 'pcm_s16le')],
			['float.wav', made('float.wav', ...SOUND, '-c:a', 'pcm_f32le')],
			['call.wav', made('call.wav', ...SOUND, '-ar', '8000', '-c:a', 'pcm_mulaw')],
			['adpcm.wav', made('adpcm.wav', ...SOUND, '-c:a', 'adpcm_ima_wav')],
			['mac.aiff', made('mac.aiff', ...SOUND, '-c:a', 'pcm_s16be')],
			['mac.caf', made('mac.caf', ...SOUND, '-c:a', 'pcm_s16le')],
			['camera.mp4', made('camera.mp4', ...SOUND, '-c:a', 'ac3')],
			['phone.amr', amr]
		] as const) {
			const { ms } = await listen(bytes);
			assert.ok(Math.abs(ms - 1000) < 250, `${name} was heard for ${ms} ms`);
		}
	},
	30_000
);
parser('a container no recorder writes is refused', async () => {
	const film = made(
		'film.avi',
		'-map',
		'0:a',
		'-map',
		'1:v',
		'-c:v',
		'magicyuv',
		'-c:a',
		'pcm_s16le'
	);
	await assert.rejects(listen(film), /could not read the audio/);
});

test('generated overlapping windows cover every instant and make forward progress', () => {
	for (let seed = 1; seed <= 512; seed++) {
		const duration = ((seed * 29) % 701) + 1;
		const width = ((seed * 13) % 50) + 1;
		const overlap = (seed * 23) % width;
		const slices = windows(duration, width, overlap);
		const label = JSON.stringify({ seed, duration, width, overlap });
		assert.equal(
			slices.length,
			1 + Math.max(0, Math.ceil((duration - width) / (width - overlap))),
			label
		);
		let covered = 0;
		for (const [index, slice] of slices.entries()) {
			assert.equal(slice.start, index === 0 ? 0 : covered - overlap, label);
			assert.ok(slice.end > covered && slice.end <= duration, label);
			covered = slice.end;
		}
		assert.equal(covered, duration, label);
	}
	assert.throws(() => windows(NaN, 10, 1));
	assert.throws(() => windows(60, 10, 10));
});
