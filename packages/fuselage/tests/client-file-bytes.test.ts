import { Deferred, Effect, Fiber } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from '@effect/vitest';
import { create_fuselage } from '../src/page/fuselage.ts';
import { ReadFailed } from '../src/decl/errors.ts';
import { TransportFailed } from '../src/decl/errors/browser.ts';

it.effect(
	'file_bytes fetches raw bytes, forwards preview query param, and maps typed failures',
	() =>
		Effect.gen(function* () {
			const urls: string[] = [];
			const payload = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
			const http_client = HttpClient.make((request) => {
				urls.push(request.url);
				if (request.url.includes('/f_ok')) {
					return Effect.succeed(
						HttpClientResponse.fromWeb(
							request,
							new Response(payload, { status: 200, headers: { 'content-type': 'application/pdf' } })
						)
					);
				}
				if (request.url.includes('/f_missing')) {
					return Effect.succeed(
						HttpClientResponse.fromWeb(
							request,
							Response.json(
								{ error: { code: 'not_found', message: 'File missing.' } },
								{ status: 404 }
							)
						)
					);
				}
				if (request.url.includes('/f_forbidden')) {
					return Effect.succeed(
						HttpClientResponse.fromWeb(request, new Response('denied', { status: 403 }))
					);
				}
				return Effect.succeed(
					HttpClientResponse.fromWeb(request, new Response('server error', { status: 500 }))
				);
			});

			const fuselage = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				http_client
			});

			const bytes = yield* fuselage.file_bytes({ id: 'f_ok' });
			expect(bytes).toEqual(payload);

			const previewBytes = yield* fuselage.file_bytes({ id: 'f_ok' }, { preview: 512 });
			expect(previewBytes).toEqual(payload);
			expect(urls[0]).toBe('https://workspace.test/__fuselage/files/f_ok');
			expect(urls[1]).toBe('https://workspace.test/__fuselage/files/f_ok?preview=512');

			const missing = yield* Effect.result(fuselage.file_bytes({ id: 'f_missing' }));
			expect(missing._tag).toBe('Failure');
			if (missing._tag === 'Failure') {
				expect(missing.failure).toBeInstanceOf(ReadFailed);
				expect(missing.failure).toMatchObject({ code: 'not_found' });
			}

			const forbidden = yield* Effect.result(fuselage.file_bytes({ id: 'f_forbidden' }));
			expect(forbidden._tag).toBe('Failure');
			if (forbidden._tag === 'Failure') {
				expect(forbidden.failure).toBeInstanceOf(ReadFailed);
			}

			const serverErr = yield* Effect.result(fuselage.file_bytes({ id: 'f_500' }));
			expect(serverErr._tag).toBe('Failure');
			if (serverErr._tag === 'Failure') {
				expect(serverErr.failure).toBeInstanceOf(TransportFailed);
				if (serverErr.failure instanceof TransportFailed) {
					expect(serverErr.failure.status).toBe(500);
				}
			}
		})
);

it.live('file_bytes cancels cleanly via AbortSignal when the calling fiber is interrupted', () =>
	Effect.gen(function* () {
		const started = yield* Deferred.make<void>();
		let aborted = false;
		const fuselage = yield* create_fuselage({
			operation_outputs: { automations: {} },
			actor: null,
			policies: [],
			locale: 'en',
			base: 'https://workspace.test',
			fetch: (_input, init) =>
				new Promise((_resolve, reject) => {
					Effect.runSync(Deferred.succeed(started, undefined));
					init?.signal?.addEventListener('abort', () => {
						aborted = true;
						reject(new DOMException('Aborted', 'AbortError'));
					});
				})
		});

		const fiber = yield* fuselage.file_bytes({ id: 'f_slow' }).pipe(Effect.forkScoped);
		yield* Deferred.await(started);
		yield* Fiber.interrupt(fiber);
		expect(aborted).toBe(true);
	})
);
