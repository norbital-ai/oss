// `document_ingester`: the agent's ingest port over Norbital Convert's job routes, against a fake service speaking its
// wire (the file posted raw, a job, its result: a document or data; a job still running; audio's usage; a 415 for a
// format with no parser; a 503 when it has no transcription model).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { document_converter, document_ingester, file_transformer } from '../src/convert.ts';

const result = {
	kind: 'document',
	html: '<section data-page="1">\n<h1>Cover</h1>\n<img src="image-1.png" alt="">\n</section>',
	images: [
		{ name: 'image-1.png', mime: 'image/png', bytes: Buffer.from([0x89, 0x50]).toString('base64') }
	],
	meta: { stats: { pages: 1, bytes: 9, cpuMs: 3, wallMs: 5 } }
};
const audio = {
	kind: 'document',
	html: '<section data-speaker="S1" data-start="1" data-end="3"><time>00:00:01</time> Pour on Friday?</section>',
	images: [],
	meta: {
		usage: { calls: ['gen-1', 'gen-2'], model: 'gemini-x', input: 900, output: 40, cost: 0.002 },
		stats: { pages: null, bytes: 3, cpuMs: 0, wallMs: 900 }
	}
};
const sheet = {
	kind: 'data',
	json: {
		sheets: [
			{
				name: 'Rates',
				columns: ['Item', 'Rate'],
				rows: [['Labour', 42.5]],
				images: [{ name: 'image-1.png', row: 0, col: 1 }]
			}
		]
	},
	images: [{ name: 'image-1.png', mime: 'image/png', bytes: 'iVA=' }],
	meta: { stats: { pages: null, bytes: 7, cpuMs: 1, wallMs: 2 } }
};
const seen: {
	path: string;
	auth: string | undefined;
	password: string | undefined;
	body: Buffer;
}[] = [];
const answers: { readonly [job: string]: unknown } = {
	j1: result,
	j2: audio,
	j3: sheet,
	j9: result,
	j10: result
};
const jobs: { readonly [file: string]: string } = {
	'rates.xlsx': 'j3',
	'meeting.m4a': 'j2',
	'cut.pdf': 'j9',
	'dropped.pdf': 'j10',
	'failed.pdf': 'j11',
	'missing.pdf': 'j12'
};
const json = (res: ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, { 'content-type': 'application/json' });
	res.end(JSON.stringify(body));
};
const jobEvent = (id: string, state: string, error: string | null = null) =>
	`event: job\ndata: ${JSON.stringify({ id, state, error, cpuMs: state === 'running' ? 0 : 1500 })}\n\n`;
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
	const chunks: Buffer[] = [];
	req.on('data', (chunk: Buffer) => chunks.push(chunk));
	req.on('end', () => {
		const at = new URL(req.url ?? '/', 'http://localhost');
		seen.push({
			path: req.url ?? '',
			auth: req.headers.authorization,
			password: req.headers['x-ingest-password']?.toString(),
			body: Buffer.concat(chunks)
		});
		const name = at.searchParams.get('name');
		if (at.pathname.startsWith('/v1/kept/'))
			json(res, req.method === 'PUT' ? 201 : at.pathname.endsWith('/abc') ? 404 : 200, {});
		else if (at.pathname === '/v1/ingest/raw' && name === 'plan.dwg')
			json(res, 415, { error: 'unsupported', message: 'no parser for CAD drawings' });
		else if (at.pathname === '/v1/ingest/raw' && name === 'mute.m4a')
			json(res, 503, {
				error: 'unavailable',
				message: 'this converter has no transcription model'
			});
		else if (at.pathname === '/v1/ingest/raw') {
			const id = jobs[name ?? ''] ?? 'j1';
			const settled = ['j1', 'j2', 'j3'].includes(id);
			json(res, 202, {
				id,
				state: settled ? 'succeeded' : 'running',
				error: null,
				cpuMs: settled ? 1500 : 0
			});
		} else if (at.pathname === '/v1/convert') {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.end(jobEvent('j13', 'running'));
		} else if (at.pathname === '/v1/transform') {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.end(
				seen.at(-1)?.body.includes('"bad"')
					? jobEvent('j14', 'failed', "No such filter: 'bad'")
					: `${jobEvent('j14', 'succeeded')}event: result\ndata: {"files":[{"name":"top.png","bytes":"AQID"}],"log":""}\n\n`
			);
		} else if (at.pathname === '/v1/jobs/j12/events') {
			json(res, 404, { error: 'No such job.' });
		} else if (at.pathname.endsWith('/events')) {
			const id = at.pathname.split('/')[3] ?? '';
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			if (id === 'j13') {
				res.write(jobEvent(id, 'succeeded'));
				res.end('event: result\ndata: {"bytes":"AQID"}\n\n');
			} else {
				const first = seen.filter((one) => one.path === at.pathname).length === 1;
				res.write(jobEvent(id, 'running'));
				res.end(
					id === 'j10' && first
						? ''
						: id === 'j11'
							? jobEvent(id, 'failed', 'could not read the file')
							: jobEvent(id, 'succeeded')
				);
			}
		} else if (at.pathname.endsWith('/result')) {
			json(res, 200, answers[at.pathname.split('/')[3] ?? '']);
		} else json(res, 404, { error: 'No such route.' });
	});
});
let url = '';
beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const address = server.address();
	if (address === null || typeof address === 'string') throw new Error('no server address');
	url = `http://localhost:${address.port}/`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('document_ingester', () => {
	const file = (name: string) => ({
		sha256: 'abc',
		name,
		mime: 'application/pdf',
		bytes: new Uint8Array([1, 2, 3])
	});
	it('refuses an unresolved file instead of ingesting empty bytes', async () => {
		seen.length = 0;
		await expect(
			document_ingester({ url, key: 'k' }).ingest(
				{ sha256: 'abc', name: 'source.csv', mime: 'text/csv', key: 'stored/source' },
				{},
				new AbortController().signal
			)
		).rejects.toMatchObject({
			kind: 'invalid',
			message: 'Resolve the stored file to bytes first.'
		});
		expect(seen).toEqual([]);
	});
	it('posts the file as its body and decodes the result, images to bytes', async () => {
		const got = await document_ingester({ url, key: 'k' }).ingest(
			file('tender.pdf'),
			{},
			new AbortController().signal
		);
		expect(got).toEqual({
			...result,
			images: [{ name: 'image-1.png', mime: 'image/png', bytes: new Uint8Array([0x89, 0x50]) }]
		});
		const posted = seen.find((one) => one.path.startsWith('/v1/ingest/raw'));
		expect(posted?.auth).toBe('Bearer k');
		expect([...(posted?.body ?? [])]).toEqual([1, 2, 3]);
		expect(posted?.path).toContain('name=tender.pdf');
	});
	it('streams a stored file to the converter', async () => {
		seen.length = 0;
		await document_ingester({ url, key: 'k' }).ingest(
			{ ...file('tender.pdf'), bytes: new Blob([new Uint8Array([4, 5])]).stream() },
			{},
			new AbortController().signal
		);
		expect([...(seen[0]?.body ?? [])]).toEqual([4, 5]);
	});
	it('sends a file read from disk until Convert keeps it, then only its hash', async () => {
		const page = { page: 3 };
		seen.length = 0;
		await document_ingester({ url, key: 'k' }).ingest(
			file('tender.pdf'),
			page,
			new AbortController().signal
		);
		expect(seen[0]?.path).toBe('/v1/kept/abc');
		expect([...(seen[1]?.body ?? [])]).toEqual([1, 2, 3]);
		expect(seen[1]?.path).toContain('sha256=abc');
		seen.length = 0;
		await document_ingester({ url, key: 'k' }).ingest(
			{ ...file('tender.pdf'), sha256: 'def', bytes: new Blob([new Uint8Array([4, 5])]).stream() },
			page,
			new AbortController().signal
		);
		expect(seen[1]?.body.byteLength).toBe(0);
		expect(seen[1]?.path).toContain('sha256=def');
	});
	it('follows a running job on SSE and fetches its result separately', async () => {
		seen.length = 0;
		const got = await document_ingester({ url, key: 'k' }).ingest(
			file('cut.pdf'),
			{},
			new AbortController().signal
		);
		expect('kind' in got && got.kind === 'document' && got.html).toBe(result.html);
		expect(seen.map((one) => one.path.split('?')[0])).toEqual([
			'/v1/ingest/raw',
			'/v1/jobs/j9/events',
			'/v1/jobs/j9/result'
		]);
		expect(seen[1]?.path).toBe('/v1/jobs/j9/events');
		expect(seen[1]?.auth).toBe('Bearer k');
	});
	it('resumes a dropped stream without reposting the file', async () => {
		seen.length = 0;
		const got = await document_ingester({ url, key: 'k' }).ingest(
			file('dropped.pdf'),
			{},
			new AbortController().signal
		);
		expect('kind' in got && got.kind === 'document' && got.html).toBe(result.html);
		expect(seen.slice(1).map((one) => one.path)).toEqual([
			'/v1/jobs/j10/events',
			'/v1/jobs/j10/events',
			'/v1/jobs/j10/result'
		]);
	});
	it('returns a failed job or a permanent watch refusal without fetching a result', async () => {
		for (const { name, id, message } of [
			{ name: 'failed.pdf', id: 'j11', message: 'could not read the file' },
			{ name: 'missing.pdf', id: 'j12', message: 'No such job.' }
		]) {
			seen.length = 0;
			await expect(
				document_ingester({ url, key: 'k' }).ingest(file(name), {}, new AbortController().signal)
			).rejects.toMatchObject({ kind: 'upstream', message });
			expect(seen.slice(1).map((one) => one.path)).toEqual([`/v1/jobs/${id}/events`]);
		}
	});
	it('cancels the event body when the caller aborts', async () => {
		const reading = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const controller = new AbortController();
		const ingest = document_ingester({
			url,
			key: 'k',
			fetch: (input, options) =>
				String(input).endsWith('/events')
					? Promise.resolve(
							new Response(
								new ReadableStream<Uint8Array>(
									{ pull: () => reading.resolve(), cancel: () => closed.resolve() },
									{ highWaterMark: 0 }
								),
								{ headers: { 'content-type': 'text/event-stream' } }
							)
						)
					: fetch(input, options)
		});
		const rejected = expect(
			ingest.ingest(file('cut.pdf'), {}, controller.signal)
		).rejects.toBeDefined();
		await reading.promise;
		controller.abort();
		await rejected;
		await closed.promise;
	});
	it('answers a 415 as unsupported', async () => {
		expect(
			await document_ingester({ url, key: 'k' }).ingest(
				file('plan.dwg'),
				{},
				new AbortController().signal
			)
		).toEqual({ unsupported: 'no parser for CAD drawings' });
	});
	it('decodes a data ingest: its JSON as is, its images to bytes', async () => {
		expect(
			await document_ingester({ url, key: 'k' }).ingest(
				file('rates.xlsx'),
				{},
				new AbortController().signal
			)
		).toEqual({
			...sheet,
			images: [{ name: 'image-1.png', mime: 'image/png', bytes: new Uint8Array([0x89, 0x50]) }]
		});
	});
	it('passes the options and decodes an audio ingest with its usage', async () => {
		seen.length = 0;
		const got = await document_ingester({ url, key: 'k' }).ingest(
			file('meeting.m4a'),
			{ diarize: true, language: 'en', speakers: 2, prompt: 'Concrete pour' },
			new AbortController().signal
		);
		expect(got).toEqual(audio);
		const posted = new URL(
			seen.find((one) => one.path.startsWith('/v1/ingest/raw'))?.path ?? '',
			url
		);
		expect(JSON.parse(posted.searchParams.get('options') ?? '')).toEqual({
			diarize: true,
			language: 'en',
			speakers: 2,
			prompt: 'Concrete pour'
		});
	});
	it('sends a password as its header, never in the URL', async () => {
		seen.length = 0;
		await document_ingester({ url, key: 'k' }).ingest(
			file('statement.pdf'),
			{ password: 'pâss 1' },
			new AbortController().signal
		);
		const posted = seen.find((one) => one.path.startsWith('/v1/ingest/raw'));
		expect(Buffer.from(posted?.password ?? '', 'base64').toString('utf8')).toBe('pâss 1');
		expect(decodeURIComponent(posted?.path ?? '')).not.toContain('pâss');
		const options = new URL(posted?.path ?? '', url).searchParams.get('options');
		expect(JSON.parse(options ?? '')).toEqual({});
	});
	it('rejects a 503 as the unavailable facility error', async () => {
		await expect(
			document_ingester({ url, key: 'k' }).ingest(
				file('mute.m4a'),
				{},
				new AbortController().signal
			)
		).rejects.toEqual({
			kind: 'unavailable',
			facility: 'convert.ingest',
			reason: 'this converter has no transcription model'
		});
	});
});

