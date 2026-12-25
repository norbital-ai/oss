import { required } from './support/required.ts';
// `tools.read` in a script: a joined record answers each field and join its own model's read gives the person, though
// the layer it is joined by declares less. The rows, and what a person may not read, come from a real database.
import { randomUUID } from 'node:crypto';
import type { AiEvent, AiResponse } from '@norbital-ai/host-api';
import { Port } from '@norbital-ai/host-api';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema, Stream } from 'effect';
import type { Json } from '../src/decl/values.ts';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { desk, shop } from './support/shop.ts';

const reply = (content: string, tool_calls: AiResponse['tool_calls'] = []): AiResponse => ({
	content,
	tool_calls,
	finish: tool_calls.length > 0 ? 'tool' : 'stop',
	usage: { input: 1, output: 1 }
});

/** The answer a script of `member`'s assistant gets for `request`. */
const asked = Effect.fnUntraced(function* (manifest: EngineManifest = shop) {
	const queue: AiResponse[] = [];
	const context = yield* Layer.build(
		TestWorkspace.layer({
			manifest,
			now: '2026-02-01T00:00:00.000Z',
			ports: Layer.succeed(Ai, {
				ask: respond_system_1,
				maxChoices: undefined,
				models: ['default'],
				deciders: Effect.succeed({ models: [], default: '' }),
				catalog: Port.unavailable('ai.catalog'),
				embed: () => Port.unavailable('ai.embed'),
				infer: () =>
					Stream.sync((): AiEvent => ({ _tag: 'Response', response: queue.shift() ?? reply('done') }))
			})
		})
	);
	const t = Context.get(context, TestWorkspace),
		agent = Context.get(context, Agents);
	const script = Effect.fnUntraced(function* (member: string, code: string) {
		queue.push(
			reply('', [{ id: randomUUID(), name: 'run_js', input: { code } }]),
			reply('done')
		);
		const conversation = yield* agent.start({ owner: member });
		yield* agent.post({ conversation, as: { member }, text: 'read' });
		yield* agent.drain(conversation);
		// (a script that writes several records waits for its person, who agrees)
		const held = (yield* agent.transcript(conversation)).find(({ state }) => state === 'confirm');
		if (held !== undefined) yield* agent.confirm(held.id, true, required(yield* new Authorities(manifest, 'test').member(t.db, 'bootstrap', member)));
		const rows = yield* agent.transcript(conversation);
		return JSON.stringify(required(rows.find(({ role }) => role === 'tool')).content);
	});
	const read = (member: string, request: Json) =>
		script(member, `return await tools.read({ request: ${JSON.stringify(request)} });`);
	return { t, read, script };
});

/** `asked` over two orders, one of bowls from a depot and one of cups, with an administrator and a clerk to ask. */
const stocked = Effect.gen(function* () {
	const { t, read, script } = yield* asked();
	const [admin, clerk] = [randomUUID(), randomUUID()];
	yield* t.db.write({
		text: "INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,'admin@x.test','Admin',true,'staff'), ($2,'clerk@x.test','Clerk',false,'staff')",
		params: [admin, clerk]
	});
	const team = randomUUID();
	yield* t.db.write({
		text: "INSERT INTO sys_team (id, name, policies) VALUES ($1,'Clerks',ARRAY['clerk'])",
		params: [team]
	});
	yield* t.db.write({ text: 'UPDATE sys_user SET team = $1 WHERE id = $2', params: [team, clerk] });
	const [maker, depot, bowl, cup, first, second] = Array.from({ length: 6 }, () => randomUUID());
	for (const [text, ...params] of [
		["INSERT INTO makers (id, name, country) VALUES ($1,'Kiln','SG')", maker],
		["INSERT INTO depots (id, name) VALUES ($1,'North')", depot],
		["INSERT INTO products (id, code, name, spec, maker) VALUES ($1,'P-1','Bowl','20 cm',$3), ($2,'P-2','Cup','8 cm',$3)", bowl, cup, maker],
		["INSERT INTO orders (id, title, net, depot) VALUES ($1,'First',5,$3), ($2,'Second',7,NULL)", first, second, depot],
		['INSERT INTO lines (id, "order", product, quantity) VALUES (gen_random_uuid(),$1,$3,1), (gen_random_uuid(),$1,$3,2), (gen_random_uuid(),$2,$4,3)', first, second, bowl, cup]
	] as const)
		yield* t.db.write({ text, params: params.map((id) => required(id)) });
	return { t, read, script, admin, clerk };
});

