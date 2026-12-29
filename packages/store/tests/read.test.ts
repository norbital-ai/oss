import { describe, expect, it } from '@effect/vitest';
import { Array as EffectArray, Effect, Exit } from 'effect';
import {
	aggregate,
	build,
	catalog_of,
	compile,
	compile_gets,
	read,
	where,
	type Json,
	type StoreError
} from '../src/index.ts';
import { shop } from './fixture.ts';
import {
	agg,
	database,
	exec,
	query,
	required,
	schema,
	script,
	table,
	type ResultRow
} from './support.ts';

const obj = (value: Json | undefined): ResultRow => {
	if (value === null || typeof value !== 'object' || EffectArray.isArray<typeof value>(value))
		throw new Error('expected JSON object');
	return value;
};
const list = (value: Json | undefined): readonly ResultRow[] => {
	if (!EffectArray.isArray<typeof value>(value)) throw new Error('expected JSON array');
	return value.map(obj);
};
const failure = <A>(effect: Effect.Effect<A, StoreError>) =>
	Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? String(exit.cause) : 'ok'));

describe('a predicate that lost a value', () => {
	const cat = catalog_of(
		schema({
			entry: table({
				key: 'text',
				fields: { value: { kind: 'text', optional: true }, size: { kind: 'int' } }
			})
		})
	);
	it.effect('is refused with its path, never read as one left out', () =>
		Effect.gen(function* () {
			for (const [predicate, path] of [
				[{ size: { gte: 1, lte: undefined } }, 'where.size.lte'],
				[{ value: undefined }, 'where.value'],
				[{ size: { eq: 1 }, value: undefined }, 'where.value'],
				[{ or: [{ size: { eq: 1 } }, { value: undefined }] }, 'where.or[1].value'],
				[{ not: { size: { eq: undefined } } }, 'where.not.size.eq']
			] as const)
				expect(yield* failure(where(cat, 'entry', predicate)), path).toContain(
					`${path}: is undefined`
				);
			// on the wire an operand that was undefined is an operator object with none: refused too
			expect(yield* failure(where(cat, 'entry', { size: {} }))).toContain('where.size: empty');
		})
	);
});

