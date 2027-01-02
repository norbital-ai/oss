// What a policy may write, by the check that judges it and by the engine that admits it: one answer, over each way a
// policy comes to read a model (its own grants, those of a policy it `extends`, or none).
import { expect, it } from '@effect/vitest';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import { Effect } from 'effect';
import {
	compile_authority,
	readPredicates,
	writePredicates
} from '../../fuselage/src/engine/access/authority.ts';
import { catalog_of } from '../../fuselage/src/engine/access/pred.ts';
import type { RowData } from '../../fuselage/src/engine/contracts.ts';
import { evaluate, judging } from '../../fuselage/src/engine/query/eval.ts';
import { admit } from '../../fuselage/src/engine/write/admit.ts';
import { Flattener } from '../../fuselage/src/engine/write/flatten.ts';
import { k } from '../../fuselage/src/engine/write/shared.ts';
import { manifest } from '../../fuselage/tests/engine-fixture.ts';
import { checkRules } from '../src/compiler/check/rules.ts';

type Policies = EngineManifest['policies'];
type Grant = Policies[string]['grants'][string];
type Verb = 'update' | 'delete';

/** A member policy of the orders, whose `default` query shows every field and whose `audit` query shows fewer. */
const policy = (orders: Grant, ...parents: readonly string[]): Policies[string] => ({
	audience: 'member',
	description: 'One policy of the orders',
	...(parents.length === 0 ? {} : { extends: parents }),
	grants: { orders }
});
const reads = (query: 'default' | 'audit', region?: string): Grant => ({
	queries: {
		[query]: region === undefined ? {} : { scopes: { orders: { region: { eq: region } } } }
	}
});
const withPolicies = (policies: Policies): EngineManifest => ({ ...manifest, policies });

const order = (region: string): RowData => ({
	id: `019b0000-0000-7000-8000-0000000000${region === 'north' ? '01' : '02'}`,
	title: 'Lease',
	region,
	status: 'draft',
	archived: false,
	stage: 'new'
});
const NORTH = order('north'),
	SOUTH = order('south');

/** What the engine answers a holder of `name` who writes `row`: nothing where a grant of theirs takes it, else its words. */
const answer = Effect.fnUntraced(function* (
	m: EngineManifest,
	name: string,
	verb: Verb,
	row: RowData
) {
	const auth = yield* compile_authority(
		m,
		{
			actor: {
				kind: 'member',
				id: 'u1',
				email: null,
				phone: null,
				external: false,
				teams: [],
				team_path: [],
				admin: false,
				party: null
			},
			admin: false,
			policies: [name]
		},
		name
	);
	const cat = catalog_of(m),
		env = judging(cat, { now: '2027-01-02T00:00:00.000Z', today: '2027-01-02', tz: 'UTC' }, auth),
		shown = (scopes: ReturnType<typeof readPredicates>) =>
			scopes === undefined || scopes.some((scope) => evaluate(env, 'orders', scope, row)),
		id = String(row['id']),
		act = new Flattener(m, cat, () => 'unused');
	if (verb === 'update') act.update('orders', 'any', id, { title: 'Renewed' }, null, [0]);
	else act.delete('orders', id, null, [0]);
	const at = k('orders', id);
	const admitted = admit(m, cat, auth, 'orders', act.items, new Map([[at, row]]), {
		visibility: new Map([[at, shown(readPredicates(auth, 'orders'))]]),
		writable: new Map([[k(verb, at), shown(writePredicates(auth, 'orders', verb))]])
	});
	if (admitted !== undefined && 'kind' in admitted)
		return admitted.kind === 'refused' ? admitted.message : admitted.kind;
	const within = (admitted?.[verb] ?? []).some(
		({ where }) => where === undefined || evaluate(env, 'orders', where, row)
	);
	return within ? undefined : 'outside the grant';
});

