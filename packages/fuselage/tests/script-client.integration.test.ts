// `ctx` in a script: the pages' own client. A script reads, writes and is refused as a page of the same person is, by the
// SDK's types before it runs and by the host as it does. The rows come from a real database.
import { randomUUID } from 'node:crypto';
import type { AiEvent, AiResponse } from '@norbital-ai/host-api';
import { Port } from '@norbital-ai/host-api';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema, Stream } from 'effect';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import { required } from './support/required.ts';
import { shop } from './support/shop.ts';

const reply = (content: string, tool_calls: AiResponse['tool_calls'] = []): AiResponse => ({
	content,
	tool_calls,
	finish: tool_calls.length > 0 ? 'tool' : 'stop',
	usage: { input: 1, output: 1 }
});

/** What a script of `member`'s assistant gets back, its writes agreed to. */
const asked = Effect.gen(function* () {
	const queue: AiResponse[] = [];
	const context = yield* Layer.build(
		TestWorkspace.layer({
			manifest: shop,
			now: '2026-02-01T00:00:00.000Z',
			ports: Layer.succeed(Ai, {
				ask: respond_system_1,
				maxChoices: undefined,
				models: ['default'],
				deciders: Effect.succeed({ models: [], default: '' }),
				catalog: Port.unavailable('ai.catalog'),
				embed: () => Port.unavailable('ai.embed'),
				infer: () =>
					Stream.sync((): AiEvent => ({
						_tag: 'Response',
						response: queue.shift() ?? reply('done')
					}))
			})
		})
	);
	const t = Context.get(context, TestWorkspace),
		agent = Context.get(context, Agents);
	const script = Effect.fnUntraced(function* (member: string, code: string) {
		queue.push(reply('', [{ id: randomUUID(), name: 'run_js', input: { code } }]), reply('done'));
		const conversation = yield* agent.start({ owner: member });
		yield* agent.post({ conversation, as: { member }, text: 'read' });
		yield* agent.drain(conversation);
		// (a script that writes several records waits for its person, who agrees)
		const held = (yield* agent.transcript(conversation)).find(({ state }) => state === 'confirm');
		if (held !== undefined)
			yield* agent.confirm(
				held.id,
				true,
				required(yield* new Authorities(shop, 'test').member(t.db, 'bootstrap', member))
			);
		const rows = yield* agent.transcript(conversation);
		return JSON.stringify(required(rows.find(({ role }) => role === 'tool')).content).replaceAll(
			'\\',
			''
		);
	});
	return { t, script };
});

/** `asked` over two orders, one of bowls from a depot and one of cups, with an administrator and a clerk to ask. */
const stocked = Effect.gen(function* () {
	const { t, script } = yield* asked;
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
		[
			"INSERT INTO products (id, code, name, spec, maker) VALUES ($1,'P-1','Bowl','20 cm',$3), ($2,'P-2','Cup','8 cm',$3)",
			bowl,
			cup,
			maker
		],
		[
			"INSERT INTO orders (id, title, net, depot) VALUES ($1,'First',5,$3), ($2,'Second',7,NULL)",
			first,
			second,
			depot
		],
		[
			'INSERT INTO lines (id, "order", product, quantity) VALUES (gen_random_uuid(),$1,$3,1), (gen_random_uuid(),$1,$3,2), (gen_random_uuid(),$2,$4,3)',
			first,
			second,
			bowl,
			cup
		]
	] as const)
		yield* t.db.write({ text, params: params.map((id) => required(id)) });
	return { t, script, admin, clerk };
});

it.live('a script reads what a page of the same person reads', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { script, admin, clerk } = yield* stocked;
			const titles = `const orders = await ctx.query.orders({ name: 'default', order_by: { title: 'asc' }, }); return orders;`;
			const whole = yield* script(admin, titles);
			for (const part of ['"title":"First"', '"code":"P-2"', '"total":2'])
				expect(whole).toContain(part);
			expect(
				yield* script(
					clerk,
					`return (await ctx.query.products({ name: 'default' })).rows.map((row) => row.name);`
				)
			).toMatch(/"result":"\["Bowl"\]"/);
			// a page at a time, by the client's own cursor
			expect(
				yield* script(
					admin,
					`const page = (after: Cursor | null) => ctx.query.orders({ name: 'default', limit: 1, ...(after === null ? {} : { after }) }); let after: Cursor | null = null, seen = 0; do { const { rows, next } = await page(after); seen += rows.length; after = next; } while (after !== null); return seen;`
				)
			).toContain('"result":"2"');
			expect(
				yield* script(admin, `return { day: ctx.clock().today, who: ctx.actor?.id };`)
			).toContain(admin);
			// (the source's own day and instant, worked out)
			expect(
				yield* script(
					admin,
					`const { today, now } = ctx.clock(), week = PlainDate.addDays(today, -7), since = Instant.fromEpochMillis(Date.parse(now) - 3_600_000);
const { count } = await ctx.query.orders({ name: "default", where: { created_at: { gte: since } }, aggregate: { count: true } });
return [week, PlainDate.diffDays(today, week), since, typeof count];`
				)
			).toMatch(/"result":"\["\d{4}-\d\d-\d\d",7,"[^"]+Z","number"\]"/);
			// (values of a script's own, as the reference teaches them)
			expect(
				yield* script(
					admin,
					`const named = ["019ad82b-9048-7000-8bf6-7db75a758811"] as const, where = { id: { in: named }, title: { like: "%first%" } } as const;
let seen = (await ctx.query.orders({ name: "default", where })).total;
for (const title of ["First", "Second"] as const) seen += (await ctx.query.orders({ name: "default", where: { title: { eq: title } } })).total;
return { seen };`
				)
			).toContain('"result":"{"seen":2}"');
			// the runs a page lists, by the same filter
			expect(
				yield* script(
					admin,
					`return (await ctx.runs.list({ where: { id: { eq: 'none_such' } } })).rows.length;`
				)
			).toContain('"result":"0"');
			expect(
				yield* script(
					admin,
					`const orders = await ctx.query.orders({ name: 'default' }); const [first] = orders.rows; return first === undefined ? 0 : (await ctx.history('orders', first.id)).length;`
				)
			).toContain('"result":"1"');
		})
	)
);