it.live('a joined record answers what its own read gives, and refuses what the person may not read', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { read, admin, clerk } = yield* stocked;
			const whole = yield* read(admin, {
				orders: {
					fields: ['title'],
					order_by: { title: 'asc' },
					depot: { fields: ['name'] },
					lines: {
						fields: ['quantity'],
						order_by: { quantity: 'asc' },
						product: { fields: ['code', 'name'], maker: { fields: ['name', 'country'] } }
					}
				}
			});
			for (const part of ['"name":"North"', '"depot":null', '"name":"Bowl"', '"code":"P-2"', '"country":"SG"'])
				expect(whole.replaceAll('\\', '')).toContain(part);
			// a named output answers its model's other fields
			expect(
				(yield* read(admin, { orders: { output: 'brief', fields: ['title', 'net'], order_by: { title: 'asc' } } })).replaceAll('\\', '')
			).toMatch(/"title":"First".*"net":"?5/);

			// the clerk reads products of one code alone: the layer still answers what it declares, the rest is refused
			const own = { fields: ['quantity'], product: { fields: ['code', 'name'] } };
			expect(yield* read(clerk, { orders: { where: { title: { eq: 'First' } }, lines: own } })).toContain('Bowl');
			const hidden = yield* read(clerk, { orders: { lines: own } });
			expect(hidden).toContain('1 of the products rows at orders.lines.product are not yours to read: leave name out there.');
			expect(hidden).not.toContain('Cup');
			// a model the clerk does not read at all joins nowhere
			expect(yield* read(clerk, { orders: { depot: { fields: ['name'] } } })).not.toContain('North');
		})
	)
);

