import { Effect, Semaphore } from 'effect';
import { ConversionFailed, type Converter, type Request } from './convert.ts';
import { SpentCpu } from './process.ts';

const ORIGIN = 'http://print.invalid/';
const POLICY =
	"default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** Print the supplied layout without scripts, external resources, or access to the host filesystem. */
export function layoutPdf({
	executable,
	timeoutMs
}: {
	executable: string;
	timeoutMs: number;
}): Converter {
	const lane = Semaphore.makeUnsafe(1);
	const failed = () => new ConversionFailed({ message: 'The layout PDF could not be rendered.' });
	const logFailure = (stage: string) => (cause: unknown) =>
		Effect.logWarning(`layoutPdf ${stage} failed`, cause).pipe(
			Effect.andThen(Effect.fail(failed()))
		);
	const render = Effect.fn('Convert.layoutPdf')(function* (request: Request) {
		if (request.from !== 'layout-html' || request.to !== 'pdf')
			return yield* new ConversionFailed({ message: 'Layout HTML requires PDF.' });
		const spent = yield* SpentCpu;
		return yield* Effect.acquireUseRelease(
			Effect.tryPromise({
				try: async () => {
					const { chromium } = await import('playwright-core');
					return chromium.launch({
						executablePath: executable,
						chromiumSandbox: true,
						args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
						timeout: timeoutMs,
						env: Object.fromEntries(
							['PATH', 'HOME', 'TMPDIR', 'LANG'].map((key) => [key, process.env[key]])
						)
					});
				},
				catch: (cause) => cause
			}).pipe(Effect.catch(logFailure('launch'))),
			(browser) =>
				Effect.tryPromise({
					try: async () => {
						const context = await browser.newContext({
							javaScriptEnabled: false,
							serviceWorkers: 'block',
							offline: true,
							acceptDownloads: false
						});
						let served = false;
						await context.route('**/*', (route) => {
							if (
								served ||
								route.request().url() !== ORIGIN ||
								!route.request().isNavigationRequest()
							)
								return route.abort('blockedbyclient');
							served = true;
							return route.fulfill({
								contentType: 'text/html; charset=utf-8',
								headers: { 'content-security-policy': POLICY },
								body: request.source
							});
						});
						const page = await context.newPage();
						page.setDefaultTimeout(timeoutMs);
						await page.goto(ORIGIN, { waitUntil: 'load' });
						// a string: the compiled program keeps no function source for Playwright to send
						await page.evaluate('document.fonts.ready.then(() => undefined)');
						return new Uint8Array(
							await page.pdf({
								format: request.page ?? 'A4',
								printBackground: true,
								landscape: request.landscape ?? false,
								margin: { top: '0', right: '0', bottom: '0', left: '0' }
							})
						);
					},
					catch: (cause) => cause
				}).pipe(Effect.catch(logFailure('render'))),
			(browser) =>
				Effect.tryPromise({
					try: async () => {
						// this browser is this conversion's alone: all its processes are its CPU
						const session = await browser.newBrowserCDPSession();
						const { processInfo } = await session.send('SystemInfo.getProcessInfo');
						spent(processInfo.reduce((sum, { cpuTime }) => sum + cpuTime * 1000, 0));
					},
					catch: (cause) => cause
				}).pipe(
					Effect.timeout('2 seconds'),
					Effect.catch((cause) =>
						Effect.logWarning("a layout's CPU could not be read; it goes unbilled", cause)
					),
					Effect.andThen(
						Effect.tryPromise({ try: () => browser.close(), catch: (cause) => cause })
					),
					Effect.tapCause(Effect.logWarning),
					Effect.ignore
				)
		).pipe(
			Effect.timeoutOrElse({
				duration: timeoutMs,
				orElse: () =>
					Effect.logWarning(`layoutPdf timed out after ${timeoutMs} ms`).pipe(
						Effect.andThen(Effect.fail(failed()))
					)
			})
		);
	});
	return (request) => lane.withPermit(render(request));
}
