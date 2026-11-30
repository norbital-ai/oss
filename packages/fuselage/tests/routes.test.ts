import { Effect, Schema, SchemaTransformation } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { describe, expect, it } from '@effect/vitest';
import { FuselageRoutes, requestBody } from '../src/protocol/http.ts';
import { ORDER } from '../src/protocol/host.ts';

describe('host route contract', () => {
	it.effect('keeps hooks, shell, integrations, files and Fuselage in the admission order', () =>
		Effect.sync(() => {
			expect(ORDER).toEqual(['hooks', 'shell', 'integrations', 'files', 'fuselage']);
			expect(Object.keys(FuselageRoutes)).toEqual([
				'POST /__fuselage/sync',
				'POST /__fuselage/q',
				'POST /__fuselage/act',
				'GET /__fuselage/live',
				'GET /__fuselage/notices',
				'POST /__fuselage/live',
				'POST /__fuselage/push',
				'GET /__fuselage/agent/models',
				'GET /__fuselage/agent',
				'GET /__fuselage/approval',
				'GET /__fuselage/record-capabilities',
			'GET /__fuselage/delete-verdict',
				'POST /__fuselage/filter/describe',
				'GET /__fuselage/openapi.json'
			]);
		})
	);
	it.effect('decodes a request once when admission and its route both consume it', () =>
		Effect.gen(function* () {
			let decodes = 0;
			const Input = Schema.Struct({ value: Schema.Number }).pipe(
				Schema.decodeTo(
					Schema.Struct({ value: Schema.Number }),
					SchemaTransformation.transform({
						decode: (value: { readonly value: number }) => {
							decodes++;
							return value;
						},
						encode: (value: { readonly value: number }) => value
					})
				)
			);
			const request = HttpServerRequest.fromWeb(
				new Request('https://workspace.test/__fuselage/q', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{"value":7}'
				})
			);
			expect(yield* requestBody(request, Input)).toEqual({ value: 7 });
			expect(yield* requestBody(request, Input)).toEqual({ value: 7 });
			expect(decodes).toBe(1);
		})
	);
});