it.live('a record lists the rows that link to it, or their totals, though no layer joins them', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { read, admin, clerk } = yield* stocked;
			const rows = (member: string, request: Json) =>
				Effect.map(read(member, request), (answer) => answer.replaceAll('\\', ''));
			// lines link to a product, and orders to a depot, by no name of the other side
			const listed = yield* rows(admin, {
				products: {
					fields: ['name'],
					order_by: { name: 'asc' },
					lines: { fields: ['quantity'], order_by: { quantity: 'desc' }, order: { fields: ['title'] } }
				}
			});
			expect(listed).toMatch(/"name":"Bowl","lines":\[\{[^[]*"quantity":2[^[]*"quantity":1[^[]*\]/);
			expect(listed).toMatch(/"name":"Cup","lines":\[\{[^[]*"title":"Second"[^[]*\]/);
			expect(listed).not.toContain('"product"');
			// each row's own limit and filter, and one with none
			const some = yield* rows(admin, {
				products: { fields: ['name'], order_by: { name: 'asc' }, lines: { where: { quantity: { lt: 3 } }, order_by: { quantity: 'asc' }, limit: 1 } }
			});
			expect(some).toMatch(/"name":"Bowl","lines":\[\{[^[]*"quantity":1[^[]*\]/);
			expect(some).not.toContain('"quantity":2');
			expect(some).toContain('"name":"Cup","lines":[]');
			// totals of each, by a field and whole
			const totals = yield* rows(admin, {
				products: { fields: ['name'], order_by: { name: 'asc' }, lines: { where: { quantity: { lt: 3 } }, aggregate: { count: true, sum: ['quantity'] } } }
			});
			expect(totals).toMatch(/"name":"Bowl","lines":\{"sum":\{"quantity":"?3"?\},"count":2\}/);
			expect(totals).toMatch(/"name":"Cup","lines":\{"count":0,"sum":\{"quantity":null\}\}/);
			expect(
				yield* rows(admin, { products: { fields: ['name'], lines: { aggregate: { count: true, by: ['quantity'] } } } })
			).toMatch(/"name":"Cup","lines":\[\{"key":\{"quantity":3\},"count":1\}\]/);
			// below a joined record, at any depth
			expect(
				yield* rows(admin, { makers: { fields: ['name'], products: { fields: ['code'], lines: { fields: ['quantity'] } } } })
			).toMatch(/"name":"Kiln","products":\[.*"code":"P-1".*"lines":\[\{.*"quantity":/);
			// the clerk reads no line on its own
			expect(yield* rows(clerk, { products: { fields: ['name'], lines: { fields: ['quantity'] } } })).toContain("tools.read.products has no 'lines'");
		})
	)
);

it.live('a record is filtered by the rows that link to it, though no layer lists them', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, read, admin, clerk } = yield* stocked;
			yield* t.db.write({
				text: "INSERT INTO products (id, code, name, spec, maker) SELECT gen_random_uuid(), 'P-3', 'Plate', '30 cm', id FROM makers",
				params: []
			});
			const names = (member: string, where: Json) =>
				Effect.map(read(member, { products: { fields: ['name'], where } }), (answer) =>
					['Bowl', 'Cup', 'Plate'].filter((name) => answer.includes(name))
				);
			// a bowl stands on two lines (1 and 2 of it), a cup on one (3), a plate on none
			for (const [lines, found] of [
				[{ none: {} }, ['Plate']],
				[{ some: {} }, ['Bowl', 'Cup']],
				[{ some: { quantity: { gt: 1 } } }, ['Bowl', 'Cup']],
				[{ none: { quantity: { gt: 1 } } }, ['Plate']],
				[{ every: { quantity: { gt: 1 } } }, ['Cup', 'Plate']],
				[{ count: { gte: 2 } }, ['Bowl']],
				[{ count: { lt: 2 } }, ['Cup', 'Plate']],
				[{ count: { eq: 0 } }, ['Plate']],
				// by what a line's own links hold
				[{ some: { order: { is: { title: { eq: 'Second' } } } } }, ['Cup']],
				[{ some: { quantity: { gt: 1 } }, count: { gte: 2 } }, ['Bowl']]
			] satisfies [Json, string[]][])
				expect(yield* names(admin, { lines }), JSON.stringify(lines)).toEqual(found);
			// beside its own fields, and within or, and, not
			expect(yield* names(admin, { lines: { some: {} }, code: { eq: 'P-2' } })).toEqual(['Cup']);
			expect(yield* names(admin, { or: [{ lines: { none: {} } }, { code: { eq: 'P-1' } }] })).toEqual(['Bowl', 'Plate']);
			expect(yield* names(admin, { not: { lines: { none: {} } } })).toEqual(['Bowl', 'Cup']);
			// two links away: a maker of a product nobody ordered, and a depot by its orders
			expect(yield* read(admin, { makers: { fields: ['name'], where: { products: { some: { lines: { none: {} } } } } } })).toContain('Kiln');
			expect(yield* read(admin, { depots: { fields: ['name'], where: { orders: { some: { net: { gt: 6 } } } } } })).not.toContain('North');
			// a total of those rows, and a list below a joined record
			expect(
				(yield* read(admin, { products: { aggregate: { count: true }, where: { lines: { none: {} } } } })).replaceAll('\\', '')
			).toContain('"count":1');
			expect(
				yield* read(admin, { makers: { fields: ['name'], products: { fields: ['name'], where: { lines: { none: {} } } } } })
			).not.toContain('Bowl');
			// the clerk reads no line on its own, so none filters
			expect(yield* read(clerk, { products: { fields: ['name'], where: { lines: { none: {} } } } })).toContain('error');
		})
	)
);

it.live('a link is filtered by what its own read gives, and finds only what the person may read', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { read, admin, clerk } = yield* stocked;
			const titles = (member: string, where: Json) =>
				Effect.map(read(member, { orders: { fields: ['title'], where } }), (answer) =>
					['First', 'Second'].filter((title) => answer.includes(title))
				);
			const cup: Json = { lines: { some: { product: { is: { name: { eq: 'Cup' } } } } } };
			// the layer joins a product by its code alone
			expect(yield* titles(admin, cup)).toEqual(['Second']);
			expect(yield* titles(admin, { not: cup })).toEqual(['First']);
			expect(yield* titles(admin, { or: [cup, { title: { eq: 'First' } }] })).toEqual(['First', 'Second']);
			// no layer joins a depot at all, and a product's maker answers its name alone
			expect(yield* titles(admin, { depot: { is: { name: { eq: 'North' } } } })).toEqual(['First']);
			// (an order without a depot is not one of the North depot)
			expect(yield* titles(admin, { not: { depot: { is: { name: { eq: 'North' } } } } })).toEqual(['Second']);
			expect(
				yield* titles(admin, { lines: { some: { product: { is: { maker: { is: { country: { eq: 'MY' } } } } } } } })
			).toEqual([]);
			const bowls = yield* read(admin, {
				orders: {
					fields: ['title'],
					lines: { where: { product: { is: { name: { eq: 'Bowl' } } } }, aggregate: { count: true } }
				}
			});
			expect(bowls.replaceAll('\\', '')).toContain('"lines":{"count":2},"title":"First"');

			// the layer lists a line without its order: some, none or every line is filtered by it, and so are the lines answered
			const larger: Json = { quantity: { gt: 1 }, order: { is: { net: { lt: 6 } } } };
			expect(yield* titles(admin, { lines: { some: larger } })).toEqual(['First']);
			expect(yield* titles(admin, { lines: { none: larger } })).toEqual(['Second']);
			expect(yield* titles(admin, { lines: { every: larger } })).toEqual([]);
			const listed = yield* read(admin, { orders: { fields: ['title'], lines: { fields: ['quantity'], where: larger } } });
			expect(listed.replaceAll('\\', '')).toMatch(/"title":"First","lines":\[\{[^{}]*"quantity":2\}\]/);
			expect(listed.replaceAll('\\', '')).toContain('"title":"Second","lines":[]');
			const totals = yield* read(admin, { orders: { fields: ['title'], lines: { where: larger, aggregate: { count: true } } } });
			expect(totals.replaceAll('\\', '')).toContain('"title":"First","lines":{"count":1}');

			// orders with a depot, the link held as a record would be
			expect(yield* titles(admin, { depot: { is: { is_null: false } } })).toEqual(yield* titles(admin, { depot: { is_null: false } }));
			expect(yield* titles(admin, { depot: { is: { is_null: true } } })).toEqual(yield* titles(admin, { depot: { is_null: true } }));

			// the clerk reads products of one code: what they may not read matches nothing, by name or by its absence
			expect(yield* titles(clerk, cup)).toEqual([]);
			expect(yield* titles(clerk, { lines: { some: { product: { is: { name: { eq: 'Bowl' } } } } } })).toEqual(['First']);
			// a model they do not read at all filters nothing
			expect(yield* read(clerk, { orders: { where: { depot: { is: { name: { eq: 'North' } } } } } })).not.toContain('First');
		})
	)
);

it.live('a filter reads a day named for a time as that whole day in the workspace\'s zone, and one value for a list as one it holds', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, read } = yield* asked({
				...shop,
				workspace: { ...shop.workspace, tz: 'Asia/Singapore' },
				models: {
					...shop.models,
					orders: {
						...shop.models.orders,
						fields: {
							...shop.models.orders.fields,
							tags: { kind: 'text', many: true, default: [] },
							slot: { kind: 'period', of: 'instant', optional: true },
							stay: { kind: 'period', of: 'date', optional: true }
						}
					}
				}
			});
			const [admin, depot] = [randomUUID(), randomUUID()];
			for (const [text, ...params] of [
				["INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,'admin@x.test','Admin',true,'staff')", admin],
				["INSERT INTO depots (id, name, created_at) VALUES ($1,'North','2026-07-18T16:00:00Z')", depot],
				[
					`INSERT INTO orders (id, title, net, tags, depot, created_at) VALUES
						(gen_random_uuid(),'eve',1,'{}',NULL,'2026-07-18T15:59:59Z'), (gen_random_uuid(),'dawn',1,'{rush}',$1,'2026-07-18T16:00:00Z'),
						(gen_random_uuid(),'dusk',1,'{gift,rush}',NULL,'2026-07-19T15:59:59Z'), (gen_random_uuid(),'after',1,'{gift}',NULL,'2026-07-19T16:00:00Z')`,
					depot
				]
			] as const)
				yield* t.db.write({ text, params: params.map((id) => required(id)) });
			const titles = (where: Json) =>
				Effect.map(read(admin, { orders: { fields: ['title'], where } }), (answer) =>
					['eve', 'dawn', 'dusk', 'after'].filter((title) => answer.replaceAll('\\', '').includes(`"title":"${title}"`))
				);
			const day = '2026-07-19';
			for (const [held, found] of [
				[day, ['dawn', 'dusk']],
				[{ eq: day }, ['dawn', 'dusk']],
				[{ gte: day }, ['dawn', 'dusk', 'after']],
				[{ gt: day }, ['after']],
				[{ lt: day }, ['eve']],
				[{ lte: day }, ['eve', 'dawn', 'dusk']],
				[{ gte: day, lte: day }, ['dawn', 'dusk']],
				[{ gte: day, lt: '2026-07-19T15:59:59Z' }, ['dawn']]
			] as const)
				expect(yield* titles({ created_at: held }), JSON.stringify(held)).toEqual(found);
			// through a link, and beside another filter
			expect(yield* titles({ depot: { is: { created_at: { eq: day } } } })).toEqual(['dawn']);
			expect(yield* titles({ not: { or: [{ created_at: { lt: day } }, { title: { eq: 'dusk' } }] } })).toEqual(['dawn', 'after']);
			for (const held of ['rush', { eq: 'rush' }, { has: 'rush' }])
				expect(yield* titles({ tags: held }), JSON.stringify(held)).toEqual(['dawn', 'dusk']);
			expect(yield* titles({ tags: { eq: ['gift', 'rush'] } })).toEqual(['dusk']);
			// a period is held to a day the same way, and one of days to the day an instant falls on
			yield* t.db.write({ text: "UPDATE orders SET slot = tstzrange(created_at, created_at + interval '1 second'), stay = daterange('2026-07-19','2026-07-21') WHERE title <> 'eve'", params: [] });
			for (const [where, found] of [
				[{ slot: { contains: day } }, ['dawn', 'dusk']],
				[{ slot: { starts_within: { start: day, end: '2026-07-20' } } }, ['dawn', 'dusk']],
				[{ slot: { overlaps: { from: day, to: day } } }, ['dawn', 'dusk']],
				[{ slot: { contains: '2026-07-18T16:00:00Z' } }, ['dawn']],
				[{ stay: { contains: '2026-07-20T15:59:59Z' } }, ['dawn', 'dusk', 'after']],
				[{ stay: { contains: '2026-07-20T16:00:00Z' } }, []],
				[{ stay: { overlaps: { start: '2026-07-01', end: '2026-07-19T16:00:00Z' } } }, ['dawn', 'dusk', 'after']]
			] as const)
				expect(yield* titles(where), JSON.stringify(where)).toEqual(found);
			// an order in words
			for (const order_by of ['title desc', '-title', ['title desc']])
				expect(yield* read(admin, { orders: { fields: ['title'], order_by, limit: 1 } }), JSON.stringify(order_by)).toMatch(/title\W+eve/);
			// one of several has no such reading
			for (const held of [{ in: [day] }, { lte: '9999-12-31' }])
				expect(yield* read(admin, { orders: { where: { created_at: held } } }), JSON.stringify(held)).toContain('takes an ISO instant');
		})
	)
);

