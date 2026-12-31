// The plan cache's law, without a database: a read answered from a cached plan (another read of its shape compiled
// first, or another caller of its scope) is the statement a fresh engine compiles for it, text and parameters. A stub
// records what the engine would run.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { DbError, type Sql } from '@norbital-ai/host-api';
import { read, type Json, type Pred } from '@norbital-ai/store';
import { catalog } from '../src/protocol/catalog.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { read_engine } from '../src/engine/query/engine.ts';
import type { Authority } from '../src/engine/contracts.ts';
import { bindings, manifest, rep } from './query.fixture.ts';

const cat = catalog(manifest);
/** A fresh engine, with nothing cached. */
const engine = () => {
	const ran: Sql[] = [];
	const reads = read_engine({
		manifest,
		db: TenantDb.typed({
			read: (statements) =>
				Effect.sync(() => {
					ran.push(...statements);
					return statements.map(() => ({ rows: [], affected: 0 }));
				}),
			write: () => Effect.fail(DbError.make('XX000', 'A read must not write.')),
			transaction: () => Effect.fail(DbError.make('XX000', 'A read must not transact.'))
		})
	});
	return {
		/** What the engine runs for the read: its statements, text and parameters. */
		run: (model: string, literal: { readonly [key: string]: Json }, authority: Authority) =>
			Effect.gen(function* () {
				const from = ran.length;
				const ir = yield* read(cat, model, literal);
				// (the stub answers no rows: what the read then makes of them is not what is asked here)
				yield* Effect.result(reads.run([ir], { as: 'caller', authority }, bindings));
				return ran.slice(from).map(({ text, params }) => ({ text, params }));
			}),
		hits: () => reads.cacheStats().hits
	};
};

/** A caller whose orders arm names its own id: one scope for every such caller, each with its own value. */
const own = (id: string): Authority => {
	const where: Pred = { t: 'cmp', field: 'note', op: 'eq', arg: { _tag: 'Var', text: 'actor.id' } };
	const orders = rep.models['orders'];
	if (orders === undefined || rep.actor.kind !== 'member') throw new Error('Missing fixture grant');
	return {
		...rep,
		key: `own:${id}`,
		actor: { ...rep.actor, id },
		models: {
			...rep.models,
			orders: {
				...orders,
				read: { default: { ...orders.read['default'], orders: [{ policy: 'rep', where }] } }
			}
		}
	};
};
/** `rep`, reading the accounts of another region. */
const south: Authority = {
	...rep,
	key: 'south',
	models: {
		...rep.models,
		accounts: {
			create: [],
			update: [],
			delete: [],
			erase: [],
			moves: {},
			read: {
				default: {
					accounts: [
						{
							policy: 'rep',
							where: { t: 'cmp', field: 'region', op: 'eq', arg: { _tag: 'Lit', value: 'south' } }
						}
					]
				}
			}
		}
	}
};

describe('the read plan cache', () => {
	for (const [what, model, first, second] of [
		[
			'a filter value',
			'orders',
			{ where: { status: { eq: 'open' } }, limit: 10 },
			{ where: { status: { eq: 'closed' } }, limit: 10 }
		],
		[
			'a list of another length',
			'orders',
			{ where: { status: { in: ['open'] } }, limit: 10 },
			{ where: { status: { in: ['closed', 'held'] } }, limit: 10 }
		],
		['a page size', 'orders', { limit: 10 }, { limit: 40 }],
		[
			'a value across a relationship',
			'orders',
			{ where: { account: { is: { name: { eq: 'a' } } } }, limit: 10 },
			{ where: { account: { is: { name: { eq: 'b' } } } }, limit: 10 }
		],
		[
			'a value across its children',
			'accounts',
			{ where: { orders: { some: { status: { eq: 'open' } } } }, limit: 10 },
			{ where: { orders: { some: { status: { eq: 'held' } } } }, limit: 10 }
		],
		[
			'a search term',
			'accounts',
			{ search: 'acme', limit: 10 },
			{ search: 'north wind', limit: 10 }
		]
	] as const)
		it.effect(`answers ${what} from the plan of the read before it, as a fresh compile would`, () =>
			Effect.gen(function* () {
				const warm = engine();
				yield* warm.run(model, first, rep);
				const cached = yield* warm.run(model, second, rep);
				expect(warm.hits()).toBe(1);
				expect(cached.length).toBeGreaterThan(0);
				expect(cached).toEqual(yield* engine().run(model, second, rep));
			})
		);

	it.effect('answers another caller of the same scope with that caller’s own values', () =>
		Effect.gen(function* () {
			const literal = { where: { status: { eq: 'open' } }, limit: 10 };
			const warm = engine();
			const first = yield* warm.run('orders', literal, own('u1'));
			const cached = yield* warm.run('orders', literal, own('u2'));
			expect(warm.hits()).toBe(1);
			expect(cached).toEqual(yield* engine().run('orders', literal, own('u2')));
			expect(cached.map(({ text }) => text)).toEqual(first.map(({ text }) => text));
			expect(JSON.stringify(cached)).toContain('u2');
			expect(JSON.stringify(cached)).not.toContain('u1');
		})
	);

	it.effect('never answers a caller of another scope from this one’s plan', () =>
		Effect.gen(function* () {
			const warm = engine();
			yield* warm.run('accounts', { limit: 10 }, rep);
			const other = yield* warm.run('accounts', { limit: 10 }, south);
			expect(warm.hits()).toBe(0);
			expect(other).toEqual(yield* engine().run('accounts', { limit: 10 }, south));
			expect(JSON.stringify(other)).toContain('south');
		})
	);
});
