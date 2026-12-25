// A seed holds what a write of it admits: a custom field's value is its shape, a tagged union's tag included. The
// database stores it as any JSON, so a value outside the shape would go in and fail every read of its row.
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { restore_source, seed } from '../src/engine/write/seed.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { manifest as base, NOW } from './write-fixture.ts';

const manifest: EngineManifest = {
	...base,
	models: {
		logs: {
			description: 'A log',
			record_label: 'record.summary',
			fields: {
				kind: { kind: 'enum', values: ['fuel', 'incident'] },
				summary: { kind: 'text' },
				details: { kind: 'custom', of: 'log_details', optional: true }
			}
		}
	},
	relationships: {},
	custom_fields: {
		log_details: {
			description: 'Per-kind details',
			shape: {
				kind: 'union',
				by: 'kind',
				arms: {
					fuel: { liters: { kind: 'number', optional: true } },
					incident: { reference: { kind: 'text', optional: true } }
				}
			}
		}
	},
	exposures: { logs: { queries: { default: { logs: { fields: 'all' } } } } },
	policies: {}
};

it.live('a seeded custom value without its union tag is refused, not stored', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const db = Context.get(yield* Layer.build(TestDb.layer(manifest)), TenantDb);
			const refused = yield* Effect.flip(
				seed(
					manifest,
					db,
					restore_source({
						logs: [{ id: randomUUID(), kind: 'fuel', summary: 'Fill-up', details: { liters: 120 } }]
					}),
					NOW
				)
			);
			expect(refused).toMatchObject({ code: 'seed_decode' });
			expect(refused.message).toContain('logs.details');
		})
	)
);

it.live('a seeded custom value in its shape reads back', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const t = Context.get(
				yield* Layer.build(
					TestWorkspace.layer({
						manifest,
						seed: {
							logs: [
								{
									id: randomUUID(),
									kind: 'fuel',
									summary: 'Fill-up',
									details: { kind: 'fuel', liters: 120 }
								}
							]
						}
					})
				),
				TestWorkspace
			);
			const { logs } = yield* Schema.decodeUnknownEffect(
				Schema.Struct({
					logs: Schema.Struct({
						rows: Schema.Array(Schema.Struct({ details: Schema.Struct({ kind: Schema.String }) }))
					})
				})
			)(yield* (yield* t.as(t.admin)).wire_query({ logs: {} }));
			expect(logs.rows.map((row) => row.details.kind)).toEqual(['fuel']);
		})
	)
);