it.live('a read of more rows than a page holds answers its first page, and says so unless the script reads on', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, script, admin } = yield* stocked;
			yield* t.db.write({
				text: "INSERT INTO products (id, code, name, spec, maker) SELECT gen_random_uuid(), 'X-' || n, 'Plate', '', (SELECT id FROM makers) FROM generate_series(1, 10001) n",
				params: []
			});
			const said = 'products: the first 10000 of 10003 rows alone were read';
			expect(
				yield* script(admin, "const r = await tools.read({ request: { products: { fields: ['code'] } } }); return r.products.rows.length;")
			).toContain(said);
			const whole = yield* script(
				admin,
				"let after, count = 0; do { const r = await tools.read({ request: { products: { fields: ['code'], ...(after ? { after } : {}) } } }); count += r.products.rows.length; after = r.products.next; } while (after); return { count };"
			);
			expect(whole).toContain('10003');
			expect(whole).not.toContain('alone were read');
			// a limit the script states is what it asked for
			expect(
				yield* script(admin, "const r = await tools.read({ request: { products: { fields: ['code'], limit: 5 } } }); return r.products.rows.length;")
			).not.toContain('alone were read');
		})
	)
);

/** The shop, whose orders are each priced in a currency of their own. */
const abroad: EngineManifest = {
	...shop,
	models: {
		...shop.models,
		orders: {
			...shop.models.orders,
			fields: {
				...shop.models.orders.fields,
				price: { kind: 'money', currency: 'currency', optional: true },
				currency: { kind: 'currency' }
			}
		}
	}
};
it.live('a total over several currencies says each one, and the answer says why', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, script } = yield* asked(abroad);
			const admin = randomUUID();
			yield* t.db.write({
				text: "INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,'admin@x.test','Admin',true,'staff')",
				params: [admin]
			});
			yield* t.db.write({
				text: "INSERT INTO orders (id, title, net, price, currency) VALUES (gen_random_uuid(),'A',1,10,'SGD'), (gen_random_uuid(),'A',1,5,'SGD'), (gen_random_uuid(),'A',1,3,'USD'), (gen_random_uuid(),'B',1,7,'USD'), (gen_random_uuid(),'C',1,NULL,'SGD')",
				params: []
			});
			const totals = (aggregate: string, rest = '') =>
				Effect.map(
					script(admin, `const r = await tools.read({ request: { orders: { aggregate: ${aggregate}${rest} } } }); return r.orders;`),
					(answer) => answer.replaceAll('\\', '')
				);
			const whole = yield* totals("{ count: true, sum: ['price', 'net'] }");
			expect(whole).toMatch(/"price":"15(\.0+)? SGD, 10(\.0+)? USD"/);
			expect(whole).toContain('orders: price is in several currencies');
			const grouped = yield* totals("{ count: true, sum: ['price'], max: ['price'], by: ['title'] }");
			for (const part of [/"title":"A"\}.*?"max":\{"price":"10(\.0+)? SGD, 3(\.0+)? USD"\}/, /"price":"7(\.0+)? USD"/, /"price":null/])
				expect(grouped).toMatch(part);
			// grouped by it, or held to one, an amount is a number again
			for (const one of [yield* totals("{ sum: ['price'], by: ['title', 'currency'] }"), yield* totals("{ sum: ['price'] }", ", where: { currency: { eq: 'SGD' } }")]) {
				expect(one).toMatch(/"price":"15(\.0+)?"/);
				expect(one).not.toContain('several currencies');
			}
		})
	)
);
it.live('a request a script builds as it runs is read past what no aggregate takes, and its totals are read as a page', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { script, admin } = yield* stocked;
			// (the check sees no such request: its names are worked out as the script runs)
			const answer = yield* script(
				admin,
				`const req = {};
['orders', 'lines'].forEach((model, i) => { req[\`s\${i}\`] = { model, fields: ['id'], aggregate: { count: true } }; });
const a = await tools.read({ request: req });
return [0, 1].map((i) => [a[\`s\${i}\`].rows[0]?.count, a[\`s\${i}\`]]);`
			);
			expect(answer.replaceAll(/\\n|\s/g, '')).toMatch(/"result":(?:")?\[\[2,\{\\*"count\\*":2\}\]/);
		})
	)
);
it.live('totals are grouped by what a link leads to, though no layer joins it, at any depth', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, read, admin, clerk } = yield* stocked;
			const totals = (member: string, model: string, aggregate: Json, rest: { readonly [key: string]: Json } = {}) =>
				Effect.map(read(member, { [model]: { aggregate, ...rest } }), (answer) => answer.replaceAll('\\', ''));
			const orders = yield* totals(admin, 'orders', { count: true, sum: ['net'], by: ['depot.name'] });
			expect(orders).toMatch(/"key":\{"depot\.name":"North"\},"count":1,"sum":\{"net":"5"\}/);
			// (an order of no depot is a group of its own)
			expect(orders).toMatch(/"key":\{"depot\.name":null\},"count":1,"sum":\{"net":"7"\}/);
			// two products of one maker are one group, each measure taken over the rows of both
			const lines = yield* totals(admin, 'lines', { count: true, sum: ['quantity'], avg: ['quantity'], min: ['quantity'], max: ['quantity'], by: ['product.maker.name'] });
			expect(lines).toMatch(
				/"key":\{"product\.maker\.name":"Kiln"\},"count":3,"sum":\{"quantity":"6"\},"avg":\{"quantity":"2"\},"min":\{"quantity":1\},"max":\{"quantity":3\}/
			);
			expect(lines).toMatch(/"total":1\b/);
			// beside a field of its own, and of the rows a filter leaves
			const own = yield* totals(admin, 'lines', { count: true, by: ['quantity', 'product.maker.name'] }, { where: { quantity: { gt: 1 } } });
			expect(own).toMatch(/"quantity":2,"product\.maker\.name":"Kiln"\},"count":1/);
			expect(own).not.toContain('"quantity":1,');
			// a second maker is a second group
			const [maker, plate, order] = [randomUUID(), randomUUID(), randomUUID()];
			for (const [text, ...params] of [
				["INSERT INTO makers (id, name, country) VALUES ($1,'Wheel','JP')", maker],
				["INSERT INTO products (id, code, name, spec, maker) VALUES ($1,'P-9','Plate','',$2)", plate, maker],
				["INSERT INTO orders (id, title, net) VALUES ($1,'Third',1)", order],
				['INSERT INTO lines (id, "order", product, quantity) VALUES (gen_random_uuid(),$1,$2,10)', order, plate]
			] as const)
				yield* t.db.write({ text, params });
			const both = yield* totals(admin, 'lines', { count: true, sum: ['quantity'], by: ['product.maker.name'] });
			expect(both).toMatch(/"Kiln"\},"count":3,"sum":\{"quantity":"6"\}/);
			expect(both).toMatch(/"Wheel"\},"count":1,"sum":\{"quantity":"10"\}/);
			// what a person may not read groups nothing for them
			expect(yield* totals(clerk, 'orders', { count: true, by: ['depot.name'] })).not.toContain('North');
		})
	)
);

