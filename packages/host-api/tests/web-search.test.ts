// The query a search sends: the words that fit beside the sites and dates, and what the model is told was left off.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { deepseek_search, format_search_query, SEARCH_QUERY_CHARS } from '../src/node/search.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';

describe('a web search query', () => {
	it('keeps the sites and dates, and leaves off whole words that do not fit', () => {
		const words =
				'employment act minimum annual leave entitlement first year of service part time workers',
			bounds = { sites: ['mom.gov.sg', 'sso.agc.gov.sg'], after: '2025-01-01' };
		expect(format_search_query({ query: 'annual leave', ...bounds })).toEqual({
			words: 'annual leave',
			query: 'annual leave site:mom.gov.sg site:sso.agc.gov.sg after:2025-01-01'
		});
		const cut = format_search_query({ query: words, ...bounds });
		expect(cut.query.length).toBeLessThanOrEqual(SEARCH_QUERY_CHARS);
		expect(cut.query).toBe(`${cut.words} site:mom.gov.sg site:sso.agc.gov.sg after:2025-01-01`);
		expect(words.startsWith(`${cut.words} `)).toBe(true);
	});
	it('leaves off a quoted phrase whole, and cuts a query of one long word', () => {
		const phrase = 'late payment interest rate of commercial contracts between two undertakings';
		expect(format_search_query({ query: `directive "${phrase}" ${'x'.repeat(60)}` }).words).toBe(
			`directive "${phrase}"`
		);
		expect(format_search_query({ query: `${'directive '.repeat(6)}"${phrase}"` }).words).toBe(
			'directive '.repeat(6).trim()
		);
		expect(format_search_query({ query: 'q'.repeat(200) }).query).toBe(
			'q'.repeat(SEARCH_QUERY_CHARS)
		);
	});
	it.live('says which words it searched, and refuses sites that leave room for none', () =>
		Effect.gen(function* () {
			const asked: string[] = [];
			const server = yield* Effect.acquireRelease(
				Effect.promise(async () => {
					const server = createServer(async (request, response) => {
						let body = '';
						for await (const part of request) body += part;
						asked.push(JSON.parse(body).query);
						response.setHeader('content-type', 'application/json').end('{"results":[]}');
					}).listen(0, '127.0.0.1');
					await once(server, 'listening');
					return server;
				}),
				(server) => Effect.sync(() => server.close())
			);
			const address = server.address();
			if (address === null || typeof address === 'string') throw new Error('no port');
			const search = deepseek_search({
				credential: 'k',
				endpoint: `http://127.0.0.1:${address.port}/`
			});
			expect(yield* search({ query: 'short' })).toEqual({ results: [] });
			const long = 'word '.repeat(40).trim();
			const { searched } = yield* search({ query: long, sites: ['gov.sg'] });
			expect(asked).toEqual(['short', `${searched} site:gov.sg`]);
			const sites = Array.from({ length: 12 }, (_, i) => `site-${i}.gov.sg`);
			expect(yield* Effect.flip(search({ query: 'x', sites }))).toMatchObject({
				message: expect.stringContaining('name fewer sites')
			});
		})
	);
});
