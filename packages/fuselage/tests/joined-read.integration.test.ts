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
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import { shop } from './support/shop.ts';

const reply = (content: string, tool_calls: AiResponse['tool_calls'] = []): AiResponse => ({
	content,
	tool_calls,
	finish: tool_calls.length > 0 ? 'tool' : 'stop',
	usage: { input: 1, output: 1 }
});

/** The answer a script of `member`'s assistant gets for `request`. */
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
					Stream.sync((): AiEvent => ({ _tag: 'Response', response: queue.shift() ?? reply('done') }))
			})
		})
	);
	const t = Context.get(context, TestWorkspace),
		agent = Context.get(context, Agents);
	const read = Effect.fnUntraced(function* (member: string, request: Json) {
		queue.push(
			reply('', [
				{ id: randomUUID(), name: 'run_js', input: { code: `return await tools.read({ request: ${JSON.stringify(request)} });` } }
			]),
			reply('done')
		);
		const conversation = yield* agent.start({ owner: member });
		yield* agent.post({ conversation, as: { member }, text: 'read' });
		yield* agent.drain(conversation);
		const rows = yield* agent.transcript(conversation);
		return JSON.stringify(required(rows.find(({ role }) => role === 'tool')).content);
	});
	return { t, read };
});

it.live('a joined record answers what its own read gives, and refuses what the person may not read', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, read } = yield* asked;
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