it.live('one read refused among several leaves the others answered and says so; a script that writes is refused', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, script, admin } = yield* stocked;
			const asked = `const names = ['orders', 'ghosts']; const request = {}; for (const name of names) request[name] = { fields: ['title', 'shade'], order_by: { title: 'asc' } };
const r = await tools.read({ request });`;
			const some = (yield* script(admin, `${asked} return names.map((name) => [name, r[name].rows.length]);`)).replaceAll('\\', '');
			expect(some).toMatch(/"orders",\s*(?:n\s*)?2/);
			expect(some).toContain("orders: its rows have no 'shade', so they are here without it.");
			expect(some).toContain('ghosts was refused, so it has no rows here, which says nothing of the data');
			// (nothing is written by an answer that lacks a part)
			const wrote = yield* script(admin, `${asked} return await tools.act({ acts: { 'orders.create': [{ title: 'Copy ' + r[names[1]].rows.length, net: 1 }] } });`);
			expect(wrote).toContain('ghosts was refused');
			expect(yield* t.db.rows(Schema.Struct({ title: Schema.String }), { text: "SELECT title FROM orders WHERE title LIKE 'Copy%'", params: [] })).toEqual([]);
			// a system table is read by its id as any other
			expect(yield* script(admin, `const [one] = (await tools.read({ request: { sys_user: { fields: ['name'] }, orders: {} } })).sys_user.rows; return (await tools.read({ request: { sys_user: { where: { id: { eq: one.id } }, fields: ['name'] }, orders: { limit: 1 } } })).sys_user.rows.length;`)).toMatch(/"result":(?:\\?")?1/);
			// a failure the script took is said, unless it says so itself
			const taken = (rest: string) => script(admin, `let said = 'none'; try { const name = 'ghosts'; await tools.read({ request: { [name]: {} } }); } catch (e) { ${rest} } return said;`);
			expect(yield* taken('')).toContain('The script went on past a call that failed: read: ');
			expect(yield* taken('said = e.message;')).not.toContain('went on past');
		})
	)
);

