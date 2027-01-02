import { parser } from './parsers.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, onTestFinished, test, vi } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { ConversionFailed, pandoc, processFailure, type Converter } from '../src/convert.ts';
import { openQueue } from '../src/queue.ts';
import { spawned } from '../src/job.ts';
import { SpentCpu } from '../src/process.ts';
import { service, sweepSpool, type Options } from '../src/server.ts';

const dir = mkdtempSync(join(tmpdir(), 'convert-test-'));
let n = 0;
const running: { stop: () => Promise<void> }[] = [];
afterAll(() => Promise.all(running.map((s) => s.stop())));
const Job = Schema.Struct({
	id: Schema.String,
	state: Schema.Literals(['queued', 'running', 'succeeded', 'failed']),
	error: Schema.NullOr(Schema.String),
	cpuMs: Schema.Number
});
const job = Schema.decodeUnknownSync(Job);

async function start(o: Partial<Options> & { convert: Converter }) {
	const svc = service({
		keys: ['k1', 'k2'],
		database: join(dir, `db-${n++}.db`),
		pollMs: 20,
		...o
	});
	running.push(svc);
	await new Promise<void>((r) => svc.server.listen(0, r));
	const address = svc.server.address();
	if (address === null || typeof address === 'string')
		throw new Error('The fixture server has no TCP address.');
	const url = `http://localhost:${address.port}`;
	const call = (path: string, init: RequestInit & { key?: string } = {}) =>
		fetch(url + path, {
			...init,
			headers: {
				authorization: `Bearer ${init.key ?? 'k1'}`,
				'content-type': 'application/json',
				...init.headers
			}
		});
	const submit = (body: object, key?: string) =>
		call('/v1/jobs', { method: 'POST', body: JSON.stringify(body), ...(key ? { key } : {}) });
	/** Reads the job's event stream to its end and returns every state it reported. */
	const watch = async (id: string) =>
		(await (await call(`/v1/jobs/${id}/events`)).text())
			.split('\n\n')
			.filter((e) => e.startsWith('event: job'))
			.map((e) => Schema.decodeUnknownSync(Schema.fromJsonString(Job))(e.split('data: ')[1]));
	return { url, call, submit, watch };
}

const echo: Converter = (r, ref) =>
	Effect.sync(() =>
		new TextEncoder().encode(
			`${r.to}:${r.source}:${r.page ?? ''}:${r.landscape ?? ''}:${ref?.length ?? 0}`
		)
	);

test('a job says the CPU its programs used, failed or not, and a preview says it as a header', async () => {
	const s = await start({
		convert: (request) =>
			Effect.gen(function* () {
				const spent = yield* SpentCpu;
				spent(1200.4);
				spent(300);
				if (request.source === 'fail')
					return yield* new ConversionFailed({ message: 'unreadable' });
				return new TextEncoder().encode('ok');
			})
	});
	for (const source of ['fine', 'fail']) {
		const { id, cpuMs } = job(
			await (await s.submit({ from: 'markdown', to: 'pdf', source })).json()
		);
		assert.equal(cpuMs, 0);
		const last = (await s.watch(id)).at(-1);
		assert.equal(last?.state, source === 'fail' ? 'failed' : 'succeeded');
		assert.equal(last?.cpuMs, 1500);
	}
	const preview = await s.call('/v1/convert/preview', {
		method: 'POST',
		body: JSON.stringify({ from: 'layout-html', to: 'pdf', source: '<p>x</p>' })
	});
	assert.equal(preview.headers.get('x-cpu-ms'), '1500');
});

test('a key is required on every route but the health check', async () => {
	const s = await start({ convert: echo });
	assert.equal((await fetch(`${s.url}/healthz`)).status, 200);
	assert.equal((await fetch(`${s.url}/v1/jobs`, { method: 'POST' })).status, 401);
	assert.equal(
		(await s.submit({ from: 'markdown', to: 'pdf', source: '# x' }, 'wrong')).status,
		401
	);
});

test('a listed client signs its requests: each is answered once, and only as it was signed', async () => {
	const client = () => {
		const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-65');
		return {
			key: privateKey,
			listed: publicKey.export({ format: 'raw-public' }).toString('base64url')
		};
	};
	const mine = client(),
		other = client();
	// no API key at all: this server answers signatures alone
	const s = await start({ keys: [], clients: [mine.listed, other.listed], convert: echo });
	/** One request's headers as a client signs it: the lines written out, as `src/server.ts` words them. */
	const signed = (
		method: string,
		target: string,
		body?: string,
		by = mine.key,
		at = Date.now()
	) => {
		const nonce = crypto.randomUUID().replaceAll('-', ''),
			stated = body === undefined ? '' : createHash('sha256').update(body).digest('hex');
		const text = `convert\n${method}\n${target}\n${at}\n${nonce}\n${stated}`;
		return {
			authorization: `ML-DSA-65 ${at}.${nonce}.${sign(null, Buffer.from(text), by).toString('base64url')}`,
			...(body === undefined ? {} : { 'x-body-sha256': stated })
		};
	};
	const body = JSON.stringify({ from: 'markdown', to: 'pdf', source: '# x' });
	const post = (headers: Record<string, string>, sent = body) =>
		fetch(`${s.url}/v1/jobs`, { method: 'POST', headers, body: sent });
	// a shared secret, and a key the server does not list
	assert.equal((await post({ authorization: 'Bearer k1' })).status, 401);
	assert.equal((await post(signed('POST', '/v1/jobs', body, client().key))).status, 401);
	// what was signed asks once: overheard and sent again, it is refused
	const once = signed('POST', '/v1/jobs', body);
	const answered = await post(once);
	assert.equal(answered.status, 202);
	assert.equal((await post(once)).status, 401);
	// signed for another route, carrying another body than the one signed, or a body whose digest was never stated
	assert.equal((await post(signed('POST', '/v1/convert', body))).status, 401);
	assert.equal(
		(await post(signed('POST', '/v1/jobs', body), body.replace('# x', '# y'))).status,
		400
	);
	assert.equal((await post(signed('POST', '/v1/jobs'))).status, 400);
	// a client sees its own jobs, never another's
	const { id } = job(await answered.json());
	const read = (by: typeof mine.key) =>
		fetch(`${s.url}/v1/jobs/${id}`, { headers: signed('GET', `/v1/jobs/${id}`, undefined, by) });
	assert.equal((await read(mine.key)).status, 200);
	assert.equal((await read(other.key)).status, 404);
	// a client whose clock runs a minute ahead signs what stays fresh for two: all that time it is answered once
	const started = Date.now(),
		clock = vi.spyOn(Date, 'now');
	onTestFinished(() => clock.mockRestore());
	const ahead = signed('GET', '/v1/jobs/none', undefined, mine.key, started + 60_000);
	for (const [after, status] of [
		[0, 404],
		[60_000, 401],
		[60_001, 401],
		[120_000, 401],
		[120_001, 401]
	] as const) {
		clock.mockReturnValue(started + after);
		const again = await fetch(`${s.url}/v1/jobs/none`, { headers: ahead });
		assert.equal(again.status, status, `sent ${after} ms after it was first answered`);
	}
});