it('tells the CPU of an ingest once, one that failed included', async () => {
	const told: number[] = [];
	const ingest = document_ingester({ url, key: 'k', onCpu: (ms) => told.push(ms) }).ingest;
	const read = (name: string) =>
		ingest(
			{ sha256: 'abc', name, mime: 'application/pdf', bytes: new Uint8Array([1]) },
			{},
			new AbortController().signal
		);
	await read('tender.pdf');
	await expect(read('failed.pdf')).rejects.toThrow();
	expect(told).toEqual([1500, 1500]);
});

it('says what the converter said was wrong with a request, not its status alone', async () => {
	const refusing = async (body: string) => {
		const { convert } = document_converter({
			url,
			key: 'k',
			fetch: async () => new Response(body, { status: 400 })
		});
		return Effect.runPromise(Effect.flip(convert({ markdown: '# A' }, 'docx', {})));
	};
	expect(await refusing('{"error":"page is a pdf\'s."}')).toMatchObject({
		message: "page is a pdf's."
	});
	expect(await refusing('<html>')).toMatchObject({ message: 'the converter answered 400' });
});

it('makes files of files: sends only what the converter does not hold, and answers its own refusal', async () => {
	seen.length = 0;
	const { transform } = file_transformer({ url, key: 'k' }),
		{ signal } = new AbortController();
	const photo = { name: 'f1', mime: 'image/png', lane: 'acme', bytes: new Uint8Array([7]) };
	const files = [
		{ ...photo, sha256: 'abc' },
		{ ...photo, name: 'f2', sha256: 'held' }
	];
	const args = ['-i', 'f1', '-i', 'f2', 'top.png'];
	expect(await transform(files, { ffmpeg: args }, signal)).toEqual({
		files: [{ name: 'top.png', bytes: new Uint8Array([1, 2, 3]) }],
		log: ''
	});
	expect(seen.filter(({ body }) => body.length > 0).map(({ path }) => path)).toEqual([
		'/v1/kept/abc',
		'/v1/transform?lane=acme'
	]);
	expect(JSON.parse(seen.at(-1)?.body.toString() ?? '')).toEqual({
		files: [
			{ name: 'f1', mime: 'image/png', sha256: 'abc' },
			{ name: 'f2', mime: 'image/png', sha256: 'held' }
		],
		ffmpeg: args
	});
	await expect(transform(files, { ffmpeg: ['bad'] }, signal)).rejects.toThrow(
		"No such filter: 'bad'"
	);
	await expect(
		transform(
			[{ name: 'f1', mime: 'image/png', sha256: 'abc', key: 'stored' }],
			{ to: 'pdf' },
			signal
		)
	).rejects.toThrow('Resolve the stored file');
});

it('resumes a document conversion with its result in the event stream', async () => {
	seen.length = 0;
	const told: number[] = [];
	const got = await Effect.runPromise(
		document_converter({ url, key: 'k', onCpu: (ms) => told.push(ms) }).convert(
			{ markdown: '# Cover' },
			'pdf',
			{}
		)
	);
	expect(told).toEqual([1500]);
	expect(got).toEqual(new Uint8Array([1, 2, 3]));
	expect(seen.map((one) => one.path)).toEqual(['/v1/convert', '/v1/jobs/j13/events?result']);
});