it.live('a model with no search index is searched by its words, and says so', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { read, admin } = yield* stocked;
			const found = (yield* read(admin, { products: { search: 'bowl', fields: ['name'] } })).replaceAll('\\', '');
			expect(found).toContain('"name":"Bowl"');
			expect(found).not.toContain('"name":"Cup"');
			// (options given as nothing ask for nothing)
			expect(yield* read(admin, { products: { search: null, where: null, limit: null, fields: ['name'] } })).toContain('Cup');
		})
	)
);

it.live("a filter finds a record by its links' ids as they are said, by what is no id, and by the name of a file it holds", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, script } = yield* asked(desk);
			const [admin, depot, first, second, noted, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
			for (const [text, ...params] of [
				["INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,'admin@x.test','Ada',true,'staff')", admin],
				["INSERT INTO depots (id, name) VALUES ($1,'North')", depot],
				["INSERT INTO orders (id, title, net, depot, standing) VALUES ($1,'First',5,$3,'open'), ($2,'Second',7,NULL,'open')", first, second, depot],
				[
					`INSERT INTO notes (id, body, about__orders, paper) VALUES
						($1,'Seen',$3,jsonb_build_object('id','0198b2f0-0000-7000-8000-000000000009','name','PHOTO-0351.jpg','mime','image/jpeg','size',1)),
						($2,'Plain',$3,NULL)`,
					noted,
					other,
					first
				]
			] as const)
				yield* t.db.write({ text, params });
			// (put together as it goes, so that the read is given it as it stands)
			const found = (model: string, where: Json) =>
				Effect.map(
					script(admin, `const where = JSON.parse(${JSON.stringify(JSON.stringify(where))}); return (await tools.read({ request: { ${model}: { where, fields: ['${model === 'orders' ? 'title' : 'body'}'] } } })).${model}.rows;`),
					(text) => text.replaceAll('\\', '')
				);
			for (const [where, said] of [
				[{ depot_id: { in: [depot] } }, "'depot_id' is depot"],
				[{ depot: { id: { in: [depot] } } }, 'a filter by depot takes its id itself'],
				[{ or: [{ title: { like: 'F%' } }, { id: { eq: '0351' } }] }, '"0351" is no id, so no record has it'],
				[{ id: { in: [first, '0351'] } }, '"0351" is no id']
			] as const) {
				const answer = yield* found('orders', where);
				expect(answer, JSON.stringify(where)).toContain('First');
				expect(answer, JSON.stringify(where)).not.toContain('Second');
				expect(answer, JSON.stringify(where)).toContain(said);
			}
			expect(yield* found('orders', { id: { eq: '0351' } })).not.toMatch(/First|Second/);
			for (const paper of [{ name: { like: '%0351%' } }, { name: { eq: 'PHOTO-0351.jpg' } }, { name: 'PHOTO-0351.jpg' }]) {
				const answer = yield* found('notes', { paper });
				expect(answer, JSON.stringify(paper)).toContain('Seen');
				expect(answer, JSON.stringify(paper)).not.toContain('Plain');
			}
			const held = yield* script(admin, "return (await tools.read({ request: { notes: { where: { or: [{ paper: { name: { like: '%0351%' } } }, { body: { eq: 'Plain' } }] }, fields: ['body'] } } })).notes.rows;");
			expect(held).toContain('Seen');
			expect(held).toContain('Plain');
			expect(yield* found('notes', { paper: { name: { matches: 'A' } } })).toContain("a file's name is held by eq, ne, in and like, not 'matches'");
		})
	)
);

