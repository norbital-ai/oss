// The /q route's read request: one JSON layer map per read, decoded and checked against the declarations before
// the caller's one batch runs, answered per root.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit, Result, Schema } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { Json } from '../src/decl/values.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { DbError } from '@norbital-ai/host-api';
import { FuselageError } from '../src/protocol/errors.ts';
import { Guest, Manifest, Reads, type ReadsShape } from '../src/engine/services.ts';
import { RateLimits } from '../src/engine/access/limits.ts';
import { FuselageRoutes } from '../src/protocol/http.ts';
import { declared_layers, decodeRead, type ReadIR } from '../src/protocol/reads.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import { decode_read_request, plan_read_request } from '../src/protocol/read-request.ts';
import { QReply, type QBody } from '../src/protocol/schema.ts';
import { manifest, rep } from './query.fixture.ts';
import { with_each } from './support/guest-each.ts';

const db = TenantDb.typed({
	read: () => Effect.fail(DbError.make('XX000', 'Unexpected protocol database read')),
	write: () => Effect.fail(DbError.make('XX000', 'Unexpected protocol database write')),
	transaction: () => Effect.fail(DbError.make('XX000', 'Unexpected protocol transaction'))
});
const request = (body: QBody) =>
	HttpServerRequest.fromWeb(
		new Request('https://workspace.test/__fuselage/q', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	);
const run = (body: QBody, reads: ReadsShape) =>
	FuselageRoutes['POST /__fuselage/q'].run(request(body), rep).pipe(
		Effect.provideService(Manifest, manifest),
		Effect.provideService(Reads, reads),
		Effect.provideService(TenantDb, db),
		Effect.provideService(
			Guest,
			with_each({
				invoke: () => Effect.die('A read runs no tenant code.'),
				invokeProgram: () => Effect.die('A read runs no tenant code.')
			})
		),
		// rate limits are rate-limits.integration.test.ts's: every read here is admitted
		Effect.provideService(RateLimits, {
			ipBucket: (address) => Effect.succeed(address),
			charge: () => Effect.succeed({ ok: true }),
			save: () => Effect.void
		})
	);
const reply = (response: HttpServerResponse.HttpServerResponse) =>
	Effect.tryPromise({
		try: () => HttpServerResponse.toWeb(response).json(),
		catch: (error) => FuselageError.make('invalid', 'decode', String(error))
	}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(QReply)));

describe('a named read', () => {
	it('of rows still being written leaves out what the database works out for them', () => {
		const cat = catalog_of(manifest);
		const fields = (read: Json) =>
			Result.getOrThrow(declared_layers(cat, 'accounts', read))['accounts']?.fields;
		expect(fields({ name: 'default' })).toEqual(expect.arrayContaining(['id', 'name', 'shout']));
		const written = fields({ name: 'default', as_of: 'write' });
		expect(written).toEqual(expect.arrayContaining(['id', 'name']));
		expect(written).not.toContain('shout');
	});
});

describe('native /q read requests', () => {
	it.effect(
		'lowers each request to one read of the caller’s one batch and answers it per root',
		() =>
			Effect.gen(function* () {
				const batches: (readonly ReadIR[])[] = [];
				const values: readonly Json[] = [
					{
						accounts: { rows: [{ id: 'account-a', name: 'North', orders: [] }], next: null },
						notes: { rows: [], next: null }
					},
					{ accounts: { rows: [{ id: 'account-b', name: 'South' }], next: null } }
				];
				const response = yield* run(
					{
						reads: [
							{
								m: 'view',
								a: [
									{
										accounts: {
											where: { region: { eq: 'north' } },
											fields: ['name'],
											orders: { where: { status: { eq: 'open' } }, fields: ['status'] }
										},
										notes: { limit: 5 }
									}
								]
							},
							{ m: 'view', a: [{ accounts: { where: { name: { eq: 'South' } } } }] }
						]
					},
					{
						run: (batch, reader) =>
							Effect.sync(() => {
								batches.push(batch);
								expect(reader).toEqual({ as: 'caller', authority: rep, i18n: true });
								return values;
							})
					}
				);
				expect(batches).toHaveLength(1);
				const [first, second] = batches[0] ?? [];
				// one read for the whole request: its roots in request order, layers inside their root
				expect(first).toMatchObject({
					kind: 'request',
					roots: [{ root: 'accounts' }, { root: 'notes' }]
				});
				expect(second).toMatchObject({ kind: 'request', roots: [{ root: 'accounts' }] });
				expect(yield* reply(response)).toEqual({ answers: values });
			})
	);

	it.effect('refuses anything but the declared JSON layer map before dispatch', () =>
		Effect.gen(function* () {
			let runs = 0;
			const refused: readonly Json[] = [
				{}, // no root
				{ accounts: { bogus: true } }, // an unknown option
				{ accounts: { limit: 10_001 } }, // past the largest list
				{ nope: {} }, // no model
				{ accounts: { secret: {} } }, // a path the root does not declare
				{ 'accounts.orders': {} }, // a dotted author root
				{ orders: { lines: { order: { account: { orders: { lines: {} } } } } } }, // a sixth level
				{ accounts: { orders: { after: 'cursor' } } }, // a cursor below a root
				{ accounts: { orders: { as_of: '2026-09-01T00:00:00.000Z' } } } // as-of below a root
			];
			for (const body of refused) {
				const result = yield* Effect.result(
					run(
						{ reads: [{ m: 'view', a: [body] }] },
						{
							run: () =>
								Effect.sync(() => {
									runs++;
									return [];
								})
						}
					)
				);
				expect(Result.isFailure(result), JSON.stringify(body)).toBe(true);
				if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(FuselageError);
			}
			expect(runs).toBe(0);
		})
	);

	it.effect('rejects a missing native answer', () =>
		Effect.gen(function* () {
			const missing = yield* Effect.result(
				run({ reads: [{ m: 'view', a: [{ accounts: {} }] }] }, { run: () => Effect.succeed([]) })
			);
			expect(Result.isFailure(missing)).toBe(true);
			if (Result.isFailure(missing)) expect(missing.failure.message).toMatch(/answer/);
		})
	);
});

