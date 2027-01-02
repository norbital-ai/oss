// A workspace with as many live pages open as it serves: those open go on, the newest is refused with 503 and a wait, and
// its page waits as told instead of asking again at once.
import { describe, expect, it, vi } from '@effect/vitest';
import { Clock, Context, Deferred, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { compile_authority } from '../src/engine/access/authority.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { LIVE, LiveHubLive } from '../src/engine/live/hub.ts';
import { REFUSED_WAIT_SECONDS } from '../src/engine/live/connections.kernel.ts';
import { Live, Manifest, Reads } from '../src/engine/services.ts';
import { liveStream, type EventSourceLike } from '../src/page/stream.ts';
import { FuselageRoutes } from '../src/protocol/http.ts';
import type { Frame } from '../src/protocol/schema.ts';
import { NoDb } from './support/no-db.ts';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {},
	relationships: {},
	exposures: {},
	policies: {},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const person = Effect.runSync(
	compile_authority(
		manifest,
		{
			actor: {
				kind: 'member',
				id: 'u1',
				email: 'u1@example.com',
				phone: null,
				external: false,
				teams: [],
				team_path: [],
				admin: false,
				party: null
			},
			policies: [],
			admin: false
		},
		'u1'
	)
);
const hub = Effect.map(
	Layer.build(
		LiveHubLive.pipe(
			Layer.provide(
				Layer.mergeAll(
					Layer.succeed(Manifest, manifest),
					Layer.succeed(Reads, { run: () => Effect.succeed([]) }),
					NoDb
				)
			)
		)
	),
	(context) => Context.get(context, Live)
);
/** Opens a page and waits until it is served. */
const page = Effect.fn('Test.page')(function* (live: Live['Service']) {
	const served = yield* Deferred.make<string>();
	const fiber = yield* live.connect(person).pipe(
		Stream.runForEach((frame) =>
			frame.t === 'hello' ? Deferred.succeed(served, frame.conn) : Effect.void
		),
		Effect.forkScoped
	);
	return { id: yield* Deferred.await(served), fiber };
});
const asks = (live: Live['Service']) =>
	Effect.map(
		FuselageRoutes['GET /__fuselage/live']
			.run(HttpServerRequest.fromWeb(new Request('https://w.test/__fuselage/live')), person)
			.pipe(Effect.provideService(Live, live)),
		(response) => HttpServerResponse.toWeb(response)
	);

describe('a workspace that serves as many live pages as it can', () => {
	it.effect(
		'refuses the newest, goes on serving every other, and serves the next once one leaves',
		() =>
			Effect.gen(function* () {
				const live = yield* hub;
				const pages = yield* Effect.forEach(Array.from({ length: LIVE.maxConnections }), () =>
					page(live)
				);
				const refused = yield* asks(live);
				expect(refused.status).toBe(503);
				expect(refused.headers.get('retry-after')).toBe(String(REFUSED_WAIT_SECONDS));
				expect(refused.headers.get('content-type')).not.toContain('event-stream');
				// one told there was room before the last place went: its stream ends, and nobody else's
				const late: Frame[] = [];
				yield* live.connect(person).pipe(Stream.runForEach((f) => Effect.sync(() => late.push(f))));
				expect(late).toEqual([]);
				for (const { id } of pages)
					expect(yield* live.authorityOf(id)).toMatchObject({ _tag: 'Some' });
				const [first] = pages;
				if (first === undefined) return yield* Effect.die('no page was served');
				yield* Fiber.interrupt(first.fiber);
				const admitted = yield* asks(live);
				expect(admitted.status).toBe(200);
				yield* Effect.promise(async () => admitted.body?.cancel());
				expect((yield* page(live)).id).not.toBe(first.id);
			})
	);
});

describe('the page that was refused', () => {
	/** When it opened its stream over ten minutes, against an address answering as `answer` says. */
	const opens = (answer: () => Response) =>
		Effect.gen(function* () {
			const at: number[] = [];
			const asked: string[] = [];
			vi.stubGlobal('fetch', async (url: string) => {
				asked.push(url);
				return answer();
			});
			const clock = yield* Clock.Clock;
			const page = yield* liveStream(() => {
				at.push(clock.currentTimeMillisUnsafe());
				const source: EventSourceLike = {
					url: 'https://w.test/__fuselage/live',
					onmessage: null,
					onerror: null,
					close() {}
				};
				setImmediate(() => source.onerror?.(new Event('error')));
				return source;
			}).pipe(Stream.runDrain, Effect.forkScoped);
			for (let second = 0; second < 600; second++) {
				yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
				yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
				yield* TestClock.adjust('1 second');
			}
			yield* Fiber.interrupt(page);
			return { at, asked, gaps: at.slice(1).map((time, i) => (time - (at[i] ?? 0)) / 1000) };
		}).pipe(Effect.scoped);

	it.effect('asks again no sooner than it was told', () =>
		Effect.gen(function* () {
			const { at, asked, gaps } = yield* opens(
				() => new Response('{}', { status: 503, headers: { 'retry-after': '30' } })
			);
			expect(Math.min(...gaps)).toBeGreaterThanOrEqual(30);
			expect(at.length).toBeGreaterThan(10);
			expect(at.length).toBeLessThanOrEqual(21);
			expect(new Set(asked)).toEqual(new Set(['https://w.test/__fuselage/live']));
			expect(asked.length).toBeLessThanOrEqual(at.length);
		})
	);
	it.effect('backs off as before where nothing says how long', () =>
		Effect.gen(function* () {
			const { gaps } = yield* opens(() => new Response('{}', { status: 502 }));
			expect(gaps[0]).toBeLessThan(2);
			expect(Math.max(...gaps)).toBeLessThanOrEqual(31);
		})
	);
});
