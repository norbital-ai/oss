/// <reference types="@vitest/browser-playwright" />
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserCommandContext } from 'vitest/node';

const guards = new WeakMap<BrowserCommandContext['context'], { file: string }>();

/** Installed before test modules run. The browser may reach only the Vitest server that opened its page. */
export async function guardBrowser({ context, page, testPath }: BrowserCommandContext) {
	const run = process.env.NORBITAL_TEST_RUN;
	if (!run) throw new Error('Start browser tests with the offline test launcher.');
	const file = testPath ?? 'browser worker';
	const active = guards.get(context);
	if (active) {
		active.file = file;
		return;
	}
	const owner = { file };
	const origin = new URL(page.url());
	const socket = new URL(origin);
	socket.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
	const record = (address: string) => {
		const target = new URL(address);
		appendFileSync(
			process.env.REALM_TEST_REACHED ?? join(run, 'attempts'),
			`Blocked browser request to ${target.origin} (${owner.file})\n`
		);
	};
	await context.route(
		(url) =>
			(url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== origin.origin,
		(route) => {
			record(route.request().url());
			return route.abort('blockedbyclient');
		}
	);
	await context.routeWebSocket(
		(url) => url.origin !== socket.origin,
		(ws) => {
			record(ws.url());
			return ws.close();
		}
	);
	guards.set(context, owner);
}