it.live(
	'what the SDK does not take is refused before the script runs, and says what it takes',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, script, admin, clerk } = yield* stocked;
				for (const [code, said] of [
					[
						`return await ctx.query.orders({ name: 'default', omit: ['nett'] });`,
						`Did you mean '"net"'?`
					],
					[
						`return await ctx.query.orders({ name: 'dflt' });`,
						`Type '"dflt"' is not assignable to type '"brief" | "default"'`
					],
					[
						`return await ctx.query.orders({ where: { net: { gt: 5 } } });`,
						"Property 'name' is missing"
					],
					[
						`return (await ctx.query.orders({ name: 'default', aggregate: { count: true } })).rows;`,
						"Property 'rows' does not exist"
					],
					[
						`return await ctx.act({ 'orders.create': [{ title: 'Third', net: 9 }] });`,
						"Property 'act' does not exist"
					],
					[`return await ctx.erase.orders([]);`, "Property 'orders' does not exist"],
					[
						`return await ctx.create.orders([{ title: 'Third', nett: 9 }]);`,
						"'nett' does not exist"
					],
					[
						`return await ctx.transaction([await ctx.create.orders([{ title: 'Third', net: 9 }])]);`,
						"is not assignable to type 'Write<"
					],
					[
						`return await ctx.create.orders([{ title: 'Third', net: 'five' }]);`,
						`Type 'string' is not assignable to type 'number'`
					],
					[
						`const r = await ctx.query.orders({ name: 'default', omit: ['net'] }); return r.rows.map((o) => o.net);`,
						"Property 'net' does not exist"
					]
				] as const) {
					const answer = yield* script(admin, code);
					expect(answer).toContain('TypeScript found 1 error; the script did not run.');
					expect(answer).toContain(said);
				}
				// past the types the host says the same
				expect(
					yield* script(
						admin,
						`const any: any = ctx; return await any.approve.orders([{ title: 'Third', net: 9 }]);`
					)
				).toMatch(
					/Cannot read propert(?:y|ies) .* of undefined|Cannot read properties of undefined|undefined is not an object/i
				);
				expect(
					yield* script(
						admin,
						`const any: any = ctx; return await any.erase.orders([{ title: 'Third', net: 9 }]);`
					)
				).toContain("ctx.erase.orders: You may not write 'orders.erase'.");
				// a model the person may not read is none their scripts may name
				expect(
					yield* script(clerk, `return await ctx.query.depots({ name: 'default' });`)
				).toContain("Property 'depots' does not exist");
				expect(
					yield* t.db.rows(Schema.Struct({ title: Schema.String }), {
						text: "SELECT title FROM orders WHERE title = 'Third'",
						params: []
					})
				).toEqual([]);
			})
		)
);

it.live('a write answers its receipt and the stored rows, once its person agrees', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, script, admin } = yield* stocked;
			const wrote = yield* script(
				admin,
				`return await ctx.create.orders([{ title: 'Third', net: 9 }]);`
			);
			expect(wrote).toContain('"kind":"committed"');
			expect(wrote).toMatch(/"stored":\{"orders":.*"title":"Third"/);
			expect(
				yield* t.db.rows(Schema.Struct({ net: Schema.Number }), {
					text: "SELECT net::float8 AS net FROM orders WHERE title = 'Third'",
					params: []
				})
			).toEqual([{ net: 9 }]);
		})
	)
);

it.live('a call the script did not await, and a read of nothing, are no answer', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { script, admin } = yield* stocked;
			expect(yield* script(admin, `ctx.query.orders({ name: 'default' }); return 1;`)).toContain(
				'The script ended before a call it did not await'
			);
			expect(
				yield* script(admin, `ctx.create.orders([{ title: 'Third', net: 9 }]); return 1;`)
			).toContain(
				'ctx.create.orders was never sent: await it, or give it to ctx.transaction([…]).'
			);
			expect(yield* script(admin, `return await ctx.transaction([]);`)).toContain(
				'A transaction holds at least one write.'
			);
			expect(
				yield* script(
					admin,
					`const gone = undefined; return await ctx.query.orders({ name: 'default', where: { title: { eq: gone } } });`
				)
			).toContain('A read takes plain JSON values');
		})
	)
);
