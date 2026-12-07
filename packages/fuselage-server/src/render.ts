// fuselage-server's `RenderPort` (`ctx.convert.record`): headless Chromium printing the shell's print route. One browser,
// launched on first use (or the one at a CDP endpoint), and a fresh context per print, so no print keeps cookies or
// storage. The render grant goes only to the workspace's own origin.
import { Effect, Exit, FiberSet, Option, Ref, Scope, Semaphore } from 'effect';
import { chromium, type Browser } from 'playwright';
import type { RenderPort } from '@norbital-ai/host-api';

export const chromium_render = Effect.fn('server.chromium_render')(function* (
	public_url: string,
	cdp: string | null
) {
	const origin = new URL(public_url).origin;
	// Acquire the browser child scope before FiberSet so LIFO teardown cancels active prints before browser.close().
	const browserScope = yield* Effect.acquireRelease(Scope.make(), (s) => Scope.close(s, Exit.void));
	const runtime = yield* FiberSet.makeRuntimePromise();
	const slot = yield* Ref.make<Option.Option<Browser>>(Option.none());
	const lock = Semaphore.makeUnsafe(1);

	const open = lock.withPermit(
		Effect.gen(function* () {
			const existing = yield* Ref.get(slot);
			if (Option.isSome(existing)) return existing.value;
			const launched = yield* Effect.acquireRelease(
				Effect.tryPromise(() => (cdp === null ? chromium.launch() : chromium.connectOverCDP(cdp))),
				(browser) =>
					Effect.tryPromise(() => browser.close()).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore
					)
			).pipe(Effect.provideService(Scope.Scope, browserScope));
			yield* Ref.set(slot, Option.some(launched));
			return launched;
		})
	);

	const port: RenderPort = {
		pdf: ({ path, authorization }, signal) =>
			runtime(
				Effect.scoped(
					Effect.gen(function* () {
						const browser = yield* open;
						const context = yield* Effect.acquireRelease(
							Effect.tryPromise(() => browser.newContext()),
							(ctx) =>
								Effect.tryPromise(() => ctx.close()).pipe(
									Effect.tapCause(Effect.logWarning),
									Effect.ignore
								)
						);
						return yield* Effect.tryPromise(async () => {
							await context.route('**/*', (route) =>
								new URL(route.request().url()).origin === origin
									? route.continue({ headers: { ...route.request().headers(), authorization } })
									: route.continue()
							);
							const page = await context.newPage();
							await page.emulateMedia({ media: 'print' });
							await page.goto(`${public_url}${path}`);
							// the shell marks the print `ready` once the record's reads settle, `failed` when it cannot show it
							const state = await page.waitForFunction(
								'document.documentElement.dataset.fuselagePrint',
								undefined,
								{ timeout: 0 }
							);
							if (String(await state.jsonValue()) !== 'ready')
								throw new Error('the record could not be shown for printing');
							return new Uint8Array(
								await page.pdf({ preferCSSPageSize: true, printBackground: true })
							);
						});
					})
				),
				{ signal }
			)
	};
	return port;
});