describe('compiled reads and aggregates', () => {
	it.effect('keeps nulls in predicate complements and refuses null membership literals', () =>
		Effect.gen(function* () {
			const declaration = schema({
				entry: table({ key: 'text', fields: { value: { kind: 'text', optional: true } } })
			});
			const cat = catalog_of(declaration);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(declaration)).join(';\n')};`);
			yield* script(
				pg,
				"INSERT INTO entry (id, value) VALUES ('null', NULL), ('a', 'a'), ('b', 'b');"
			);
			const members = yield* query(cat, pg, 'entry', {
				where: { value: { in: ['a'] } },
				order_by: 'id',
				all: true
			});
			expect(members.rows.map((row) => row['id'])).toEqual(['a']);
			const complement = yield* query(cat, pg, 'entry', {
				where: { not: { value: { in: ['a'] } } },
				order_by: 'id',
				all: true
			});
			expect(complement.rows.map((row) => row['id'])).toEqual(['b', 'null']);
			const different = yield* query(cat, pg, 'entry', {
				where: { value: { ne: 'a' } },
				order_by: 'id',
				all: true
			});
			expect(different.rows.map((row) => row['id'])).toEqual(['b', 'null']);
			const absent = yield* query(cat, pg, 'entry', {
				where: { value: { is_null: true } },
				all: true
			});
			expect(absent.rows.map((row) => row['id'])).toEqual(['null']);
			const empty = yield* query(cat, pg, 'entry', {
				where: { value: { in: [] } },
				all: true
			});
			expect(empty.rows).toEqual([]);
			const outside_empty = yield* query(cat, pg, 'entry', {
				where: { not: { value: { in: [] } } },
				order_by: 'id',
				all: true
			});
			expect(outside_empty.rows.map((row) => row['id'])).toEqual(['a', 'b', 'null']);
			for (const where of [
				{ value: { eq: null } },
				{ value: { ne: null } },
				{ value: { in: ['a', null] } },
				{ value: { nin: ['a'] } },
				{ value: { isNull: true } }
			]) {
				const err = yield* Effect.flip(read(cat, 'entry', { where, all: true }));
				expect(err.code).toBe('invalid');
			}
		})
	);

	it.effect(
		'pages filtered inline values through tied and null sort keys without losing rows',
		() =>
			Effect.gen(function* () {
				const declarations = schema({
					entry: table({
						key: 'identity',
						fields: {
							active: { kind: 'bool' },
							profile: {
								kind: 'object',
								optional: true,
								fields: {
									rank: { kind: 'int', optional: true },
									tags: { kind: 'text', many: true }
								}
							}
						}
					})
				});
				const cat = catalog_of(declarations);
				const pg = yield* database;
				yield* script(pg, (yield* build(declarations)).join(';\n'));
				yield* script(
					pg,
					`INSERT INTO entry (active, profile) VALUES
						(true, '{"rank":2,"tags":["keep"]}'::jsonb),
						(true, '{"rank":2,"tags":["keep"]}'::jsonb),
						(true, '{"rank":10,"tags":["keep"]}'::jsonb),
						(true, '{"tags":["keep"]}'::jsonb),
						(true, NULL),
						(false, '{"rank":1,"tags":["keep"]}'::jsonb),
						(true, '{"rank":3,"tags":["drop"]}'::jsonb);`
				);
				const where = {
					active: { eq: true },
					or: [{ profile: { tags: { some: { eq: 'keep' } } } }, { profile: { is_null: true } }]
				};
				for (const direction of ['asc', 'desc'] as const) {
					const order_by = { 'profile.rank': direction };
					const all = yield* query(cat, pg, 'entry', { where, order_by, all: true });
					expect(all.rows.map((row) => row['id'])).toEqual(
						direction === 'asc' ? [1, 2, 3, 4, 5] : [4, 5, 3, 1, 2]
					);
					const seen: Json[] = [];
					let after: string | undefined;
					for (let page = 0; page < 4; page++) {
						const result = yield* query(cat, pg, 'entry', {
							where,
							order_by,
							limit: 2,
							...(after === undefined ? {} : { after })
						});
						seen.push(...result.rows.map((row) => row['id'] ?? null));
						after = result.next ?? undefined;
						if (after === undefined) break;
					}
					expect(after).toBeUndefined();
					expect(seen).toEqual(all.rows.map((row) => row['id']));
					const first = yield* query(cat, pg, 'entry', { where, order_by, limit: 2 });
					expect(first.next).not.toBeNull();
					expect(
						(yield* Effect.flip(
							query(cat, pg, 'entry', {
								where: { active: { eq: false } },
								order_by,
								limit: 2,
								after: first.next ?? ''
							})
						)).code
					).toBe('bad_cursor');
				}
			})
	);

	it.effect('reads and pages identity rows with declared defaults', () =>
		Effect.gen(function* () {
			const declarations = schema({
				entry: table({ key: 'identity', fields: { name: { kind: 'text', default: 'Untitled' } } })
			});
			const cat = catalog_of(declarations);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(declarations)).join(';\n')};`);
			yield* script(pg, 'INSERT INTO entry DEFAULT VALUES; INSERT INTO entry DEFAULT VALUES;');
			const all = yield* query(cat, pg, 'entry', { order_by: 'id', all: true });
			expect(all.rows.map((row) => row['id'])).toEqual([1, 2]);
			expect(all.rows.map((row) => row['name'])).toEqual(['Untitled', 'Untitled']);
			const page = yield* query(cat, pg, 'entry', { order_by: { id: 'desc' }, limit: 1 });
			expect(page.rows.map((row) => row['id'])).toEqual([2]);
			expect(page.next).not.toBeNull();
			const next = yield* query(cat, pg, 'entry', {
				order_by: { id: 'desc' },
				limit: 1,
				after: page.next ?? ''
			});
			expect(next.rows.map((row) => row['id'])).toEqual([1]);
		})
	);

	it.effect('orders RFC 9562 uuidv7 ids asc/desc', () =>
		Effect.gen(function* () {
			const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
			const declarations = schema({
				entry: table({ fields: { label: { kind: 'text' } } })
			});
			const cat = catalog_of(declarations);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(declarations)).join(';\n')};`);
			const created = yield* exec(pg)({
				text: "INSERT INTO entry (id, label) VALUES (uuidv7(), 'first'), (uuidv7(), 'second'), (uuidv7(), 'third') RETURNING id",
				params: []
			});
			const ids = created.map((row) => String(row['id']));
			for (const id of ids) expect(id).toMatch(v7);
			const asc = yield* query(cat, pg, 'entry', { order_by: 'id', all: true });
			const desc = yield* query(cat, pg, 'entry', { order_by: { id: 'desc' }, all: true });
			expect(asc.rows.map((row) => String(row['id']))).toEqual([...ids].sort());
			expect(desc.rows.map((row) => String(row['id']))).toEqual([...ids].sort().reverse());
		})
	);

	it.effect(
		'keeps default columns with relations and projects each polymorphic target in one statement',
		() =>
			Effect.gen(function* () {
				const cat = catalog_of(shop);
				const pg = yield* database;
				yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
				const customerId = String(
					required(
						(yield* exec(pg)({
							text: "INSERT INTO customer (id, code, name) VALUES (uuidv7(), 'ACME', 'Acme') RETURNING id",
							params: []
						}))[0]
					)['id']
				);
				const orderId = String(
					required(
						(yield* exec(pg)({
							text: `INSERT INTO "order" (id, number, customer, placed_on, total)
								VALUES (uuidv7(), 'SO-1', $1, '2026-10-01', 12.50) RETURNING id`,
							params: [customerId]
						}))[0]
					)['id']
				);
				yield* exec(pg)({
					text: `INSERT INTO note (id, body, about__customer, about__order) VALUES
						(uuidv7(), 'customer', $1, NULL),
						(uuidv7(), 'order', NULL, $2),
						(uuidv7(), 'unlinked', NULL, NULL)`,
					params: [customerId, orderId]
				});
				const base = required(
					(yield* query(cat, pg, 'order', {
						with: { customer: true },
						all: true
					})).rows[0]
				);
				expect(base['number']).toBe('SO-1');
				expect(obj(base['customer'])['name']).toBe('Acme');

				const compiled = yield* compile(
					cat,
					yield* read(cat, 'note', {
						select: { body: true },
						with: {
							about: {
								customer: {
									select: { code: true },
									with: { orders: { all: true, select: { number: true } } }
								},
								order: {
									select: { number: true },
									with: { customer: { select: { name: true } } }
								}
							}
						},
						order_by: 'body',
						all: true
					})
				);
				let statements = 0;
				const rawRows = yield* Effect.gen(function* () {
					statements += 1;
					return yield* exec(pg)(compiled.sql);
				});
				expect(statements).toBe(1);
				const notes = rawRows.map((row) => obj(row['j']));
				expect(
					notes.map((note) => {
						const about = note['about'];
						return about === null ? null : obj(about)['model'];
					})
				).toEqual(['customer', 'order', null]);
				for (const note of notes) {
					if (note['about'] === null) continue;
					const target = obj(note['about']);
					if (target['model'] === 'customer') {
						expect(target['code']).toBe('ACME');
						expect(list(target['orders']).map((row) => row['number'])).toEqual(['SO-1']);
						expect(target).not.toHaveProperty('name');
					} else if (target['model'] === 'order') {
						expect(target['number']).toBe('SO-1');
						expect(obj(target['customer'])['name']).toBe('Acme');
						expect(target).not.toHaveProperty('total');
					}
				}
			})
	);

	it.effect(
		'keeps related filters, ordering, and limits local to each parent in a nested read',
		() =>
			Effect.gen(function* () {
				const cat = catalog_of(shop);
				const pg = yield* database;
				yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
				const customerId = String(
					required(
						(yield* exec(pg)({
							text: "INSERT INTO customer (id, code, name) VALUES (uuidv7(), 'C', 'C') RETURNING id",
							params: []
						}))[0]
					)['id']
				);
				const orders = yield* exec(pg)({
					text: `INSERT INTO "order" (id, number, customer, placed_on, total) VALUES
						(uuidv7(), 'SO-1', $1, '2026-10-01', 1),
						(uuidv7(), 'SO-2', $1, '2026-10-01', 2),
						(uuidv7(), 'SO-3', $1, '2026-10-01', 3)
						RETURNING id, number`,
					params: [customerId]
				});
				for (const order of orders.slice(0, 2)) {
					const num = String(order['number']);
					yield* exec(pg)({
						text: `INSERT INTO line (id, "order", sku, qty) VALUES
							(uuidv7(), $1, $2, 1),
							(uuidv7(), $1, $3, 2),
							(uuidv7(), $1, $4, 0)`,
						params: [order['id'] ?? null, `A-${num}`, `B-${num}`, `Z-${num}`]
					});
				}
				const page = yield* query(cat, pg, 'order', {
					select: { number: true },
					with: {
						lines: {
							where: { qty: { gt: 0 } },
							order_by: { sku: 'desc' },
							limit: 1,
							select: { sku: true },
							with: { order: { select: { number: true } } }
						}
					},
					order_by: 'number',
					all: true
				});
				expect(
					page.rows.map((order) => [
						order['number'],
						list(order['lines']).map((line) => [line['sku'], obj(line['order'])['number']])
					])
				).toEqual([
					['SO-1', [['B-SO-1', 'SO-1']]],
					['SO-2', [['B-SO-2', 'SO-2']]],
					['SO-3', []]
				]);
			})
	);

	it.effect(
		'correlates relation and inline conditions on the same child under Boolean groups',
		() =>
			Effect.gen(function* () {
				const cat = catalog_of(shop);
				const pg = yield* database;
				yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
				const customers = yield* exec(pg)({
					text: `INSERT INTO customer (id, code, name) VALUES
						(uuidv7(), 'split', 'Split matches'),
						(uuidv7(), 'same', 'Same match'),
						(uuidv7(), 'empty', 'No orders')
						RETURNING id`,
					params: []
				});
				const splitId = required(customers[0])['id'] ?? null;
				const sameId = required(customers[1])['id'] ?? null;
				yield* exec(pg)({
					text: `INSERT INTO "order" (id, number, customer, status, placed_on, total, address) VALUES
						(uuidv7(), 'A', $1, 'open', '2026-10-01', 1, '{"city":"Penang"}'::jsonb),
						(uuidv7(), 'B', $1, 'shipped', '2026-10-01', 2, '{"city":"Singapore"}'::jsonb),
						(uuidv7(), 'C', $2, 'open', '2026-10-01', 3, '{"city":"Singapore"}'::jsonb)`,
					params: [splitId, sameId]
				});
				const together = yield* query(cat, pg, 'customer', {
					where: {
						orders: {
							some: {
								and: [{ status: { eq: 'open' } }, { address: { city: { eq: 'Singapore' } } }]
							}
						}
					},
					order_by: 'code',
					all: true,
					with: {
						orders: {
							where: { address: { city: { eq: 'Singapore' } } },
							all: true,
							select: { number: true }
						}
					}
				});
				expect(
					together.rows.map((row) => [
						row['code'],
						list(row['orders']).map((order) => order['number'])
					])
				).toEqual([['same', ['C']]]);
				const separate = yield* query(cat, pg, 'customer', {
					where: {
						and: [
							{ orders: { some: { status: { eq: 'open' } } } },
							{ orders: { some: { address: { city: { eq: 'Singapore' } } } } }
						]
					},
					order_by: 'code',
					all: true
				});
				expect(separate.rows.map((row) => row['code'])).toEqual(['same', 'split']);
				const complement = yield* query(cat, pg, 'customer', {
					where: {
						not: {
							orders: { some: { status: { eq: 'open' }, address: { city: { eq: 'Singapore' } } } }
						}
					},
					order_by: 'code',
					all: true
				});
				expect(complement.rows.map((row) => row['code'])).toEqual(['empty', 'split']);
			})
	);

	it.effect('decodes exact aggregate metrics and pages grouped buckets', () =>
		Effect.gen(function* () {
			const cat = catalog_of(shop);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
			const customerId =
				required(
					(yield* exec(pg)({
						text: "INSERT INTO customer (id, code, name) VALUES (uuidv7(), 'C', 'C') RETURNING id",
						params: []
					}))[0]
				)['id'] ?? null;
			yield* exec(pg)({
				text: `INSERT INTO "order" (id, number, customer, placed_on, total, status) VALUES
					(uuidv7(), 'A', $1, '2026-10-01', 1.20, 'open'),
					(uuidv7(), 'B', $1, '2026-10-02', 2.30, 'shipped')`,
				params: [customerId]
			});
			const totals = yield* agg(cat, pg, 'order', {
				count: true,
				sum: ['total'],
				avg: ['total'],
				min: ['placed_on', 'customer.code']
			});
			expect(totals['count']).toBe(2);
			expect(Number(obj(totals['sum'])['total'])).toBe(3.5);
			expect(Number(obj(totals['avg'])['total'])).toBe(1.75);
			expect(totals['min']).toEqual({ placed_on: '2026-10-01', 'customer.code': 'C' });
			const grouped = yield* agg(cat, pg, 'order', { by: 'status', count: true, limit: 1 });
			expect(obj(required(grouped.rows[0])['key'])['status']).toBe('open');
			expect(grouped.next).not.toBeNull();
			const next = yield* agg(cat, pg, 'order', {
				by: 'status',
				count: true,
				limit: 1,
				after: grouped.next ?? ''
			});
			expect(obj(required(next.rows[0])['key'])['status']).toBe('shipped');
			// several buckets at once, one through a one-relation
			const crossed = yield* agg(cat, pg, 'order', {
				by: ['status', 'customer.code'],
				count: true,
				all: true
			});
			expect(crossed.rows.map((row) => [row['key'], row['count']])).toEqual([
				[{ status: 'open', 'customer.code': 'C' }, 1],
				[{ status: 'shipped', 'customer.code': 'C' }, 1]
			]);
			// rows of the same list of values are one group, and a page of them goes on where the last ended
			yield* script(pg, `UPDATE "order" SET labels = '{rush,"to, pack"}' WHERE number = 'B';`);
			const labelled = yield* agg(cat, pg, 'order', { by: 'labels', count: true, limit: 1 });
			expect(labelled.rows).toEqual([{ key: { labels: [] }, count: 1 }]);
			const rest = yield* agg(cat, pg, 'order', {
				by: 'labels',
				count: true,
				limit: 5,
				after: labelled.next ?? ''
			});
			expect(rest.rows).toEqual([{ key: { labels: ['rush', 'to, pack'] }, count: 1 }]);
			const empty = yield* agg(cat, pg, 'order', {
				where: { number: { eq: 'missing' } },
				count: true,
				sum: ['total']
			});
			expect(empty).toEqual({ count: 0, sum: { total: null } });
			// a malformed grouped aggregate names the shape it takes
			for (const [spec, cause] of [
				[{ by: 'status', count: true }, 'an aggregate with `by` states { limit } or { all: true }'],
				[{ by: 'status', measures: { total: 'sum' }, all: true }, "aggregate takes no 'measures'"]
			] as const)
				expect((yield* Effect.flip(aggregate(cat, 'order', spec))).message).toContain(
					`${cause}: { by?, count?: true, sum?|avg?|min?|max?: [field], where?, limit | all: true }`
				);
			const filtered = yield* query(cat, pg, 'order', {
				where: { total: { eq: '1.20' } },
				all: true
			});
			expect(filtered.rows.map((row) => row['number'])).toEqual(['A']);
		})
	);

	it.effect('queries and sorts nested json shapes and uses identity and polymorphic keys', () =>
		Effect.gen(function* () {
			const declaration = schema({
				owner: table({ key: 'identity', fields: { name: { kind: 'text' } } }),
				tenant: table({
					key: ['handle'],
					fields: { handle: { kind: 'text' }, name: { kind: 'text' } }
				}),
				document: table({
					key: 'identity',
					fields: {
						payload: {
							kind: 'json',
							shape: {
								kind: 'object',
								fields: {
									location: {
										kind: 'object',
										fields: { city: { kind: 'text' }, floor: { kind: 'int' } }
									},
									tags: { kind: 'text', many: true },
									price: { kind: 'decimal', scale: 2, optional: true }
								}
							}
						},
						amounts: { kind: 'decimal', scale: 2, many: true, default: [] },
						owner: { kind: 'ref', to: 'owner' },
						about: { kind: 'ref', to: ['owner', 'tenant'], optional: true }
					}
				})
			});
			const cat = catalog_of(declaration);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(declaration)).join(';\n')};`);
			const ownerId =
				required(
					(yield* exec(pg)({
						text: "INSERT INTO owner (name) VALUES ('Ann') RETURNING id",
						params: []
					}))[0]
				)['id'] ?? null;
			yield* script(
				pg,
				"INSERT INTO tenant (handle, name) VALUES ('acme', 'Acme'), ('beta', 'Beta');"
			);
			const tenants = yield* query(cat, pg, 'tenant', {
				order_by: { handle: 'desc' },
				all: true
			});
			expect(tenants.rows.map((row) => row['handle'])).toEqual(['beta', 'acme']);
			const payload = {
				location: { city: 'Seoul', floor: 4 },
				tags: ['a'],
				price: '0.25'
			};
			const docId =
				required(
					(yield* exec(pg)({
						text: `INSERT INTO document (payload, owner, about__owner, amounts)
							VALUES ($1::jsonb, $2, $2, '["0.80","2"]'::jsonb) RETURNING id`,
						params: [payload, ownerId]
					}))[0]
				)['id'] ?? null;
			const fetched = yield* exec(pg)(
				yield* compile_gets(cat, 'document', [String(docId)], { fields: null, relations: {} })
			);
			expect(obj(required(fetched[0])['j'])['id']).toBe(docId);
			const page = yield* query(cat, pg, 'document', {
				where: {
					payload: { location: { floor: { gte: 4 } }, tags: { some: { eq: 'a' } } },
					owner: { eq: ownerId }
				},
				order_by: { 'payload.location.city': 'asc' },
				all: true
			});
			expect(obj(obj(required(page.rows[0])['payload'])['location'])['city']).toBe('Seoul');
			yield* exec(pg)({
				text: `INSERT INTO document (payload, owner, about__tenant)
					VALUES ($1::jsonb, $2, 'acme')`,
				params: [payload, ownerId]
			});
			const references = yield* query(cat, pg, 'document', {
				with: {
					owner: { select: { name: true } },
					about: {
						owner: { select: { name: true } },
						tenant: { select: { name: true } }
					}
				},
				order_by: 'id',
				all: true
			});
			expect(
				references.rows.map((row) => [obj(row['owner'])['name'], obj(row['about'])['model']])
			).toEqual([
				['Ann', 'owner'],
				['Ann', 'tenant']
			]);
			expect(
				(yield* Effect.flip(
					read(cat, 'document', {
						with: { payload: true },
						all: true
					})
				)).code
			).toBe('invalid');
		})
	);

	it.effect(
		'filters inline discriminated unions by discriminator and guarded arm predicates without cross-arm cast errors',
		() =>
			Effect.gen(function* () {
				const declaration = schema({
					terms: table({
						fields: {
							label: { kind: 'text' },
							rate: {
								kind: 'json',
								optional: true,
								shape: {
									kind: 'union',
									by: 'unit',
									arms: {
										MONTHLY: { amount: { kind: 'number' } },
										CUSTOM: { amount: { kind: 'text' }, note: { kind: 'text' } }
									}
								}
							}
						}
					})
				});
				const cat = catalog_of(declaration);
				const pg = yield* database;
				yield* script(pg, `${(yield* build(declaration)).join(';\n')};`);
				yield* script(
					pg,
					`INSERT INTO terms (id, label, rate) VALUES
						(uuidv7(), 'low', '{"unit":"MONTHLY","amount":3000}'::jsonb),
						(uuidv7(), 'high', '{"unit":"MONTHLY","amount":6500}'::jsonb),
						(uuidv7(), 'custom', '{"unit":"CUSTOM","amount":"TBD","note":"plus bonus"}'::jsonb),
						(uuidv7(), 'empty', NULL);`
				);
				const labels = (where: { readonly [k: string]: unknown }) =>
					Effect.map(query(cat, pg, 'terms', { where, order_by: 'label', all: true }), (page) =>
						page.rows.map((row) => String(row['label']))
					);
				expect(yield* labels({ rate: { unit: { eq: 'MONTHLY' } } })).toEqual(['high', 'low']);
				// CUSTOM row has string 'TBD' in `amount`: CASE WHEN arm guard prevents float8 cast error
				expect(yield* labels({ rate: { MONTHLY: { amount: { gt: 5000 } } } })).toEqual(['high']);
				// negation inside MONTHLY excludes CUSTOM and null rows
				expect(yield* labels({ rate: { MONTHLY: { not: { amount: { eq: 3000 } } } } })).toEqual([
					'high'
				]);
				expect(yield* labels({ rate: { CUSTOM: { note: { like: '%bonus%' } } } })).toEqual([
					'custom'
				]);
				// unknown arm or discriminator value is refused at decode
				expect(
					(yield* Effect.flip(
						read(cat, 'terms', {
							where: { rate: { WEEKLY: { amount: { gt: 100 } } } },
							all: true
						})
					)).code
				).toBe('invalid');
				expect(
					(yield* Effect.flip(
						read(cat, 'terms', { where: { rate: { unit: { eq: 'WEEKLY' } } }, all: true })
					)).code
				).toBe('invalid');
			})
	);

	it.effect('matches normalized addresses through native text predicates', () =>
		Effect.gen(function* () {
			const cat = catalog_of(shop);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
			yield* script(
				pg,
				`INSERT INTO tenant (handle, name) VALUES
					('email', 'Person@Example.TEST'),
					('phone', '+82 (10) 1234-5678');`
			);
			const page = yield* query(cat, pg, 'tenant', {
				where: {
					or: [{ name: { folded: 'person@example.test' } }, { name: { digits: '821012345678' } }]
				},
				order_by: 'handle',
				all: true
			});
			expect(page.rows.map((row) => row['handle'])).toEqual(['email', 'phone']);
		})
	);

	it.effect('selects the first matching row per group before seeking the next page', () =>
		Effect.gen(function* () {
			const cat = catalog_of(shop);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
			yield* script(
				pg,
				`INSERT INTO environment (tenant, name, generation) VALUES
					('a', 'old', 1),
					('a', 'first', 3),
					('a', 'tie', 3),
					('b', 'old', 1),
					('b', 'current', 2),
					('b', 'excluded', 4);`
			);
			const spec = {
				first_per: ['tenant'],
				order_by: { generation: 'desc' },
				where: { generation: { lt: 4 } },
				limit: 1
			} as const;
			const first = yield* query(cat, pg, 'environment', spec);
			expect(first.rows.map((row) => [row['tenant'], row['name']])).toEqual([['a', 'first']]);
			expect(first.next).not.toBeNull();
			const second = yield* query(cat, pg, 'environment', {
				...spec,
				after: first.next ?? ''
			});
			expect(second.rows.map((row) => [row['tenant'], row['name']])).toEqual([['b', 'current']]);
			expect(second.next).toBeNull();
		})
	);

	it.effect(
		'sorts by where a period starts, counts by the whole of it, and never picks the first row per one',
		() =>
			Effect.gen(function* () {
				const bookings = schema({
					booking: table({
						audit: true,
						key: 'text',
						fields: {
							room: { kind: 'text' },
							stay: { kind: 'period', of: 'date', optional: true },
							terms: { kind: 'object', fields: { meals: { kind: 'text' } }, optional: true },
							paid: { kind: 'bool', default: false }
						}
					})
				});
				const cat = catalog_of(bookings);
				const pg = yield* database;
				yield* script(pg, `${(yield* build(bookings)).join(';\n')};`);
				yield* script(
					pg,
					`INSERT INTO booking (id, room, stay) VALUES
					('later', 'a', '[2026-10-02,2026-10-03)'),
					('unplanned', 'a', null),
					('earlier', 'a', '[2026-10-01,2026-12-01)');`
				);
				const ids = (dir: 'asc' | 'desc') =>
					query(cat, pg, 'booking', { order_by: { stay: dir }, all: true }).pipe(
						Effect.map((page) => page.rows.map((row) => row['id']))
					);
				expect(yield* ids('asc')).toEqual(['earlier', 'later', 'unplanned']);
				expect(yield* ids('desc')).toEqual(['unplanned', 'later', 'earlier']);
				const stays = yield* agg(cat, pg, 'booking', { by: 'stay', count: true, all: true });
				expect(stays.rows.map((row) => [obj(row['key'])['stay'], row['count']])).toEqual([
					[{ from: '2026-10-01', to: '2026-11-30' }, 1],
					[{ from: '2026-10-02', to: '2026-10-02' }, 1],
					[null, 1]
				]);
				// a stored object is one value too: a page of its groups goes on where the last one ended
				yield* script(pg, `UPDATE booking SET terms = '{"meals":"half"}' WHERE id <> 'later'`);
				const half = yield* agg(cat, pg, 'booking', { by: 'terms', count: true, limit: 1 });
				const none = yield* agg(cat, pg, 'booking', {
					by: 'terms',
					count: true,
					limit: 5,
					after: half.next ?? ''
				});
				expect([...half.rows, ...none.rows]).toEqual([
					{ key: { terms: { meals: 'half' } }, count: 2 },
					{ key: { terms: null }, count: 1 }
				]);
				for (const field of ['paid', 'terms'])
					expect(yield* failure(agg(cat, pg, 'booking', { max: [field] }))).toContain(
						`'${field}' cannot be aggregated`
					);
				expect(
					yield* failure(query(cat, pg, 'booking', { first_per: ['stay'], all: true }))
				).toContain("first_per 'stay' is a period");
			})
	);

	it.effect(
		'reads every relation kind in one statement: one, many, many-to-many, polymorphic, self',
		() =>
			Effect.gen(function* () {
				const cat = catalog_of(shop);
				const pg = yield* database;
				yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
				const customerId =
					required(
						(yield* exec(pg)({
							text: "INSERT INTO customer (id, code, name) VALUES (uuidv7(), 'C', 'C') RETURNING id",
							params: []
						}))[0]
					)['id'] ?? null;
				const orderId =
					required(
						(yield* exec(pg)({
							text: `INSERT INTO "order" (id, number, customer, placed_on, total)
								VALUES (uuidv7(), 'SO-9', $1, '2026-10-09', 9) RETURNING id`,
							params: [customerId]
						}))[0]
					)['id'] ?? null;
				yield* exec(pg)({
					text: `INSERT INTO line (id, "order", sku, qty) VALUES
						(uuidv7(), $1, 'A', 3),
						(uuidv7(), $1, 'B', 2)`,
					params: [orderId]
				});
				const tagId =
					required(
						(yield* exec(pg)({
							text: "INSERT INTO tag (id, label) VALUES (uuidv7(), 'rush') RETURNING id",
							params: []
						}))[0]
					)['id'] ?? null;
				yield* exec(pg)({
					text: 'INSERT INTO order_tag (id, "order", tag) VALUES (uuidv7(), $1, $2)',
					params: [orderId, tagId]
				});
				yield* exec(pg)({
					text: `INSERT INTO note (id, body, about__customer, about__order) VALUES
						(uuidv7(), 'on customer', $1, NULL),
						(uuidv7(), 'on order', NULL, $2)`,
					params: [customerId, orderId]
				});
				const bossId =
					required(
						(yield* exec(pg)({
							text: "INSERT INTO employee (id, name) VALUES (uuidv7(), 'Boss') RETURNING id",
							params: []
						}))[0]
					)['id'] ?? null;
				yield* exec(pg)({
					text: "INSERT INTO employee (id, name, manager) VALUES (uuidv7(), 'Ann', $1)",
					params: [bossId]
				});

				const page = yield* query(cat, pg, 'order', {
					where: { number: { eq: 'SO-9' } },
					select: { number: true },
					with: {
						customer: { select: { code: true } },
						lines: { order_by: { sku: 'asc' }, limit: 10, select: { sku: true, qty: true } },
						tags: { all: true, select: { label: true } },
						notes: { all: true, select: { body: true } }
					},
					limit: 1
				});
				const row = required(page.rows[0]);
				expect(obj(row['customer'])['code']).toBe('C');
				expect(list(row['lines']).map((line) => [line['sku'], line['qty']])).toEqual([
					['A', 3],
					['B', 2]
				]);
				expect(list(row['tags']).map((tag) => tag['label'])).toEqual(['rush']);
				expect(list(row['notes']).map((note) => note['body'])).toEqual(['on order']);

				const notes = yield* query(cat, pg, 'note', {
					with: { about: { select: { id: true } } },
					order_by: 'body',
					all: true
				});
				expect(notes.rows.map((note) => obj(note['about'])['model'])).toEqual([
					'customer',
					'order'
				]);

				const team = yield* query(cat, pg, 'employee', {
					where: { manager: { is_null: true } },
					with: { reports: { all: true } },
					all: true
				});
				expect(list(required(team.rows[0])['reports']).map((report) => report['name'])).toEqual([
					'Ann'
				]);
			})
	);

	it.effect('gets by key across text, uuid, natural and composite keys', () =>
		Effect.gen(function* () {
			const declaration = schema({
				item: table({ key: 'text', fields: { name: { kind: 'text' } } }),
				tenant: shop.tables.tenant,
				environment: shop.tables.environment,
				customer: shop.tables.customer
			});
			const cat = catalog_of(declaration);
			const pg = yield* database;
			yield* script(pg, `${(yield* build(declaration)).join(';\n')};`);
			yield* script(
				pg,
				`INSERT INTO item (id, name) VALUES ('a', 'Alpha'), ('b', 'Beta');
				INSERT INTO tenant (handle, name) VALUES ('acme', 'Acme');
				INSERT INTO environment (tenant, name) VALUES ('acme', 'main'), ('acme', 'dev');`
			);
			const customerId = String(
				required(
					(yield* exec(pg)({
						text: "INSERT INTO customer (id, code, name) VALUES (uuidv7(), 'C', 'Acme') RETURNING id",
						params: []
					}))[0]
				)['id']
			);

			const textGets = yield* exec(pg)(
				yield* compile_gets(cat, 'item', ['b', 'missing', 'a'], { fields: null, relations: {} })
			);
			// every row found, once, in no order: its caller finds each by its id
			expect(
				textGets
					.map((row) => row['j'])
					.toSorted((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))
			).toEqual([
				{ id: 'a', name: 'Alpha' },
				{ id: 'b', name: 'Beta' }
			]);
			const uuidGets = yield* exec(pg)(
				yield* compile_gets(cat, 'customer', [customerId, 'not-a-uuid'], {
					fields: ['code', 'name'],
					relations: {}
				})
			);
			expect(uuidGets.map((row) => row['j'])).toEqual([
				{ id: customerId, code: 'C', name: 'Acme' }
			]);
			// natural and composite keys are read by their key fields rather than `compile_gets`
			expect(
				(yield* Effect.flip(compile_gets(cat, 'tenant', ['acme'], { fields: null, relations: {} })))
					.code
			).toBe('invalid');
			expect(
				(yield* Effect.flip(
					compile_gets(cat, 'environment', ['acme'], { fields: null, relations: {} })
				)).code
			).toBe('invalid');

			const env = yield* query(cat, pg, 'environment', {
				where: { tenant: { eq: 'acme' }, name: { eq: 'dev' } },
				limit: 1
			});
			expect(env.rows).toEqual([{ tenant: 'acme', name: 'dev', generation: 0, deleted_at: null }]);
			const gone = yield* query(cat, pg, 'environment', {
				where: { tenant: { eq: 'acme' }, name: { eq: 'gone' } },
				limit: 1
			});
			expect(gone.rows).toEqual([]);
			const tenant = yield* query(cat, pg, 'tenant', {
				where: { handle: { eq: 'acme' } },
				limit: 1
			});
			expect(tenant.rows).toEqual([{ handle: 'acme', name: 'Acme' }]);
		})
	);

	it.effect(
		'filters inline paths and list quantifiers, sorts by inline path, and refuses malformed reads',
		() =>
			Effect.gen(function* () {
				const cat = catalog_of(shop);
				const pg = yield* database;
				yield* script(pg, `${(yield* build(shop)).join(';\n')};`);
				const customerId =
					required(
						(yield* exec(pg)({
							text: "INSERT INTO customer (id, code, name) VALUES (uuidv7(), 'C', 'C') RETURNING id",
							params: []
						}))[0]
					)['id'] ?? null;
				yield* exec(pg)({
					text: `INSERT INTO "order" (id, number, customer, placed_on, total, address, events) VALUES
						(uuidv7(), 'SO-1', $1, '2026-10-01', 1, '{"city":"Singapore","floor":1}'::jsonb, '[{"at":"2026-10-01T00:00:00.000Z","what":"placed"}]'::jsonb),
						(uuidv7(), 'SO-2', $1, '2026-10-01', 2, '{"city":"Penang","floor":2}'::jsonb, '[{"at":"2026-10-01T00:00:00.000Z","what":"placed"},{"at":"2026-10-01T00:00:00.000Z","what":"shipped"}]'::jsonb)`,
					params: [customerId]
				});
				const penang = yield* query(cat, pg, 'order', {
					where: { address: { city: { eq: 'Penang' } } },
					all: true
				});
				expect(penang.rows.map((order) => order['number'])).toEqual(['SO-2']);
				const high = yield* query(cat, pg, 'order', {
					where: { address: { floor: { gte: 2 } } },
					all: true
				});
				expect(high.rows.map((order) => order['number'])).toEqual(['SO-2']);
				const shipped = yield* query(cat, pg, 'order', {
					where: { events: { some: { what: { eq: 'shipped' } } } },
					all: true
				});
				expect(shipped.rows.map((order) => order['number'])).toEqual(['SO-2']);
				const none = yield* query(cat, pg, 'order', {
					where: { events: { none: { what: { eq: 'shipped' } } } },
					all: true
				});
				expect(none.rows.map((order) => order['number'])).toEqual(['SO-1']);
				const byCity = yield* query(cat, pg, 'order', {
					order_by: { 'address.city': 'asc' },
					all: true
				});
				expect(byCity.rows.map((order) => obj(order['address'])['city'])).toEqual([
					'Penang',
					'Singapore'
				]);

				// malformed read literals are refused with their path
				expect(
					yield* failure(read(cat, 'order', { where: { nope: { eq: 1 } }, all: true }))
				).toContain("where.nope: unknown field 'nope' on 'order'");
				expect(
					yield* failure(read(cat, 'order', { where: { $or: { eq: 1 } }, all: true }))
				).toContain("where.$or: '$or' is written 'or', no $");
				expect(
					yield* failure(read(cat, 'order', { where: { customer: { some: {} } }, all: true }))
				).toContain('where.customer.some');
				expect(
					yield* failure(read(cat, 'order', { where: { total: { eq: 'x' } }, all: true }))
				).toContain("'total' takes a decimal");
			})
	);
});