it.effect('a policy changes the rows it reads through the policy it extends, and no other', () =>
	Effect.gen(function* () {
		const contracts = withPolicies({
			viewer: policy(reads('default', 'north')),
			owner: policy({ update: {}, delete: {} }, 'viewer'),
			head: policy({}, 'owner')
		});
		for (const verb of ['update', 'delete'] as const) {
			for (const writer of ['owner', 'head']) {
				expect(yield* answer(contracts, writer, verb, NORTH), `${writer} ${verb}`).toBeUndefined();
				// (a row nobody shows them is one that is not there)
				expect(yield* answer(contracts, writer, verb, SOUTH)).toBe('The record does not exist.');
			}
			expect(yield* answer(contracts, 'viewer', verb, NORTH)).toContain(
				`You may not ${verb} orders`
			);
		}
	})
);

it.effect('the check refuses a grant exactly where the engine admits no row to it', () =>
	Effect.gen(function* () {
		const viewer = policy(reads('default', 'north')),
			cards = policy(reads('audit'));
		const write = (region?: string): Grant => {
			const where = region === undefined ? {} : { where: { region: { eq: region } } };
			return { update: where, delete: where };
		};
		/** The writer's own reads and what it extends, its writes' `where`, and the rows they reach. */
		const shapes: readonly (readonly [string, Grant, readonly string[], readonly RowData[]])[] = [
			['its own reads', { ...reads('default', 'north'), ...write('north') }, [], [NORTH]],
			['its own reads, elsewhere', { ...reads('default', 'north'), ...write('south') }, [], []],
			['inherited reads', write('north'), ['viewer'], [NORTH]],
			['inherited reads, elsewhere', write('south'), ['viewer'], []],
			['reads inherited twice', write(), ['between'], [NORTH]],
			['neither', write(), [], []],
			['reads narrower than the write', { ...reads('default', 'north'), ...write() }, [], [NORTH]],
			['inherited, narrower than the write', write(), ['viewer'], [NORTH]],
			[
				'its own and inherited',
				{ ...reads('default', 'south'), ...write() },
				['viewer'],
				[NORTH, SOUTH]
			],
			[
				'its own, where only the inherited show',
				{ ...reads('default', 'south'), ...write('north') },
				['viewer'],
				[NORTH]
			],
			['its one named query', { ...reads('audit', 'south'), ...write() }, [], [SOUTH]],
			[
				'its one named query and inherited',
				{ ...reads('audit', 'south'), ...write() },
				['viewer'],
				[NORTH, SOUTH]
			],
			['an inherited named query', write('south'), ['cards'], [SOUTH]],
			// a card anyone may read beside its own rows lends its writes none
			[
				'a wider card of its own',
				{ queries: { ...reads('default', 'north').queries, audit: {} }, ...write('south') },
				[],
				[]
			],
			[
				'a wider card inherited',
				{ ...reads('default', 'north'), ...write('south') },
				['cards'],
				[]
			],
			['a wider card beside inherited reads', write('south'), ['viewer', 'cards'], []]
		];
		for (const [shape, grant, parents, reached] of shapes) {
			const m = withPolicies({
				viewer,
				cards,
				between: policy({}, 'viewer'),
				writer: policy(grant, ...parents)
			});
			const refused = checkRules(m, { automations: [] }, (_role, name) => name)
				.filter(
					({ code, path }) =>
						path === 'writer' && /^access\/(blind-write-policy|disjoint-write-scope)$/.test(code)
				)
				.map(({ code }) => code);
			for (const verb of ['update', 'delete'] as const) {
				const taken: RowData[] = [];
				for (const row of [NORTH, SOUTH])
					if ((yield* answer(m, 'writer', verb, row)) === undefined) taken.push(row);
				expect(taken, `${shape}: ${verb}`).toEqual(reached);
			}
			expect(refused.length > 0, `${shape}: ${refused.join(', ')}`).toBe(reached.length === 0);
		}
	})
);

it('an automation whose policy extends the one that reads is not blind', () => {
	const blind = (...parents: readonly string[]) =>
		checkRules(
			{
				...withPolicies({
					viewer: policy(reads('default')),
					books: { ...policy({ update: {} }, ...parents), audience: 'system' }
				}),
				automations: { close: { description: 'Closes the orders.', policies: ['books'] } }
			},
			{ automations: [] },
			(_role, name) => name
		)
			.filter(({ code }) => code.startsWith('access/blind-write'))
			.map(({ code, path }) => `${code} ${path}`);
	expect(blind('viewer')).toEqual([]);
	expect(blind()).toEqual(['access/blind-write-policy books', 'access/blind-write close']);
});
