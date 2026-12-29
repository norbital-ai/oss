// `$sync` in a read's `where`: a row's state with one of its model's write syncs, from its outbox entries.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { build, catalog_of, read, where } from '../src/index.ts';
import { database, query, schema, script, table } from './support.ts';

const declaration = schema({
	order: table({ audit: true, fields: { number: { kind: 'text' } } }),
	customer: table({ audit: true, fields: { name: { kind: 'text' } } }),
	sys_outbox: table({
		key: 'identity',
		fields: {
			sync: { kind: 'text' },
			instance: { kind: 'text' },
			record: { kind: 'text' },
			status: { kind: 'text' },
			error: { kind: 'json', optional: true },
			seq: { kind: 'int' }
		}
	})
});
const cat = catalog_of({
	tables: {
		...declaration.tables,
		order: { ...declaration.tables.order, syncs: { erp: 'order.sync.erp' } }
	}
});

describe('`$sync` in a where', () => {
	it.effect(
		"filters rows by the first of failed, pending and ok their connections' latest entries give",
		() =>
			Effect.gen(function* () {
				const pg = yield* database;
				yield* script(pg, `${(yield* build(declaration)).join(';\n')};`);
				const id = (n: number) => `00000000-0000-7000-8000-00000000000${n}`;
				// [number, its entries in order: `<instance> <status>`]
				const orders: readonly (readonly [string, readonly string[]])[] = [
					['delivered', ['a acked']],
					['failed here', ['a acked', 'b dead']],
					['never sent', []],
					['recovered', ['a dead', 'a acked']],
					['refused', ['a acked', 'a skipped']],
					['waiting', ['a acked', 'b queued']]
				];
				yield* script(
					pg,
					orders
						.map(
							([number], i) => `INSERT INTO "order" (id, number) VALUES ('${id(i)}', '${number}');`
						)
						.join('\n')
				);
				// another sync's refusal is not the order's `erp` state
				const entries = [['delivered', 'order.sync.crm', 'a', 'dead']].concat(
					orders.flatMap(([number, history]) =>
						history.map((entry) => [number, 'order.sync.erp', ...entry.split(' ')])
					)
				);
				yield* script(
					pg,
					entries
						.map(
							([number, sync, instance, status], seq) =>
								`INSERT INTO sys_outbox (sync, instance, record, status, seq) SELECT '${sync}', '${instance}', id::text, '${status}', ${seq} FROM "order" WHERE number = '${number}';`
						)
						.join('\n')
				);
				const numbers = (w: unknown) =>
					Effect.map(query(cat, pg, 'order', { where: w, order_by: 'number', all: true }), (page) =>
						page.rows.map((row) => row['number'])
					);
				expect(yield* numbers({ $sync: { erp: { status: { eq: 'failed' } } } })).toEqual([
					'failed here',
					'refused'
				]);
				expect(yield* numbers({ $sync: { erp: { status: 'pending' } } })).toEqual(['waiting']);
				expect(yield* numbers({ $sync: { erp: { status: { eq: 'ok' } } } })).toEqual([
					'delivered',
					'recovered'
				]);
				expect(yield* numbers({ $sync: { erp: { status: { in: ['ok', 'pending'] } } } })).toEqual([
					'delivered',
					'recovered',
					'waiting'
				]);
				// an order never sent has no state: `ne` keeps it, as an enum's null
				expect(yield* numbers({ $sync: { erp: { status: { ne: 'ok' } } } })).toEqual([
					'failed here',
					'never sent',
					'refused',
					'waiting'
				]);
				expect(yield* numbers({ $sync: { erp: { status: { is_null: true } } } })).toEqual([
					'never sent'
				]);
				expect(
					yield* numbers({
						or: [
							{ $sync: { erp: { status: { is_null: true } } } },
							{ $sync: { erp: { status: 'failed' } } }
						],
						not: { number: { eq: 'refused' } }
					})
				).toEqual(['failed here', 'never sent']);
				yield* script(
					pg,
					`UPDATE sys_outbox SET error='{"retired":{"by":"operator"}}'::jsonb WHERE status='skipped';`
				);
				expect(yield* numbers({ $sync: { erp: { status: 'ok' } } })).toEqual([
					'delivered',
					'recovered',
					'refused'
				]);
				expect(yield* numbers({ $sync: { erp: { status: 'failed' } } })).toEqual(['failed here']);
			})
	);
	it.effect(
		'refuses a model without a write sync, an unknown sync or status, and any level below a read root',
		() =>
			Effect.gen(function* () {
				const refused = (effect: Effect.Effect<unknown, { readonly message: string }>) =>
					Effect.map(Effect.flip(effect), (error) => error.message);
				const failed = { status: { eq: 'failed' } };
				expect(
					yield* refused(read(cat, 'customer', { where: { $sync: { erp: failed } }, all: true }))
				).toContain("'customer' declares no write sync");
				expect(
					yield* refused(read(cat, 'order', { where: { $sync: { crm: failed } }, all: true }))
				).toContain("'order' has no write sync 'crm' (it has erp)");
				expect(
					yield* refused(
						read(cat, 'order', { where: { $sync: { erp: { status: 'acked' } } }, all: true })
					)
				).toContain('takes one of failed, pending, ok');
				expect(
					yield* refused(
						read(cat, 'order', { where: { $sync: { erp: { message: 'x' } } }, all: true })
					)
				).toContain('takes { status }');
				// a grant, a layer or a trigger decodes its predicate without a read's root
				expect(yield* refused(where(cat, 'order', { $sync: { erp: failed } }))).toContain(
					"a read's root rows only"
				);
			})
	);
});
