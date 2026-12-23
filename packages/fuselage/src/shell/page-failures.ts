// What fails in the script of a workspace's page, for the workspace's log (`page.failed`): the page's route pattern and
// the error's own words, once each while the tab is open.
import { based, SHELL, type Route } from './nav.ts';
import { route_pattern } from './page-views.ts';

const MOST = 20;
/** A file or a request the network lost, which no page's script caused. */
const NETWORK = /\bfetch\b|load failed|networkerror|module script/i;

/** The words of an error a page's own script threw; `null`: a call the server already answered, or no script's doing. */
const words = (error: unknown): string | null =>
	!(error instanceof Error) ||
	'_tag' in error ||
	error.name === 'AbortError' ||
	NETWORK.test(error.message)
		? null
		: `${error.name}: ${error.message}`.slice(0, 500);

/** Tells the workspace what fails while `open` answers a page: scripts by themselves, a render through `failed`. */
export function page_failures(
	open: () => Route | null,
	f: typeof fetch = (input, init) => fetch(input, init)
) {
	const told = new Set<string>();
	const failed = (error: unknown): void => {
		const page = open(),
			message = words(error);
		if ((page?.kind !== 'page' && page?.kind !== 'kiosk') || message === null) return;
		const body = JSON.stringify({ route: route_pattern(page), message });
		if (told.has(body) || told.size === MOST) return;
		told.add(body);
		// a lost report is not retried: what still fails is told again by the next tab
		void f(based(`${SHELL}/page-failure`), {
			method: 'POST',
			keepalive: true,
			credentials: 'same-origin',
			headers: { 'content-type': 'application/json' },
			body
		}).catch((cause: unknown) => console.debug('[fuselage] A page failure was not told:', cause));
	};
	const thrown = (event: ErrorEvent) => failed(event.error);
	const rejected = (event: PromiseRejectionEvent) => failed(event.reason);
	window.addEventListener('error', thrown);
	window.addEventListener('unhandledrejection', rejected);
	return {
		failed,
		close(): void {
			window.removeEventListener('error', thrown);
			window.removeEventListener('unhandledrejection', rejected);
		}
	};
}