test('submits, watches to the end and fetches the converted bytes', async () => {
	const s = await start({ convert: echo });
	const res = await s.submit({
		from: 'markdown',
		to: 'pdf',
		source: '# Report',
		page: 'A3',
		landscape: true
	});
	assert.equal(res.status, 202);
	const submitted = job(await res.json());
	assert.equal(submitted.state, 'queued');
	assert.equal((await s.watch(submitted.id)).at(-1)?.state, 'succeeded');
	const out = await s.call(`/v1/jobs/${submitted.id}/result`);
	assert.equal(out.headers.get('content-type'), 'application/pdf');
	assert.equal(await out.text(), 'pdf:# Report:A3:true:0');
	const styled = job(
		await (
			await s.submit({
				from: 'html',
				to: 'docx',
				source: '<p>x</p>',
				reference: Buffer.from([1, 2, 3]).toString('base64')
			})
		).json()
	);
	await s.watch(styled.id);
	assert.equal(await (await s.call(`/v1/jobs/${styled.id}/result`)).text(), 'docx:<p>x</p>:::3');
});

test('layout HTML is accepted only for PDF and stays distinct in the queue', async () => {
	const source = '<style>@page{margin:0}</style><p>x</p>';
	const s = await start({
		convert: (request) => Effect.succeed(new TextEncoder().encode(request.from))
	});
	assert.equal((await s.submit({ from: 'layout-html', to: 'docx', source })).status, 400);
	const response = await s.submit({ from: 'layout-html', to: 'pdf', source });
	assert.equal(response.status, 202);
	const { id } = job(await response.json());
	assert.equal((await s.watch(id)).at(-1)?.state, 'succeeded');
	assert.equal(await (await s.call(`/v1/jobs/${id}/result`)).text(), 'layout-html');
});

// The shipped image carries Chromium; run it under `seccomp.json` so Chromium keeps its own sandbox.
parser(
	'prints layout HTML with its print CSS and the image CJK font',
	async () => {
		const { layoutPdf } = await import('../src/layout-pdf.ts');
		const executable = process.env['CONVERT_CHROMIUM_EXECUTABLE'] ?? '';
		const s = await start({ convert: layoutPdf({ executable, timeoutMs: 60_000 }) });
		const source =
			"<html lang='zh-CN'><style>@page{size:A4;margin:12mm} body{font-family:'Noto Sans CJK SC'} h1{letter-spacing:.5em}</style>" +
			'<h1>报价单</h1><p>¥1,234.00 Φ25×80</p></html>';
		const response = await s.submit({ from: 'layout-html', to: 'pdf', source });
		const { id } = job(await response.json());
		assert.equal((await s.watch(id)).at(-1)?.state, 'succeeded');
		const pdf = join(dir, 'layout.pdf');
		writeFileSync(pdf, new Uint8Array(await (await s.call(`/v1/jobs/${id}/result`)).arrayBuffer()));
		assert.match(execFileSync('pdffonts', [pdf]).toString(), /NotoSansCJKsc-Bold/);
		assert.match(execFileSync('pdftotext', [pdf, '-']).toString(), /¥1,234\.00 Φ25×80/);
	},
	60_000
);

// The image runs the compiled program, never this source, and compiling keeps no function source: what that breaks
// shows only in the program itself.
parser(
	'the compiled server prints layout HTML',
	async () => {
		const free = createServer();
		await new Promise<void>((r) => free.listen(0, r));
		const bound = free.address();
		if (bound === null || typeof bound === 'string') throw new Error('No free TCP port.');
		await new Promise((r) => free.close(r));
		const url = `http://localhost:${bound.port}`;
		const server = spawn(
			process.execPath,
			[
				// the run's own preload, so the port the program listens on belongs to the run
				...process.execArgv.filter((arg) => arg.startsWith('--preload')),
				'--aot-program-file',
				fileURLToPath(new URL('../build/server.aot', import.meta.url))
			],
			{
				env: {
					...process.env,
					PORT: String(bound.port),
					CONVERT_DATA: mkdtempSync(join(dir, 'compiled-')),
					CONVERT_API_KEYS: 'k1'
				},
				stdio: 'inherit'
			}
		);
		onTestFinished(() => void server.kill());
		const call = (path: string, init: RequestInit = {}) =>
			fetch(url + path, {
				...init,
				headers: { authorization: 'Bearer k1', 'content-type': 'application/json' }
			});
		await vi.waitFor(async () => assert.equal((await fetch(`${url}/healthz`)).ok, true), {
			timeout: 30_000,
			interval: 200
		});
		const { id } = job(
			await (
				await call('/v1/jobs', {
					method: 'POST',
					body: JSON.stringify({ from: 'layout-html', to: 'pdf', source: '<p>Compiled</p>' })
				})
			).json()
		);
		const last = (await (await call(`/v1/jobs/${id}/events`)).text())
			.split('\n\n')
			.filter((e) => e.startsWith('event: job'))
			.map((e) => Schema.decodeUnknownSync(Schema.fromJsonString(Job))(e.split('data: ')[1]))
			.at(-1);
		assert.deepEqual([last?.state, last?.error], ['succeeded', null]);
		const pdf = new Uint8Array(await (await call(`/v1/jobs/${id}/result`)).arrayBuffer());
		assert.equal(new TextDecoder().decode(pdf.subarray(0, 5)), '%PDF-');
	},
	90_000
);

