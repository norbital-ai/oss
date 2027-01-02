// What a redirect does to a request, over real sockets: an HTTP server of this run answers, and what it received next is
// the proof. The whole table of methods by status is the kernel's (`net.redirects.verify.tla.ts`).
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { download_media } from '../src/node/download.ts';
import { public_fetch } from '../src/node/net.ts';

type Received = Readonly<{
	method: string | undefined;
	path: string | undefined;
	type: string | undefined;
	body: string;
}>;

/** A server whose `/<status>` answers that status with a body and sends on to `location`; anything else is a page. */
const serve = (location: string) =>
	Effect.gen(function* () {
		const received: Received[] = [];
		const server = yield* Effect.acquireRelease(
			Effect.sync(() =>
				createServer(async (request, response) => {
					received.push({
						method: request.method,
						path: request.url,
						type: request.headers['content-type'],
						body: (await buffer(request)).toString()
					});
					const status = Number(request.url?.slice(1));
					if (Number.isInteger(status)) response.writeHead(status, { location }).end('choices');
					else response.writeHead(200).end('reached');
				})
			),
			(server) =>
				Effect.sync(() => {
					server.close();
				})
		);
		server.listen(0, '127.0.0.1');
		yield* Effect.promise(() => once(server, 'listening'));
		const address = server.address();
		if (address === null || typeof address === 'string') throw new Error('no port');
		const send = public_fetch(Effect.runPromise, { reach: 'public_or_loopback' });
		const origin = `http://127.0.0.1:${address.port}`;
		return {
			received,
			origin,
			send: (path: string, init?: RequestInit) =>
				Effect.promise(() => send(`${origin}${path}`, init))
		};
	});

describe('a redirected request', () => {
	const put = { method: 'PUT', body: '{"n":1}', headers: { 'content-type': 'application/json' } };
	it.live('a 302 sends a PUT on with its body, a 303 sends it on as a GET without one', () =>
		Effect.gen(function* () {
			const { received, send } = yield* serve('/done');
			yield* send('/302', put);
			yield* send('/303', put);
			const written = { method: 'PUT', type: 'application/json', body: '{"n":1}' };
			expect(received).toEqual([
				{ ...written, path: '/302' },
				{ ...written, path: '/done' },
				{ ...written, path: '/303' },
				{ method: 'GET', path: '/done', type: undefined, body: '' }
			]);
		})
	);
	it.live('a HEAD stays a HEAD', () =>
		Effect.gen(function* () {
			const { received, send } = yield* serve('/done');
			yield* send('/302', { method: 'HEAD' });
			yield* send('/303', { method: 'HEAD' });
			expect(received.map(({ method, path }) => `${method} ${path}`)).toEqual([
				'HEAD /302',
				'HEAD /done',
				'HEAD /303',
				'HEAD /done'
			]);
		})
	);
	it.live.each(['/done', 'http://['])(
		'a 304 or a 300 that names the location %s is the answer itself',
		(location) =>
			Effect.gen(function* () {
				const { received, send } = yield* serve(location);
				const unchanged = yield* send('/304');
				expect([unchanged.status, yield* Effect.promise(() => unchanged.text())]).toEqual([
					304,
					''
				]);
				const choices = yield* send('/300');
				expect([choices.status, yield* Effect.promise(() => choices.text())]).toEqual([
					300,
					'choices'
				]);
				expect(received.map(({ path }) => path)).toEqual(['/304', '/300']);
			})
	);
});

describe('a redirected download', () => {
	const sink = {
		begin: () => Effect.succeed(null),
		part: () => Effect.void,
		complete: () => Effect.succeed('key'),
		abort: () => Effect.void
	};
	it.live.each([300, 304])('a %i is no file, whatever location it names', (status) =>
		Effect.gen(function* () {
			const { received, origin } = yield* serve('/rates.csv');
			const download = (path: string) =>
				download_media(`${origin}${path}`, sink, { allow_loopback: true });
			expect(yield* Effect.flip(download(`/${status}`))).toMatchObject({
				kind: 'upstream',
				status
			});
			expect(yield* download('/302')).toMatchObject({ name: 'rates.csv', mime: 'text/csv' });
			expect(received.map(({ path }) => path)).toEqual([`/${status}`, '/302', '/rates.csv']);
		})
	);
});