describe('decode_read_request and plan_read_request', () => {
	it('refuses search with aggregate rather than silently counting every row', () => {
		for (const search of ['missing-catalogue-value', { semantic: 'missing-catalogue-value' }]) {
			const plan = Result.flatMap(
				decode_read_request({ accounts: { search, aggregate: { count: true } } }),
				(json) => plan_read_request(json, manifest.exposures)
			);
			expect(plan).toEqual(
				Result.fail(
					"'accounts': search cannot be combined with aggregate; a read's total already counts its matches"
				)
			);
		}
		expect(
			Result.isSuccess(
				Result.flatMap(
					decode_read_request({
						accounts: { where: { name: { eq: 'North' } }, aggregate: { count: true } }
					}),
					(json) => plan_read_request(json, manifest.exposures)
				)
			)
		).toBe(true);
	});
	it.effect('takes an empty history options object as options, not as an at value', () =>
		Effect.gen(function* () {
			const cat = catalog_of(manifest);
			expect(yield* decodeRead(cat, 'history', ['accounts', 'account-a', {}])).toEqual({
				kind: 'history',
				model: 'accounts',
				id: 'account-a'
			});
			expect(
				yield* decodeRead(cat, 'history', ['accounts', 'account-a', { at: { revision: 2 } }])
			).toMatchObject({ at: { _tag: 'Revision', revision: 2 } });
			// Direct points and scalar at values cannot silently bypass the options contract.
			for (const options of [
				{ revision: 2 },
				{ at: 2 },
				{ at: '2026-09-01T00:00:00.000Z' },
				{ at: { revision: 2, before: 'request' } },
				{ query: 'default', extra: true }
			])
				expect(
					Exit.isFailure(
						yield* Effect.exit(decodeRead(cat, 'history', ['accounts', 'account-a', options]))
					)
				).toBe(true);
		})
	);
	it('refuses a function value: a read request is JSON only', () => {
		expect(
			Result.isFailure(decode_read_request({ accounts: { where: { name: () => 'x' } } }))
		).toBe(true);
		expect(Result.isFailure(decode_read_request({ accounts: { limit: () => 1 } }))).toBe(true);
		expect(
			Result.isSuccess(decode_read_request({ accounts: { where: { name: { eq: 'x' } } } }))
		).toBe(true);
	});

	it('lowers nested relation nodes to native paths grouped by root', () => {
		const plan = Result.flatMap(
			decode_read_request({ accounts: { orders: { lines: { limit: 3 } } }, notes: {} }),
			(json) => plan_read_request(json, manifest.exposures)
		);
		expect(plan).toEqual(
			Result.succeed({
				accounts: { accounts: {}, 'accounts.orders': {}, 'accounts.orders.lines': { limit: 3 } },
				notes: { notes: {} }
			})
		);
		const outside = Result.flatMap(decode_read_request({ notes: { about: {} } }), (json) =>
			plan_read_request(json, manifest.exposures)
		);
		expect(outside).toEqual(
			Result.fail("'notes.about' is no relation notes's query 'default' joins")
		);
	});
});
