// A commit statement sends each changed row's images once, in `captured`: its audited rows name them, and the audit
// trail takes them from there, as the rows' own JSON holds them.
import { randomUUID } from 'node:crypto';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import { audit_from_abi } from '../src/engine/audit.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { Callables } from '../src/engine/services.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace, memory_audit } from '../../fuselage-cli/src/test/index.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Json } from '../src/decl/values.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';

const manifest: EngineManifest = {
	...base,
	models: {
		items: {
			description: 'Item',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				amount: { kind: 'decimal', scale: 2 },
				quantity: { kind: 'int' }
			}
		}
	},
	relationships: {},
	exposures: {
		items: {
			queries: { default: { items: { fields: 'all' } } },
			create: { columns: { items: ['title', 'amount', 'quantity'] } },
			update: { columns: { items: ['title', 'amount', 'quantity'] } }
		}
	}
};
const Audited = Schema.Struct({
	audited: Schema.Struct({ records: Schema.Array(Schema.Record(Schema.String, Schema.Json)) })
});
const Terminal = Schema.Struct({
	records: Schema.Array(
		Schema.Struct({
			model: Schema.String,
			id: Schema.String,
			revision: Schema.Number,
			op: Schema.String,
			cause: Schema.String,
			old: Schema.Json,
			new: Schema.Json
		})
	)
});

it.live('the audit trail takes each row image from the one the commit captured', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = memory_audit();
			// every commit statement's audited rows, as the database answered them
			const audited: (readonly { readonly [key: string]: Json }[])[] = [];
			const base = Context.get(yield* Layer.build(TestDb.layer(manifest)), TenantDb);
			const db = TenantDb.typed({
				...base,
				transaction: (batch) =>
					Effect.tap(base.transaction(batch), (results) =>
						Effect.sync(() => {
							for (const result of results)
								for (const row of result.rows)
									if (Schema.is(Audited)(row)) audited.push(row.audited.records);
						})
					)
			});
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest,
					db: Layer.succeed(TenantDb, db),
					ports: audit_from_abi(store.port).pipe(Layer.provide(BunCrypto.layer))
				})
			);
			const t = Context.get(context, TestWorkspace),
				writes = Context.get(context, Callables);
			const admin = (yield* t.as(t.admin)).authority;
			const act = (verb: 'create' | 'update', input: Json) => {
				const now = t.clock.now(),
					key = randomUUID();
				return writes.acts(
					one_act({
						model: 'items',
						verb,
						input,
						key,
						issuedAt: now,
						invocationId: key,
						authority: admin,
						bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
					})
				);
			};
			/** The row as its own JSON holds it, less the columns history never keeps. */
			const stored = (id: string) =>
				t.db.value(Schema.Json, {
					text: `SELECT to_jsonb(i) - ARRAY['fus_search', 'fus_embedding', 'fus_record_label'] FROM items i WHERE id = $1`,
					params: [id]
				});
			const terminal = (revision: number) => {
				const event = [...store.records.values()].find(
					(record) =>
						record.id.endsWith(':terminal') &&
						JSON.stringify(record.payload).includes(`"revision":${revision}`)
				);
				return Schema.decodeUnknownSync(Terminal)(event?.payload).records;
			};
			const created = yield* act('create', [{ title: 'Washers', amount: '12.50', quantity: 3 }]);
			if (created.outcome.kind !== 'committed') throw new Error(JSON.stringify(created.outcome));
			const id = created.outcome.records[0]?.id ?? '';
			const first = yield* stored(id);
			expect(first).toMatchObject({ amount: 12.5, quantity: 3 });
			expect(terminal(1)).toEqual([
				{ model: 'items', id, revision: 1, op: 'create', cause: 'direct', old: null, new: first }
			]);
			expect(yield* act('update', [{ target: id, set: { amount: '7.10' } }])).toMatchObject({
				outcome: { kind: 'committed' }
			});
			expect(terminal(2)).toEqual([
				{
					model: 'items',
					id,
					revision: 2,
					op: 'update',
					cause: 'direct',
					old: first,
					new: yield* stored(id)
				}
			]);
			// the statement named its audited rows; their images crossed once, captured
			expect(audited.map((records) => records.map((record) => Object.keys(record).sort()))).toEqual(
				[[['cause', 'id', 'model', 'op', 'revision']], [['cause', 'id', 'model', 'op', 'revision']]]
			);
		})
	)
);
