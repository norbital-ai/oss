// The writes of `ctx`: a lone one answers its own output, a transaction sends all of its writes as one and answers each.
import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { WriteOptions, Writer } from '../src/decl/ctx.ts';
import { acts_of, writer } from '../src/decl/runtime/writer.ts';
import type { Id } from '../src/index.ts';
import { new_id } from '../src/index.ts';
import './types/registry.ts';

const customer: Id<'customers'> = new_id('customers');
const setup = () => {
	const sent: { acts: Readonly<Record<string, Json>>; options: WriteOptions | undefined }[] = [];
	const ctx: Writer = writer((acts, options) =>
		Effect.sync(() => {
			sent.push({ acts, options });
			return {
				kind: 'committed',
				output: Object.fromEntries(Object.keys(acts).map((name) => [name, `of ${name}`])),
				records: []
			};
		})
	);
	return { ctx, sent };
};

it.effect('sends one write as itself and answers its own output', () =>
	Effect.gen(function* () {
		const { ctx, sent } = setup();
		const write = ctx.create.orders([{ customer }], { key: 'k' });
		expect(sent).toEqual([]);
		expect(yield* write).toMatchObject({ kind: 'committed', output: 'of orders.create' });
		expect(sent).toEqual([{ acts: { 'orders.create': [{ customer }] }, options: { key: 'k' } }]);
	})
);

it.effect('sends a transaction once, in the order given, and answers each write', () =>
	Effect.gen(function* () {
		const { ctx, sent } = setup();
		const target = { id: new_id('customers'), revision: 1 };
		const answer = yield* ctx.transaction(
			[
				ctx.create.orders([{ customer }]),
				ctx.update.customers([{ target, set: { tier: 'gold' } }]),
				ctx.create.orders([{ customer, note: 'second' }])
			],
			{ key: 'both' }
		);
		expect(answer).toMatchObject({
			output: ['of orders.create', 'of customers.update', 'of orders.create']
		});
		expect(sent).toEqual([
			{
				acts: {
					'orders.create': [{ customer }, { customer, note: 'second' }],
					'customers.update': [{ target, set: { tier: 'gold' } }]
				},
				options: { key: 'both' }
			}
		]);
	})
);

it.effect('refuses in a transaction what it could not send as one', () =>
	Effect.gen(function* () {
		const { ctx, sent } = setup();
		const file = ctx.import.notice_notes({ rows: [], on_conflict: 'keep' });
		const said = (of: Effect.Effect<unknown, unknown>) =>
			Effect.map(Effect.sandbox(Effect.flip(Effect.sandbox(of))), String);
		expect(
			yield* said(ctx.transaction([ctx.create.orders([{ customer }], { key: 'own' })]))
		).toContain('orders.create has a key of its own');
		expect(yield* said(ctx.transaction([file, file]))).toContain('takes one notice_notes.import');
		expect(() => acts_of([{}])).toThrow('takes writes that were not run');
		expect(sent).toEqual([]);
		expect(acts_of([file])).toEqual({ 'notice_notes.import': { rows: [], on_conflict: 'keep' } });
	})
);
