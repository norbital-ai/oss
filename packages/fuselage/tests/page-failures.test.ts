// @vitest-environment happy-dom
// What fails in an open page's script reaches the workspace once in its own words; the network's and the server's do not.
import { expect, it } from '@effect/vitest';
import type { Route } from '../src/shell/nav.ts';
import { page_failures } from '../src/shell/page-failures.ts';

const PAGE: Route = {
	kind: 'page',
	app: 'orders',
	page: 'list',
	record: { model: 'orders', id: '1' }
};
const opened = (page: () => Route | null) => {
	const told: unknown[] = [];
	const failures = page_failures(page, async (_url, init) => {
		told.push(JSON.parse(String(init?.body)));
		return new Response();
	});
	return { told, failures };
};
const thrown = (error: unknown) => window.dispatchEvent(new ErrorEvent('error', { error }));

it('tells a thrown error and a failed render once each, by the page’s pattern', () => {
	const { told, failures } = opened(() => PAGE);
	thrown(new URIError('URI malformed'));
	thrown(new URIError('URI malformed'));
	failures.failed(new TypeError('no rows'));
	failures.close();
	thrown(new Error('after it closed'));
	expect(told).toEqual([
		{ route: '/app/orders/list', message: 'URIError: URI malformed' },
		{ route: '/app/orders/list', message: 'TypeError: no rows' }
	]);
});

it('leaves out what no page’s script caused, and what fails off a page', () => {
	let page: Route | null = PAGE;
	const { told, failures } = opened(() => page);
	for (const error of [
		undefined,
		'a string',
		new TypeError('Failed to fetch'),
		new DOMException('The operation was aborted.', 'AbortError'),
		Object.assign(new Error('Taken.'), { _tag: 'ActRefused' })
	])
		thrown(error);
	page = { kind: 'personal', route: { kind: 'approvals', sub: { kind: 'ongoing' } } };
	thrown(new Error('the shell’s own'));
	page = null;
	thrown(new Error('a preview’s'));
	failures.close();
	expect(told).toEqual([]);
});