it.live('who wrote a record, a link to one of several models and a ledger are read as anything else is', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, script } = yield* asked(desk);
			const [admin, clerk, team] = [randomUUID(), randomUUID(), randomUUID()];
			for (const [text, ...params] of [
				["INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,'admin@x.test','Ada',true,'staff'), ($2,'clerk@x.test','Cleo',false,'staff')", admin, clerk],
				["INSERT INTO sys_team (id, name, policies) VALUES ($1,'Clerks',ARRAY['clerk'])", team],
				['UPDATE sys_user SET team = $1 WHERE id = $2', team, clerk]
			] as const)
				yield* t.db.write({ text, params });
			const answer = (code: string, member: string = admin) => Effect.map(script(member, code), (text) => text.replaceAll('\\', ''));
			const wrote = yield* answer("return (await tools.act({ acts: { orders: { create: [{ title: 'First', net: 5, standing: 'open' }, { title: 'Second', net: 7 }] } } }));");
			expect(wrote).not.toContain('error');
			// joined at any depth, and grouped by
			const joined = "const r = await tools.read({ request: { orders: { fields: ['title'], order_by: { title: 'asc' }, created_by: { fields: ['name'] } } } }); return r.orders.rows.map((o) => [o.title, o.created_by?.name]);";
			expect(yield* answer(joined)).toMatch(/"First",\s*(?:n\s*)?"Ada"/);
			expect(yield* answer("const r = await tools.read({ request: { orders: { aggregate: { count: true, by: ['created_by.name'] } } } }); return r.orders.rows;")).toMatch(/"created_by\.name":\s*"Ada"[^]*"count":\s*2/);
			// filtered by, and beside a field no row has, which alone is left out
			expect(yield* answer("return (await tools.read({ request: { orders: { where: { created_by: { is: { name: { eq: 'Ada' } } } }, fields: ['title'] } } })).orders.rows.length;")).toMatch(/"result":\s*"?2/);
			const beside = yield* answer("const names = 'title,created_at,shade'.split(','); return (await tools.read({ request: { orders: { fields: names } } })).orders.rows[0];");
			expect(beside).toContain('"created_at":');
			expect(beside).toContain("orders: its rows have no 'shade'");
			// a read that holds its model in place of naming it answers as it was asked
			const inside = yield* answer("const q = (model) => ({ [model]: { fields: ['title'] } }); const r = await tools.read({ request: { orders: q('orders'), mine: q('orders') } }); return [r.orders.orders.rows.length, r.mine.orders.rows.length];");
			expect(inside).toMatch(/"result":\s*\[\s*2,\s*2\s*\]|2,(?:n|\s)*2/);
			// what a read shows and no write sets, and what fills it
			const stamped = yield* answer("const [one] = (await tools.read({ request: { orders: { fields: ['revision'], limit: 1 } } })).orders.rows; return await tools.act({ acts: { 'orders.update': [{ target: { id: one.id, revision: one.revision }, set: { closed_at: '2026-01-01T00:00:00.000Z' } }] } });");
			expect(stamped).toContain('tools.act.orders.update never sets closed_at (filled when standing becomes closed): leave it out, and say so if you were asked for it. It takes {');
			// totals with a join beside them, and a list a script put nothing in one place of
			const totals = yield* answer("const asked = { aggregate: { count: true, by: ['title'] }, created_by: { fields: ['name'] } }; return (await tools.read({ request: { ['orders']: asked } })).orders.rows.length;");
			expect(totals).toMatch(/"result":\s*"?2/);
			expect(totals).toContain("totals have no rows, so 'created_by' is not joined");
			expect(yield* answer("const names = JSON.parse('[\"title\",null]'); return (await tools.read({ request: { orders: { fields: names } } })).orders.rows.length;")).toMatch(/"result":\s*"?2/);
			// the clerk reads no person's name by it
			expect(yield* answer(joined, clerk)).not.toContain('Ada');
			// a note about one of several models, by the id alone, and by an id none of them has
			const noted = yield* answer(
				"const [one] = (await tools.read({ request: { orders: { where: { title: { eq: 'Second' } }, fields: ['title'] } } })).orders.rows; return await tools.act({ acts: { 'notes.create': [{ body: 'Rush it', about: one.id }] } });"
			);
			expect(noted).not.toContain('error');
			expect(noted).toMatch(/"about":\s*\{[^{}]*"model":\s*"orders"/);
			expect(yield* answer("const [one] = (await tools.read({ request: { orders: { where: { title: { eq: 'Second' } }, fields: ['title'] } } })).orders.rows; return (await tools.read({ request: { notes: { where: { about: { eq: one.id } }, fields: ['body'] } } })).notes.rows;")).toContain('Rush it');
			expect(yield* answer("return await tools.act({ acts: { 'notes.create': [{ body: 'Lost', about: '0198b2f0-0000-7000-8000-000000000001' }] } });")).toContain('0.about: expected { model, id } with model one of orders, products');
			// a filter written as several of one field is any of them
			expect(yield* answer("const where = JSON.parse('{\"title\":[{\"eq\":\"First\"},{\"eq\":\"Ninth\"}]}'); return (await tools.read({ request: { orders: { where, fields: ['title'] } } })).orders.rows.map((o) => o.title);")).toMatch(/"result":"?\[\s*(?:n\s*)?"First"\s*(?:n\s*)?\]/);
		})
	)
);

it.live('a request put together as the script ran is read by the words and names meant', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, script } = yield* asked({
				...shop,
				automations: { recount: { description: 'Counts orders again', policies: ['clerk'], input: { orders: { kind: 'ref', to: 'orders', many: true } } } }
			});
			const [admin, depot, first, second] = Array.from({ length: 4 }, () => randomUUID());
			for (const [text, ...params] of [
				["INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,'admin@x.test','Ada',true,'staff')", admin],
				["INSERT INTO depots (id, name) VALUES ($1,'North')", depot],
				["INSERT INTO orders (id, title, net, depot) VALUES ($1,'First',5,$3), ($2,'Second',7,NULL)", first, second, depot]
			] as const)
				yield* t.db.write({ text, params: params.map((id) => required(id)) });
			const built = (request: Json) =>
				Effect.map(script(required(admin), `return await tools.read({ request: JSON.parse(${JSON.stringify(JSON.stringify(request))}) });`), (text) => text.replaceAll('\\', ''));
			for (const where of [
				{ $and: [{ title: { $eq: 'First' } }, {}] },
				{ AND: [], net: { le: 5 } },
				{ depot_id: { is_not_null: true } },
				{ NOT: { depot: { isNull: true } } }
			]) {
				const answer = yield* built({ orders: { where, fields: ['title'] } });
				expect(answer, JSON.stringify(where)).toContain('First');
				expect(answer, JSON.stringify(where)).not.toContain('Second');
			}
			// a list no layer joins, under a filter that asks nothing
			const listed = yield* built({ depots: { fields: ['name'], orders: { where: {}, fields: ['title'] } } });
			expect(listed).toMatch(/"name":\s*"North"[^]*"title":\s*"First"/);
			// a link by its name with `_id`, as a field and as a join
			for (const asked of [{ fields: ['title', 'depot_id'] }, { fields: ['title'], depot_id: { fields: ['name'] } }]) {
				const answer = yield* built({ orders: { where: { title: { eq: 'First' } }, ...asked } });
				expect(answer, JSON.stringify(asked)).toContain("orders: its rows hold 'depot_id' as depot");
				expect(answer, JSON.stringify(asked)).toMatch(/"depot":/);
			}
			// ledgers too
			for (const node of [{ where: { $and: [] } }, { where: { status: { $ne: 'queued' } } }, { aggregate: { count: true, by: ['kind'] } }])
				expect(yield* built({ $runs: node }), JSON.stringify(node)).not.toContain('"error":"');

			// a record an automation takes by its id is known by what it alone is called
			const run = (orders: readonly (string | undefined)[]) => Effect.map(script(required(admin), `return await tools.run({ automation: 'recount', input: { orders: ${JSON.stringify(orders)} } });`), (text) => text.replaceAll('\\', ''));
			expect(yield* run(['Ninth'])).toContain('orders takes ids of orders: none you may read is called "Ninth"');
			expect(yield* run(['first', second])).not.toContain('"error":"');
			expect(yield* t.db.rows(Schema.Struct({ orders: Schema.Json }), { text: "SELECT input->'orders' AS orders FROM sys_run WHERE automation = 'recount'", params: [] })).toEqual([{ orders: [first, second] }]);
			yield* t.db.write({ text: "INSERT INTO orders (id, title, net) VALUES (gen_random_uuid(),'First',9)", params: [] });
			expect(yield* run(['First'])).toContain('orders takes ids of orders: 2 are called "First" (');
		})
	)
);
