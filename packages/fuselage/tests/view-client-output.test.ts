// A model view (a board's lanes, a model table, a map) reads the caller's view query, as `query` and `aggregate` do:
// a member who holds only a named query reads that one, never the `default` it does not hold.
import { Effect, Schema } from 'effect';
import { expect, it } from '@effect/vitest';
import { HttpClient, HttpClientResponse, type HttpClientRequest } from 'effect/http';
import { create_fuselage } from '../src/page/fuselage.ts';
import { view_client } from '../src/page/view-client.ts';

const QBody = Schema.Struct({ reads: Schema.Array(Schema.Unknown) });

it.effect('a model view reads the query the catalog gives the caller', () =>
	Effect.gen(function* () {
		const sent: HttpClientRequest.HttpClientRequest[] = [];
		const http_client = HttpClient.make((request) => {
			sent.push(request);
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					Response.json({
						answers: [{ customers: { rows: [{ id: 'c1', name: 'Acme' }], next: null, total: 1 } }]
					})
				)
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
		const view = view_client(
			fuselage,
			{
				models: {
					customers: {
						fields: { id: { kind: 'text' }, name: { kind: 'text' } },
						always: [],
						heavy: []
					}
				},
				queries: { customers: { directory: { customers: { model: 'customers', fields: 'all' } } } }
			},
			{ customers: { label: ['name'], fields: { name: { kind: 'text' } }, query: 'directory' } }
		);
		const answer = yield* view.model_query('customers', { customers: { limit: 1 } }, 'list');
		expect(answer['customers']?.rows).toEqual([{ id: 'c1', name: 'Acme' }]);
		const body = sent[0]?.body;
		if (body?._tag !== 'Uint8Array') throw new Error('expected a JSON read body');
		const reads = Schema.decodeUnknownSync(QBody)(
			JSON.parse(new TextDecoder().decode(body.body))
		).reads;
		expect(reads[0]).toMatchObject({ m: 'view', a: [{ customers: { query: 'directory' } }] });
	})
);
