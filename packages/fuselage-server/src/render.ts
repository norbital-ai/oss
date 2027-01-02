// fuselage-server's `RenderPort` (`ctx.convert.record`): headless Chromium printing the shell's print route. One browser,
// launched on first use (or the one at a CDP endpoint), and a fresh context per print, so no print keeps cookies or
// storage. The render grant goes only to the workspace's own origin.
import { Deferred, Effect, Exit, FiberSet, Ref, Scope } from 'effect';
import { chromium, type Browser } from 'playwright';
import type { RenderPort } from '@norbital-ai/host-api';
import { ask, ended, type Slot } from './render.kernel.ts';

export const chromium_render = Effect.fn('server.chromium_render')(function* (
	public_url: string,
	cdp: string | null
) {
	const base = new URL(public_url);
	const basePrefix = base.pathname.replace(/\/+$/, '');
	// Acquire the browser child scope before FiberSet so LIFO teardown cancels active prints before browser.close().
	const browserScope = yield* Effect.acquireRelease(Scope.make(), (s) => Scope.close(s, Exit.void));
	const runtime = yield* FiberSet.makeRuntimePromise();
	const slot = yield* Ref.make<Slot<Browser, Deferred.Deferred<void>>>(ended<Browser>(null));

	const launch = Effect.acquireRelease(
		Effect.tryPromise(() => (cdp === null ? chromium.launch() : chromium.connectOverCDP(cdp))),
		(browser) =>
			Effect.tryPromise(() => browser.close()).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.ignore
			)
	).pipe(Effect.provideService(Scope.Scope, browserScope));
	// Uninterruptible but for the wait: a print called off while it starts the browser leaves it in the slot for the next.
	const open = Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			const until = yield* Deferred.make<void>();
			for (;;) {
				const asked = yield* Ref.modify(slot, (now) => {
					const next = ask(now, (browser) => browser.isConnected(), until);
					return [next.asked, next.slot];
				});
				if (asked.do === 'print') return asked.browser;
				if (asked.do === 'start')
					return yield* launch.pipe(
						Effect.onExit((exit) =>
							Ref.set(slot, ended(Exit.isSuccess(exit) ? exit.value : null)).pipe(
								Effect.andThen(Deferred.succeed(until, undefined))
							)
						)
					);
				yield* restore(Deferred.await(asked.until));
			}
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
							await context.route('**/*', (route) => {
								const rawUrl = route.request().url();
								if (
									rawUrl === 'about:blank' ||
									rawUrl.startsWith('about:blank#') ||
									rawUrl.startsWith('data:') ||
									rawUrl.startsWith('blob:')
								)
									return route.continue();
								let reqUrl: URL;
								try {
									reqUrl = new URL(rawUrl);
								} catch {
									return route.abort('blockedbyclient');
								}
								const withinBase =
									basePrefix === '' ||
									reqUrl.pathname === basePrefix ||
									reqUrl.pathname.startsWith(`${basePrefix}/`);
								if (reqUrl.origin === base.origin && withinBase)
									return route.continue({
										headers: { ...route.request().headers(), authorization }
									});
								return route.abort('blockedbyclient');
							});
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
