// An `as_of: 'write'` read touches the act's staged rows and the stored rows it asks for, never a copy of the table: its
// buffers stay the same however many rows the table holds.
import { expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import type { Sql } from '@norbital-ai/host-api';
import { catalog } from '../src/protocol/catalog.ts';
import { read_engine } from '../src/engine/query/engine.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { prospectiveBridge } from '../src/engine/write/prospective.ts';
import type { WriteEngine } from '../src/engine/write/act.ts';
import type { Item } from '../src/engine/write/flatten.ts';
import type { Bridge } from '../src/engine/services.ts';
import type { Json } from '../src/decl/values.ts';
import { admin, NOW, TODAY } from './write-fixture.ts';
import { manifest, open } from './write-p2.fixture.ts';
import { with_each } from './support/guest-each.ts';

/** Every node of an `EXPLAIN (FORMAT JSON)` plan. */
const nodes = (plan: Json): readonly { readonly [key: string]: Json }[] =>
	Array.isArray(plan)
		? plan.flatMap(nodes)
		: typeof plan === 'object' && plan !== null
			? [
					...('Node Type' in plan ? [plan] : []),
					...Object.values(plan).flatMap((value) =>
						typeof value === 'object' && value !== null ? nodes(value) : []
					)
				]
			: [];
const count = (node: { readonly [key: string]: Json } | undefined, key: string) => {
	const value = node?.[key];
	return typeof value === 'number' ? value : 0;
};

it.effect('a prospective read touches the same buffers over 1,000 stored rows as over 8,000', () =>
	Effect.gen(function* () {
		const { db } = yield* open(manifest);
		const bindings = { now: NOW, today: TODAY, tz: 'UTC' };
		const order = '0199a000-0000-7000-8000-000000000001',
			stored = '0199a000-0000-7000-8000-000000000002',
			staged = '0199a000-0000-7000-8000-000000000003';
		yield* db.write({
			text: `INSERT INTO orders (id, title, number) VALUES ($1, 'Parent', 'PO-2026-0001')`,
			params: [order]
		});
		yield* db.write({
			text: `INSERT INTO lines (id, "order", label, amount) VALUES ($2, $1, 'Stored', 1)`,
			params: [order, stored]
		});
		const fill = (rows: number) =>
			db
				.write({
					text: `INSERT INTO lines (id, "order", label, amount) SELECT gen_random_uuid(), $1, 'Other ' || n, n FROM generate_series(1, $2::int) n`,
					params: [order, rows]
				})
				.pipe(Effect.andThen(db.write({ text: 'ANALYZE lines', params: [] })));
		const overlays: Sql[] = [];
		const engine: WriteEngine = {
			// the overlay statements as the database receives them
			db: TenantDb.typed({
				...db,
				read: (statements) => {
					overlays.push(
						...statements.filter((statement) => statement.text.includes('__fuselage_prepared_'))
					);
					return db.read(statements);
				}
			}),
			manifest,
			guest: with_each({
				invoke: () => Effect.die('No guest is invoked by a prospective read.'),
				invokeProgram: () => Effect.die('No program is invoked by a prospective read.')
			})
		};
		const reader = read_engine({ db, manifest });
		const original: Bridge = {
			cross: (calls) =>
				reader
					.run(
						calls.flatMap((call) => (call._tag === 'read' ? [call.read] : [])),
						{ as: 'workspace' },
						bindings
					)
					.pipe(
						Effect.map((answers) => answers.map((value) => ({ ok: true as const, value }))),
						Effect.orDie
					)
		};
		const act: Item[] = [
			{
				change: {
					op: 'create',
					model: 'lines',
					id: staged,
					path: [],
					values: { order, label: 'Staged', amount: '2' }
				},
				supplied: ['order', 'label', 'amount'],
				refs: []
			}
		];
		const bridge = prospectiveBridge(
			engine,
			catalog(manifest),
			bindings,
			admin.actor,
			[{ items: act, pre: new Map() }],
			original
		);
		// a page with its total: the read names the staged rows twice
		const plan = Effect.gen(function* () {
			overlays.length = 0;
			const answer = yield* bridge.cross([
				{
					_tag: 'read',
					read: {
						kind: 'request',
						roots: [
							{
								root: 'lines',
								prospective: true,
								read: {
									kind: 'read',
									model: 'lines',
									where: { t: 'in', field: 'id', negated: false, args: [stored, staged] },
									select: { fields: ['id', 'label'], relations: {} },
									order: [{ field: 'label', dir: 'asc' }],
									page: { _tag: 'Limit', limit: 50 },
									total: true
								}
							}
						]
					}
				}
			]);
			expect(answer).toMatchObject([
				{
					ok: true,
					value: {
						lines: {
							rows: [
								{ id: staged, label: 'Staged' },
								{ id: stored, label: 'Stored' }
							],
							total: 2
						}
					}
				}
			]);
			const [overlay] = overlays;
			if (overlay === undefined) throw new Error('the prospective read sent no overlay statement');
			return nodes(
				yield* db.value(Schema.Json, {
					text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${overlay.text}`,
					params: overlay.params
				})
			);
		});
		yield* fill(999);
		const small = yield* plan;
		yield* fill(7_000);
		const large = yield* plan;
		for (const read of [small, large]) {
			expect(read.filter((node) => node['Node Type'] === 'CTE Scan')).toEqual([]);
			expect(count(read[0], 'Temp Written Blocks')).toBe(0);
		}
		const buffers = (read: typeof small) =>
			count(read[0], 'Shared Hit Blocks') + count(read[0], 'Shared Read Blocks');
		const pages = yield* db.value(Schema.Number, {
			text: `SELECT pg_relation_size('lines')::int / current_setting('block_size')::int AS pages`,
			params: []
		});
		// eight times the rows: a copy of the table would touch every page of it, again for its total
		expect(pages).toBeGreaterThan(50);
		expect(buffers(large)).toBeLessThan(pages / 4);
		expect(buffers(large)).toBe(buffers(small));
	})
);