test('returns preview bytes without inserting a job or spooling the document', async () => {
	const storage = mkdtempSync(join(dir, 'preview-'));
	const database = join(storage, 'preview.db');
	const s = await start({ database, convert: echo });
	const source = { from: 'layout-html', to: 'pdf', source: '<p>Private preview</p>', page: 'A4' };
	const post = (body: object, key?: string) =>
		s.call('/v1/convert/preview', {
			method: 'POST',
			body: JSON.stringify(body),
			...(key ? { key } : {})
		});
	assert.equal((await post(source, 'wrong')).status, 401);
	assert.equal((await post({ ...source, to: 'html' })).status, 400);
	const out = await post(source);
	assert.equal(out.status, 200);
	assert.equal(out.headers.get('content-type'), 'application/pdf');
	assert.equal(out.headers.get('cache-control'), 'private, no-store');
	assert.equal(out.headers.get('location'), null);
	assert.equal(await out.text(), 'pdf:<p>Private preview</p>:A4::0');
	const read = new DatabaseSync(database, { readOnly: true });
	try {
		assert.equal(read.prepare('SELECT COUNT(*) AS jobs FROM job').get()?.jobs, 0);
		assert.deepEqual(readdirSync(join(storage, 'spool')), []);
	} finally {
		read.close();
	}
});

test('an abandoned preview frees its bounded render slot', async () => {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const s = await start({
		concurrency: 1,
		convert: (request, reference) =>
			request.source === 'hold'
				? Effect.sync(started.resolve).pipe(
						Effect.andThen(Effect.never),
						Effect.ensuring(Effect.sync(released.resolve))
					)
				: echo(request, reference)
	});
	const post = (source: string, signal?: AbortSignal) =>
		s.call('/v1/convert/preview', {
			method: 'POST',
			body: JSON.stringify({ from: 'markdown', to: 'pdf', source }),
			...(signal === undefined ? {} : { signal })
		});
	const abort = new AbortController();
	const abandoned = assert.rejects(post('hold', abort.signal), { name: 'AbortError' });
	try {
		await started.promise;
		assert.equal((await post('busy')).status, 429);
	} finally {
		abort.abort();
	}
	await abandoned;
	await released.promise;
	assert.equal((await post('next')).status, 200);
});

test('a watcher on the replica that runs the job hears it settle at once, not on the next poll', async () => {
	const s = await start({ convert: echo });
	const t0 = Date.now();
	const { id } = job(await (await s.submit({ from: 'markdown', to: 'html', source: 'x' })).json());
	assert.equal((await s.watch(id)).at(-1)?.state, 'succeeded');
	assert.ok(Date.now() - t0 < 150, `${Date.now() - t0} ms`);
});

test('one call: /v1/convert queues the job and streams its states, then the bytes', async () => {
	const s = await start({ convert: echo });
	const res = await s.call('/v1/convert', {
		method: 'POST',
		body: JSON.stringify({ from: 'markdown', to: 'docx', source: '# R' })
	});
	assert.equal(res.headers.get('content-type'), 'text/event-stream');
	const events = (await res.text()).split('\n\n').filter((e) => e.startsWith('event: '));
	// job events (queued, running — whichever it was in when first read — then succeeded), the result last
	assert.deepEqual(
		[...new Set(events.map((e) => e.split('\n')[0]))],
		['event: job', 'event: result']
	);
	assert.match(events.at(-2) ?? '', /"state":"succeeded"/);
	const result = Schema.decodeUnknownSync(
		Schema.fromJsonString(
			Schema.Struct({
				mime: Schema.String,
				to: Schema.String,
				bytes: Schema.String
			})
		)
	)(events.at(-1)?.split('data: ')[1]);
	assert.equal(
		result.mime,
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
	);
	assert.equal(Buffer.from(result.bytes, 'base64').toString(), 'docx:# R:::0');
	// a caller whose stream dropped resumes by the job id from the first event
	const { id } = Schema.decodeUnknownSync(Schema.fromJsonString(Job))(
		events[0]?.split('data: ')[1]
	);
	assert.match(await (await s.call(`/v1/jobs/${id}/events?result`)).text(), /event: result/);
	assert.doesNotMatch(await (await s.call(`/v1/jobs/${id}/events`)).text(), /event: result/);
});

test('/v1/convert streams a failure as the settled job, with no result', async () => {
	const s = await start({
		convert: () => Effect.fail(new ConversionFailed({ message: 'bad input' }))
	});
	const text = await (
		await s.call('/v1/convert', {
			method: 'POST',
			body: JSON.stringify({ from: 'markdown', to: 'odt', source: 'x' })
		})
	).text();
	assert.match(text, /"state":"failed","to":"odt","error":"bad input"/);
	assert.doesNotMatch(text, /event: result/);
});

test('another key cannot see the job', async () => {
	const s = await start({ convert: echo });
	const { id } = job(await (await s.submit({ from: 'markdown', to: 'html', source: 'x' })).json());
	assert.equal((await s.call(`/v1/jobs/${id}`, { key: 'k2' })).status, 404);
	const events = await s.call(`/v1/jobs/${id}/events?result`, { key: 'k2' });
	assert.equal(events.status, 404);
	assert.deepEqual(await events.json(), { error: 'No such job.' });
	assert.equal((await s.call(`/v1/jobs/${id}/result`, { key: 'k2' })).status, 404);
});

test('refuses a malformed request, options another target owns and a full queue', async () => {
	const bounded = await start({ convert: echo, maxBytes: 64 });
	assert.equal((await bounded.call('/v1/jobs', { method: 'POST', body: '{' })).status, 400);
	const oversized = await bounded.submit({ from: 'markdown', to: 'html', source: 'x'.repeat(256) });
	assert.equal(oversized.status, 413);
	assert.equal(
		Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(await oversized.json()).error,
		'The request is larger than 64 bytes.'
	);
	const s = await start({ convert: echo, concurrency: 0, maxQueued: 1 });
	const error = async (body: object) =>
		Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(
			await (await s.submit(body)).json()
		).error;
	assert.match(await error({ from: 'rtf', to: 'pdf', source: 'x' }), /from is/);
	assert.match(await error({ from: 'markdown', to: 'xlsx', source: 'x' }), /to is one of/);
	assert.match(
		await error({ from: 'markdown', to: 'docx', source: 'x', page: 'A4' }),
		/page is a pdf's/
	);
	assert.match(
		await error({ from: 'markdown', to: 'pdf', source: 'x', reference: 'AQ==' }),
		/reference is base64/
	);
	assert.equal((await s.submit({ from: 'markdown', to: 'pdf', source: 'x' })).status, 202);
	assert.equal((await s.submit({ from: 'markdown', to: 'pdf', source: 'x' })).status, 429);
});

test('a failed conversion settles failed with the reason', async () => {
	const s = await start({
		convert: () => Effect.fail(new ConversionFailed({ message: 'bad input' }))
	});
	const { id } = job(await (await s.submit({ from: 'markdown', to: 'odt', source: 'x' })).json());
	const settled = (await s.watch(id)).at(-1);
	assert.deepEqual(settled ? { state: settled.state, error: settled.error } : undefined, {
		state: 'failed',
		error: 'bad input'
	});
	assert.equal((await s.call(`/v1/jobs/${id}/result`)).status, 409);
});

test('an external SIGKILL is a process failure, while the process deadline reports its timeout', () => {
	assert.equal(
		processFailure(null, 'SIGKILL', false, '', 60_000).message,
		'pandoc exited with SIGKILL'
	);
	assert.equal(
		processFailure(null, 'SIGKILL', false, '  worker terminated by host\n', 60_000).message,
		'worker terminated by host'
	);
	assert.equal(
		processFailure(null, 'SIGKILL', true, '', 60_000).message,
		'The conversion took longer than 60 s.'
	);
});

test('replicas share one queue: a job submitted to an idle replica is run by another', async () => {
	const database = join(dir, 'shared.db');
	const front = await start({ convert: echo, concurrency: 0, database });
	let ran = 0;
	await start({
		convert: (r, ref) =>
			Effect.suspend(() => {
				ran++;
				return echo(r, ref);
			}),
		database
	});
	const { id } = job(
		await (await front.submit({ from: 'markdown', to: 'epub', source: 'x' })).json()
	);
	assert.equal((await front.watch(id)).at(-1)?.state, 'succeeded');
	assert.equal(ran, 1);
	assert.equal(await (await front.call(`/v1/jobs/${id}/result`)).text(), 'epub:x:::0');
});

test('a job whose replica died is queued again, then failed after three attempts; the dead replica cannot overwrite it', () => {
	let now = 0;
	const q = openQueue(':memory:', 3, () => now);
	onTestFinished(() => q.close());
	const job = q.submit('o', 'pdf', '{}', null);
	for (let attempt = 1; attempt <= 3; attempt++) {
		assert.equal(q.claim(`w${attempt}`, 100)?.id, job.id);
		now += 100;
		q.recover();
		assert.equal(q.get('o', job.id)?.state, 'running');
		now++;
		q.recover();
	}
	assert.equal(q.get('o', job.id)?.state, 'failed');
	assert.match(q.get('o', job.id)?.error ?? '', /stopped 3 times/);
	q.finish(job.id, 'w3', { mime: 'application/pdf' }, 0);
	assert.equal(q.get('o', job.id)?.state, 'failed');
});

parser('pandoc and Typst write every target', async () => {
	const convert = pandoc({ timeoutMs: 30_000, heap: '512m' });
	const md = '# Report\n\n| Panel | R-E (MΩ) |\n|---|--:|\n| 2A | 20,000 |\n\n45 µΩ at 31 °C';
	const head = async (to: 'pdf' | 'docx' | 'pptx' | 'odt' | 'epub') =>
		new TextDecoder().decode(
			(await Effect.runPromise(convert({ from: 'markdown', to, source: md }, null))).slice(0, 4)
		);
	assert.equal(await head('pdf'), '%PDF');
	for (const to of ['docx', 'pptx', 'odt', 'epub'] as const)
		assert.equal(await head(to), 'PK\u0003\u0004');
	assert.match(
		new TextDecoder().decode(
			await Effect.runPromise(convert({ from: 'markdown', to: 'html', source: md }, null))
		),
		/45 µΩ at 31 °C/
	);
	const landscape = new TextDecoder('latin1').decode(
		await Effect.runPromise(
			convert({ from: 'markdown', to: 'pdf', source: md, page: 'A3', landscape: true }, null)
		)
	);
	assert.match(landscape, /MediaBox \[0 0 1190\.\d+ 841\.\d+\]/);
	const reference = await Effect.runPromise(
		convert({ from: 'markdown', to: 'docx', source: '# Letterhead' }, null)
	);
	assert.equal(
		new TextDecoder().decode(
			(
				await Effect.runPromise(
					convert({ from: 'html', to: 'docx', source: '<h1>x</h1>' }, reference)
				)
			).slice(0, 2)
		),
		'PK'
	);
	for (const hostile of [
		'```{=typst}\n#read("/etc/passwd")\n```',
		'```{=TYPST}\n#read("/etc/passwd")\n```',
		'hello `#while true {}`{=typst}',
		'hello `#while true {}`{=Typst}',
		'---\nfontsize: "`10pt); #while true {}`{=typst}"\n---\nhi'
	])
		await assert.rejects(
			Effect.runPromise(convert({ from: 'markdown', to: 'pdf', source: hostile }, null))
		);
	// typst:* attributes and non-allowlisted YAML metadata (margin, fontsize, mainfont, bad lang) are stripped/neutralized
	const injected = [
		'---',
		'title: "Safe Title"',
		'lang: "en\\"); #read(\\"/etc/passwd\\")"',
		'fontsize: "10pt); #panic(\\"boom\\")"',
		'margin:',
		'  left: "1in); #panic(\\"margin\\")"',
		'mainfont: "x\\"); #panic(\\"font\\")"',
		'---',
		'',
		'# Heading {typst:text:fill="red); #panic(\\"h\\")" typst-label="bad"}',
		'',
		'[hi]{typst:text:fill="red); #panic(\\"span\\")" Typst:size="10pt"}',
		'',
		'::: {typst:block:fill="blue); #panic(\\"div\\")"}',
		'`code`{typst:raw:block="true"}',
		':::'
	].join('\n');
	const filter = new URL('../src/convert.lua', import.meta.url).pathname;
	const typst = execFileSync('pandoc', ['--standalone', '-t', 'typst', `--lua-filter=${filter}`], {
		input: injected
	}).toString();
	const bodyStart = typst.indexOf('#show: doc => conf(');
	assert.ok(bodyStart >= 0);
	const rendered = typst.slice(bodyStart);
	assert.doesNotMatch(rendered, /#panic|#read|typst:|typst-label|margin:|fontsize:|font:|lang:/);
	assert.match(rendered, /title: \[Safe Title\]/);
	const sanitizedPdf = await Effect.runPromise(
		convert({ from: 'markdown', to: 'pdf', source: injected }, null)
	);
	assert.equal(new TextDecoder().decode(sanitizedPdf.subarray(0, 4)), '%PDF');
	const validLang = execFileSync(
		'pandoc',
		['--standalone', '-t', 'typst', `--lua-filter=${filter}`],
		{ input: '---\nlang: zh-CN\n---\nhi' }
	).toString();
	assert.match(
		validLang.slice(validLang.indexOf('#show: doc => conf(')),
		/lang: "zh",\s+region: "CN",/
	);

	// Table cell `typst:*` attributes and `CodeBlock` fence-breakout classes are stripped while safe language tags stay
	const htmlHostile =
		`<table typst:table:fill='red); #panic("tbl")'>` +
		`<thead><tr><th typst:text:fill='red); #panic("th")'>Head</th></tr></thead>` +
		`<tbody><tr><td typst:text:fill='red); #panic("td")'>Body</td></tr></tbody>` +
		`<tfoot><tr><td typst-label='bad' Typst:text:fill='red); #panic("tf")'>Foot</td></tr></tfoot>` +
		`</table>` +
		`<pre class='x\`\`\`#panic("fence")\`\`\` python' typst:raw:block='true'><code>print(1)</code></pre>`;
	const htmlTypst = execFileSync(
		'pandoc',
		['--standalone', '-f', 'html', '-t', 'typst', `--lua-filter=${filter}`],
		{ input: htmlHostile }
	).toString();
	const htmlRendered = htmlTypst.slice(htmlTypst.indexOf('#show: doc => conf('));
	assert.doesNotMatch(htmlRendered, /#panic|typst:|typst-label/);
	assert.match(htmlRendered, /```python\nprint\(1\)\n```/);
	const htmlPdf = await Effect.runPromise(
		convert({ from: 'html', to: 'pdf', source: htmlHostile }, null)
	);
	assert.equal(new TextDecoder().decode(htmlPdf.subarray(0, 4)), '%PDF');

	const mdFenceHostile = [
		'~~~ x#panic("cb")',
		'int x = 1;',
		'~~~',
		'',
		'~~~ {.cpp typst:raw:block="true"}',
		'int y = 2;',
		'~~~'
	].join('\n');
	const mdFenceTypst = execFileSync(
		'pandoc',
		['--standalone', '-t', 'typst', `--lua-filter=${filter}`],
		{ input: mdFenceHostile }
	).toString();
	const mdFenceRendered = mdFenceTypst.slice(mdFenceTypst.indexOf('#show: doc => conf('));
	assert.doesNotMatch(mdFenceRendered, /#panic|typst:/);
	assert.match(mdFenceRendered, /```\nint x = 1;\n```/);
	assert.match(mdFenceRendered, /```cpp\nint y = 2;\n```/);
	const mdFencePdf = await Effect.runPromise(
		convert({ from: 'markdown', to: 'pdf', source: mdFenceHostile }, null)
	);
	assert.equal(new TextDecoder().decode(mdFencePdf.subarray(0, 4)), '%PDF');
});

parser(
	'Chinese typesets, a cell marker stays text, a docx is A4 and a data-URI logo is not its own description',
	async () => {
		const convert = pandoc({ timeoutMs: 30_000, heap: '512m' });
		const logo =
			'![](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==)';
		const md = `---\nheader-includes: "#let own = 1"\ninclude-before: "#let pre = 1"\ninclude-after: "#let post = 1"\ntemplate: "/etc/passwd"\n---\n\n${logo}\n\n检测报告 Report\n\n| a | b |\n|---|---|\n| \\- none | 1\\. first |`;
		const pdf = new TextDecoder('latin1').decode(
			await Effect.runPromise(
				convert({ from: 'markdown', to: 'pdf', source: md, landscape: true }, null)
			)
		);
		assert.match(pdf, /NotoSansCJKsc-Regular/);
		assert.match(pdf, /MediaBox \[0 0 841\.\d+ 595\.\d+\]/);
		const filter = new URL('../src/convert.lua', import.meta.url).pathname;
		const typst = execFileSync(
			'pandoc',
			['--standalone', '-t', 'typst', `--lua-filter=${filter}`],
			{ input: md }
		).toString();
		assert.match(typst, /\[\\- none\], \[1\\\. first\]/);
		assert.doesNotMatch(typst, /#let own = 1|#let pre = 1|#let post = 1|#import "\/etc\/passwd"/);
		const out = join(dir, 'a4.docx');
		writeFileSync(
			out,
			await Effect.runPromise(convert({ from: 'markdown', to: 'docx', source: md }, null))
		);
		const xml = execFileSync('unzip', ['-p', out, 'word/document.xml']).toString();
		assert.match(xml, /<w:pgSz w:h="16838" w:w="11906"/);
		assert.doesNotMatch(xml, /descr="data:/);
	}
);

parser(
	'long table code references wrap without truncation, while prose code and Word text stay unchanged',
	async () => {
		const id = '01a15a24-311c-7431-85a2-3f583c558501';
		const other = '01a15a1d-7cf6-7501-a7ce-f1d84d4b1aa2';
		const outside = `Outside \`${id}\`.`;
		const row = `| R-01 | File intake against this job | Capture all supplied messages | Review required before sending | \`${id}\`; \`${other}\` |`;
		const source = `${outside}\n\n| Requirement ID | Requirement | Included behaviour | Dependencies | Evidence |\n| --- | --- | --- | --- | --- |\n${Array(12).fill(row).join('\n')}`;
		const filter = new URL('../src/convert.lua', import.meta.url).pathname;
		for (const from of ['markdown', 'html'] as const) {
			const input =
				from === 'markdown'
					? source
					: `<p>Outside <code>${id}</code>.</p><table><tr><th>Name</th><th>Evidence</th></tr><tr><td>Intake</td><td><code>${id}</code>; <code>${other}</code></td></tr></table>`;
			const typst = execFileSync(
				'pandoc',
				['--standalone', '-f', from, '-t', 'typst', `--lua-filter=${filter}`],
				{ input }
			).toString();
			assert.match(typst, /set align\(left\)/);
			assert.match(typst, /set par\(justify: false\)/);
			assert.ok(typst.includes('`#text(spacing: 0pt, " ")`'));
			assert.ok(typst.includes(outside));
			assert.ok(!typst.includes('\u200b'));
			const joined = typst.replaceAll('`#text(spacing: 0pt, " ")`', '');
			assert.equal(joined.split(id).length - 1, from === 'markdown' ? 13 : 2);
			assert.equal(joined.split(other).length - 1, from === 'markdown' ? 12 : 1);
		}
		const convert = pandoc({ timeoutMs: 30_000, heap: '512m' });
		const pdf = await Effect.runPromise(convert({ from: 'markdown', to: 'pdf', source }, null));
		assert.equal(new TextDecoder().decode(pdf.subarray(0, 4)), '%PDF');
		const pdfPath = join(dir, 'wrapped-table-references.pdf');
		writeFileSync(pdfPath, pdf);
		const extracted = execFileSync('pdftotext', ['-raw', pdfPath, '-']).toString();
		assert.doesNotMatch(extracted, /[\u200b\u00ad]/);
		const text = extracted.replace(/\s/g, '');
		assert.equal(text.split(id).length - 1, 13);
		assert.equal(text.split(other).length - 1, 12);
		const bounds = execFileSync('pdftotext', ['-bbox', pdfPath, '-']).toString();
		const pageWidth = Number(/<page width="([\d.]+)"/.exec(bounds)?.[1]);
		assert.ok(pageWidth > 0);
		const rightEdges = [...bounds.matchAll(/<word [^>]*xMax="([\d.]+)"/g)].map((m) => Number(m[1]));
		assert.ok(rightEdges.length > 0);
		// The default A4 document has 90pt margins; allow 10pt for normal glyph overhang, never overflowing cells.
		assert.ok(rightEdges.every((x) => x <= pageWidth - 80));
		const out = join(dir, 'unmodified-table-references.docx');
		writeFileSync(
			out,
			await Effect.runPromise(convert({ from: 'markdown', to: 'docx', source }, null))
		);
		const xml = execFileSync('unzip', ['-p', out, 'word/document.xml']).toString();
		assert.ok(xml.includes(id));
		assert.ok(xml.includes(other));
		assert.ok(!xml.includes('\u200b'));
	}
);

parser(
	'plain-text identifiers and timestamps in table cells wrap inside their column',
	async () => {
		const id = '01a15a24-311c-7431-85a2-3f583c558501';
		const at = '2026-10-20T16:20:44.405Z';
		const row = `| SCOPE-09 | ${at} | Synthetic two-speaker QA | ${id} (“automatic recognition”) |`;
		const source = `| Requirement ID | At | Subject | Evidence |\n| --- | --- | --- | --- |\n${Array(6).fill(row).join('\n')}`;
		const filter = new URL('../src/convert.lua', import.meta.url).pathname;
		const typst = execFileSync('pandoc', ['-t', 'typst', `--lua-filter=${filter}`], {
			input: source
		}).toString();
		assert.ok(typst.includes('85a2-#text(spacing: 0pt, " ")3f583c558501'));
		assert.ok(typst.includes('20T16:#text(spacing: 0pt, " ")20:'));
		assert.ok(typst.includes('two-speaker'));
		const pdfPath = join(dir, 'wrapped-plain-identifiers.pdf');
		writeFileSync(
			pdfPath,
			await Effect.runPromise(
				pandoc({ timeoutMs: 30_000, heap: '512m' })({ from: 'markdown', to: 'pdf', source }, null)
			)
		);
		const text = execFileSync('pdftotext', ['-raw', pdfPath, '-']).toString().replace(/\s/g, '');
		assert.equal(text.split(id).length - 1, 6);
		assert.equal(text.split(at).length - 1, 6);
		const bounds = execFileSync('pdftotext', ['-bbox', pdfPath, '-']).toString();
		const pageWidth = Number(/<page width="([\d.]+)"/.exec(bounds)?.[1]);
		const rightEdges = [...bounds.matchAll(/<word [^>]*xMax="([\d.]+)"/g)].map((m) => Number(m[1]));
		assert.ok(rightEdges.length > 0 && rightEdges.every((x) => x <= pageWidth - 80));
	}
);

parser('a table column is as wide as what it holds, whatever its heading dashes say', async () => {
	const source = `| No. | Customer | Orders | Amount (CNY) | Share | October for reference |
|:---:|---|---:|---:|---:|---:|
| 1 | 示例甲工程塑料有限公司 | 22 | 5,466,262.00 | 73.3% | none |
| 2 | 示例乙国际贸易有限公司 | 2 | 1,876,801.63 | 25.2% | 279,600.00 (1 order) |`;
	const pdfPath = join(dir, 'fitted-columns.pdf');
	writeFileSync(
		pdfPath,
		await Effect.runPromise(
			pandoc({ timeoutMs: 30_000, heap: '512m' })({ from: 'markdown', to: 'pdf', source }, null)
		)
	);
	const text = execFileSync('pdftotext', ['-layout', pdfPath, '-']).toString();
	assert.match(text, /示例甲工程塑料/);
	assert.match(text, /示例乙国际贸易/);
	assert.match(text, /Amount \(CNY\)/);
});

parser(
	'a table too wide for the page keeps every amount whole and apart from the next, in smaller text',
	async () => {
		const heading =
			'| 10月排名 | 客户 | 10月订单数 | 10月下单金额（CNY） | 9月下单金额（CNY） | 环比变化 | 9月排名 |';
		const source = `${heading}
|:---:|---|---:|---:|---:|---:|:---:|
| 1 | 示例甲工程塑料实业有限公司 | 11 | 8,312,820.00 | 342,900.00 | **+7,969,920.00（+2,324%）** | 93 |
| 2 | 示例乙国际贸易有限公司 | 27 | 5,567,257.50 | 6,211,932.50 | -644,675.00（-10.4%） | 3 |
| — | **前三合计** | **49** | **19,119,477.50** | **13,894,055.00** | **+5,225,422.50（+37.6%）** | — |`;
		const pdfPath = join(dir, 'too-wide.pdf');
		writeFileSync(
			pdfPath,
			await Effect.runPromise(
				pandoc({ timeoutMs: 30_000, heap: '512m' })({ from: 'markdown', to: 'pdf', source }, null)
			)
		);
		const text = execFileSync('pdftotext', ['-layout', pdfPath, '-']).toString();
		assert.match(text, /49\s+19,119,477\.50\s+13,894,055\.00\s+\+5,225,422\.50\s/);
		assert.match(text, /\+7,969,920\.00\s/);
		assert.match(text, /644,675\.00\s/);
		assert.match(text, /（[-−]10\.4%）/);
		assert.match(text, /10\s?月排名/);
	}
);

parser('a table that fits the page is left to its contents', async () => {
	const source = `| No. | Item | Qty |
|---|---|---:|
| 1 | Resin A | 2 MT |`;
	const typst = execFileSync(
		'pandoc',
		[
			'-f',
			'markdown',
			'-t',
			'typst',
			`--lua-filter=${join(import.meta.dirname, '../src/convert.lua')}`
		],
		{
			input: source
		}
	).toString();
	assert.match(typst, /columns: 3,/);
	assert.doesNotMatch(typst, /text\(size/);
});

test('a PDF read from disk stays by its hash: a page of it needs no second upload, and a wrong hash is refused', async () => {
	const body = new TextEncoder().encode('%PDF stand-in'),
		sha256 = createHash('sha256').update(body).digest('hex'),
		read: string[] = [];
	const { call, watch } = await start({
		convert: echo,
		ingest: (job) =>
			Effect.sync(() => {
				read.push(readFileSync(job.path, 'utf8'));
				writeFileSync(job.out, '{}');
			})
	});
	const page = (options: object, hash: string, sent: BodyInit) =>
		call(
			`/v1/ingest/raw?name=a.pdf&mime=application/pdf&options=${encodeURIComponent(JSON.stringify(options))}&sha256=${hash}`,
			{
				method: 'POST',
				body: sent
			}
		);
	assert.equal((await call(`/v1/kept/${sha256}`)).status, 404);
	assert.equal((await page({ page: 1 }, 'b'.repeat(64), body)).status, 400);
	await watch(job(await (await page({ pictures: false }, sha256, body)).json()).id);
	assert.equal((await call(`/v1/kept/${sha256}`)).status, 200);
	assert.equal((await call(`/v1/kept/${sha256}`, { key: 'k2' })).status, 404);
	await watch(job(await (await page({ page: 1 }, sha256, '')).json()).id);
	assert.deepEqual(read, ['%PDF stand-in', '%PDF stand-in']);
});

test('a password rides its header to the job, never the URL', async () => {
	const seen: (string | undefined)[] = [];
	const { call, watch } = await start({
		convert: echo,
		ingest: (job) =>
			Effect.sync(() => {
				seen.push(job.options?.password);
				writeFileSync(job.out, '{}');
			})
	});
	const posted = await call('/v1/ingest/raw?name=a.xlsx&mime=application/vnd.ms-excel', {
		method: 'POST',
		body: 'x',
		headers: { 'x-ingest-password': Buffer.from('pâss wörd 中').toString('base64') }
	});
	await watch(job(await posted.json()).id);
	assert.deepEqual(seen, ['pâss wörd 中']);
});

test('a burst from one tenant queues behind itself, and its interactive work goes first', () => {
	const q = openQueue(join(dir, `db-${n++}.db`));
	const job = (lane: string, priority = 1) =>
		q.submit('o', 'ingest', '{}', null, lane, priority).id;
	const bulk = [job('a'), job('a'), job('a')],
		other = job('b'),
		page = job('a', 0);
	const claim = () => q.claim('w', 60_000)?.id;
	assert.equal(claim(), page, "a page looked at, ahead of its tenant's bulk");
	assert.equal(claim(), other, 'another tenant, ahead of the tenant already running');
	assert.deepEqual([claim(), claim(), claim()], bulk, 'the rest in order');
	assert.equal(claim(), undefined);
	q.close();
});

test('invalid ingest/raw options JSON or schema answers 400', async () => {
	const { call } = await start({ convert: echo });
	const badJson = await call('/v1/ingest/raw?name=a.txt&mime=text/plain&options=%7Bnot-json', {
		method: 'POST',
		body: 'x'
	});
	assert.equal(badJson.status, 400);
	const badSchema = await call(
		`/v1/ingest/raw?name=a.txt&mime=text/plain&options=${encodeURIComponent(JSON.stringify({ page: 'nope' }))}`,
		{
			method: 'POST',
			body: 'x'
		}
	);
	assert.equal(badSchema.status, 400);
});

test('queue scrubs request payloads on finish and terminal recovery, keeping them for retries', () => {
	const dbPath = join(dir, `scrub-${n++}.db`);
	let now = 0;
	const q = openQueue(dbPath, 2, () => now);
	onTestFinished(() => q.close());
	const secret = JSON.stringify({ op: 'ingest', options: { password: 'top-secret-password' } });
	const okJob = q.submit('o', 'ingest', secret, null);
	const failJob = q.submit('o', 'ingest', secret, null);
	const crashJob = q.submit('o', 'ingest', secret, new Uint8Array([1, 2, 3]));

	assert.equal(q.claim('w1', 100)?.id, okJob.id);
	q.finish(okJob.id, 'w1', { mime: 'application/json' }, 10);

	assert.equal(q.claim('w1', 100)?.id, failJob.id);
	q.finish(failJob.id, 'w1', { error: 'bad file' }, 5);

	// First crash requeues and preserves the request for the retry.
	assert.equal(q.claim('w1', 100)?.id, crashJob.id);
	now += 101;
	q.recover();
	const retry = q.claim('w2', 100);
	assert.equal(retry?.id, crashJob.id);
	assert.equal(retry?.request, secret);

	// Second crash reaches maxAttempts -> terminal failure scrubs request and reference.
	now += 101;
	q.recover();

	const inspect = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = (id: string) => ({
			...inspect.prepare('SELECT state, request, reference FROM job WHERE id = ?').get(id)
		});
		assert.deepEqual(row(okJob.id), { state: 'succeeded', request: '', reference: null });
		assert.deepEqual(row(failJob.id), { state: 'failed', request: '', reference: null });
		assert.deepEqual(row(crashJob.id), { state: 'failed', request: '', reference: null });
	} finally {
		inspect.close();
	}
});

test('raw streaming uploads enforce maxIngestBytes with 413 and unlink partial spool files', async () => {
	const storage = mkdtempSync(join(dir, 'raw-cap-'));
	const { url, call } = await start({
		database: join(storage, 'jobs.db'),
		convert: echo,
		maxIngestBytes: 64
	});
	const big = 'x'.repeat(256);
	const raw = await call('/v1/ingest/raw?name=a.txt&mime=text/plain', {
		method: 'POST',
		body: big
	});
	assert.equal(raw.status, 413);
	const sha256 = createHash('sha256').update(big).digest('hex');
	const kept = await call(`/v1/kept/${sha256}`, { method: 'PUT', body: big });
	assert.equal(kept.status, 413);
	const wrongHash = await call(`/v1/kept/${'a'.repeat(64)}`, { method: 'PUT', body: 'small' });
	assert.equal(wrongHash.status, 400);
	// Aborting mid-stream must also unlink the partial spool file.
	const aborted = httpRequest(`${url}/v1/ingest/raw?name=a.txt&mime=text/plain`, {
		method: 'POST',
		headers: { authorization: 'Bearer k1', 'content-length': '48' }
	});
	aborted.on('error', () => {});
	aborted.write('partial-body');
	await vi.waitFor(() => assert.equal(readdirSync(join(storage, 'spool')).length, 1));
	aborted.destroy();
	await vi.waitFor(() => assert.deepEqual(readdirSync(join(storage, 'spool')), []));
});

test('JSON /v1/jobs and /v1/ingest cap bodies at maxBytes while /v1/ingest/raw allows maxIngestBytes', async () => {
	const { call } = await start({
		convert: echo,
		ingest: (j) => Effect.sync(() => writeFileSync(j.out, '{}')),
		maxBytes: 128,
		maxIngestBytes: 1024 * 1024
	});
	const bigJson = JSON.stringify({
		op: 'ingest',
		name: 'a.txt',
		mime: 'text/plain',
		bytes: 'A'.repeat(256)
	});
	assert.equal((await call('/v1/jobs', { method: 'POST', body: bigJson })).status, 413);
	assert.equal((await call('/v1/ingest', { method: 'POST', body: bigJson })).status, 413);
	const raw = await call('/v1/ingest/raw?name=a.txt&mime=text/plain', {
		method: 'POST',
		body: 'x'.repeat(256)
	});
	assert.equal(raw.status, 202);
});

test('POST /v1/ingest/raw caps non-fromDisk formats at maxMemoryIngestBytes while allowing fromDisk formats up to maxIngestBytes', async () => {
	const { call } = await start({
		convert: echo,
		ingest: (j) => Effect.sync(() => writeFileSync(j.out, '{}')),
		maxIngestBytes: 1024,
		maxMemoryIngestBytes: 64
	});
	const body = 'x'.repeat(128);
	assert.equal(
		(await call('/v1/ingest/raw?name=notes.txt&mime=text/plain', { method: 'POST', body })).status,
		413
	);
	assert.equal(
		(await call('/v1/ingest/raw?name=data.csv&mime=text/csv', { method: 'POST', body })).status,
		413
	);
	assert.equal(
		(await call('/v1/ingest/raw?name=doc.pdf&mime=application/pdf', { method: 'POST', body }))
			.status,
		202
	);
});

test('sweepSpool ignores concurrent ENOENT from multi-replica unspooling and still sweeps remaining stale files', () => {
	const removed: string[] = [];
	const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
	const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
	sweepSpool(
		'/spool',
		1000,
		() => ['gone', 'stale', 'fresh'],
		(file) => {
			if (file.endsWith('gone')) throw enoent;
			return { mtimeMs: file.endsWith('stale') ? 500 : 1500 };
		},
		(file) => removed.push(file)
	);
	assert.deepEqual(removed, ['/spool/stale']);
	assert.throws(
		() =>
			sweepSpool(
				'/spool',
				1000,
				() => ['denied'],
				() => {
					throw eacces;
				}
			),
		/EACCES/
	);
});

test('POST /v1/ingest/raw refreshes a kept spool file mtime before enqueuing', async () => {
	const storage = mkdtempSync(join(dir, 'kept-touch-'));
	const payload = new TextEncoder().encode('%PDF kept-touch');
	const sha256 = createHash('sha256').update(payload).digest('hex');
	const { call, watch } = await start({
		database: join(storage, 'jobs.db'),
		convert: echo,
		ingest: (j) => Effect.sync(() => writeFileSync(j.out, '{}'))
	});
	const first = await call(`/v1/ingest/raw?name=a.pdf&mime=application/pdf&sha256=${sha256}`, {
		method: 'POST',
		body: payload
	});
	await watch(job(await first.json()).id);
	const spoolDir = join(storage, 'spool');
	const [keptName] = readdirSync(spoolDir);
	assert.ok(keptName !== undefined);
	const keptFile = join(spoolDir, keptName);
	const stale = new Date(Date.now() - 2 * 3_600_000);
	utimesSync(keptFile, stale, stale);
	const second = await call(`/v1/ingest/raw?name=a.pdf&mime=application/pdf&sha256=${sha256}`, {
		method: 'POST',
		body: ''
	});
	assert.equal(second.status, 202);
	assert.ok(statSync(keptFile).mtimeMs > stale.getTime() + 60_000);
	await watch(job(await second.json()).id);
});

parser(
	'a read past its wall is killed alone: its job fails, and the server answers on',
	async () => {
		const fifo = join(dir, `hung-${n++}`);
		execFileSync('mkfifo', [fifo]);
		const hung = await Effect.runPromise(
			Effect.flip(
				spawned(1500)({
					name: 'a.txt',
					mime: 'text/plain',
					path: fifo,
					out: join(dir, `out-${n++}`)
				})
			)
		);
		assert.match(hung.message, /longer than 2 s/);
	}
);
