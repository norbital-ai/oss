// A ref layer to a model whose label crosses a relation carries the engine's `$label`; the page client's decoder
// for that read (the real `read_catalog` and `read_answer` with `readValue`) accepts exactly what the host answers.
import { expect, layer } from '@effect/vitest';
import { Effect, Result } from 'effect';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Json } from '../src/decl/values.ts';
import { read_catalog } from '../src/engine/access/exposure.ts';
import { readValue } from '../src/page/read-value.ts';
import { read_answer } from '../src/protocol/read-answer.ts';
import { TestWorkspace, type WorkspaceServices } from '../../fuselage-cli/src/test/index.ts';
import { q_reply, route_fixture } from './support/route-fixture.ts';

const P = '0199a000-0000-4000-8000-0000000000a1',
	E = '0199a000-0000-4000-8000-0000000000b1',
	L = '0199a000-0000-4000-8000-0000000000c1';
const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		person: {
			description: 'A person',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		// the label crosses a relation, so it is computed per read at every level
		contract: {
			description: 'A contract',
			record_label: 'record.person.name',
			fields: { title: { kind: 'text' }, signed_on: { kind: 'date' }, pay: { kind: 'int' } }
		},
		loan: {
			description: 'A loan',
			record_label: 'record.purpose',
			fields: { purpose: { kind: 'text' } }
		}
	},
	relationships: {
		'contract.person': { to: 'person', inverse: 'contracts' },
		'loan.contract': { to: 'contract', inverse: 'loans' }
	},
	exposures: {
		person: { queries: { default: { person: { fields: 'all' } } } },
		contract: {
			queries: { default: { contract: { fields: 'all' }, 'contract.person': { fields: 'all' } } }
		},
		loan: {
			queries: {
				default: {
					loan: { fields: 'all' },
					'loan.contract': { fields: 'all' },
					'loan.contract.person': { fields: 'all' }
				},
				// joins what its fields do not name
				short: {
					loan: { fields: ['purpose'] },
					'loan.contract': { fields: ['title'] },
					'loan.contract.person': { fields: ['name'] }
				},
				bare: { loan: { fields: ['purpose'] } }
			}
		}
	},
	integrations: {},
	policies: {
		reader: {
			audience: 'member',
			description: 'Reads loans',
			grants: { loan: { queries: { default: {}, short: {}, bare: {} } } }
		}
	},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const seed = {
	person: [{ id: P, name: 'Ada' }],
	contract: [{ id: E, title: 'Engineer', signed_on: '2026-03-09', pay: 7, person: P }],
	loan: [{ id: L, purpose: 'Car', contract: E }]
};

layer(TestWorkspace.layer({ manifest, seed }))('nested labels on the page client', (it) => {
	it.effect('a filtered child read with a ref layer decodes the label the engine resolves', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const route = yield* route_fixture(
				yield* Effect.context<TestWorkspace | WorkspaceServices>()
			);
			const admin = yield* t.as(t.admin);
			const request = {
				loan: {
					where: { contract: { eq: E } },
					fields: ['purpose', 'contract'],
					contract: { fields: ['title'] }
				}
			};
			const reply = yield* q_reply(route, admin.authority, {
				reads: [{ m: 'view', a: [request] }]
			});
			const catalog = yield* read_catalog(manifest, admin.authority);
			const decoded = readValue(() => read_answer(catalog, request), reply.answers[0]);
			expect(Result.isSuccess(decoded) ? decoded.success : decoded.failure.message).toMatchObject({
				loan: {
					rows: [{ id: L, purpose: 'Car', contract: { id: E, title: 'Engineer', $label: 'Ada' } }]
				}
			});
		})
	);
	it.effect(
		'a link a query joins is filtered by its id at every depth, and one it neither joins nor names is not',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const route = yield* route_fixture(
					yield* Effect.context<TestWorkspace | WorkspaceServices>()
				);
				const reader = yield* t.as(t.member(['reader']));
				const found = (query: string, where: Json) =>
					Effect.map(
						q_reply(route, reader.authority, {
							reads: [{ m: 'view', a: [{ loan: { query, where } }] }]
						}),
						({ answers }) => answers[0]
					);
				for (const where of [
					{ contract: { eq: E } },
					{ contract: { in: [E] } },
					{ contract: { is: { person: { eq: P } } } },
					{ contract: { is: { person: { in: [P] } } } }
				])
					expect(yield* found('short', where), JSON.stringify(where)).toMatchObject({
						loan: { rows: [{ id: L }] }
					});
				expect(yield* found('short', { contract: { is: { person: { eq: L } } } })).toMatchObject({
					loan: { rows: [] }
				});
				expect(
					JSON.stringify(yield* Effect.exit(found('bare', { contract: { eq: E } })))
				).toContain("no readable field 'contract'");
			})
	);
	it.effect(
		'an aggregate of a child reads the fields of the record it belongs to, as its type says',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const route = yield* route_fixture(
					yield* Effect.context<TestWorkspace | WorkspaceServices>()
				);
				const admin = yield* t.as(t.admin);
				const request = {
					loan: {
						aggregate: {
							by: ['contract.title', { month: 'contract.signed_on' }, 'contract.person.name'],
							sum: ['contract.pay'],
							max: ['contract.title']
						}
					}
				};
				const reply = yield* q_reply(route, admin.authority, {
					reads: [{ m: 'view', a: [request] }]
				});
				const catalog = yield* read_catalog(manifest, admin.authority);
				const decoded = readValue(() => read_answer(catalog, request), reply.answers[0]);
				expect(Result.isSuccess(decoded) ? decoded.success : decoded.failure.message).toMatchObject(
					{
						loan: {
							rows: [
								{
									count: 1,
									key: {
										'contract.title': 'Engineer',
										'contract.signed_on': '2026-03-01',
										'contract.person.name': 'Ada'
									},
									sum: { 'contract.pay': '7' },
									max: { 'contract.title': 'Engineer' }
								}
							]
						}
					}
				);
				for (const by of [
					'contract.nothing',
					'contract.person.nothing',
					'nobody.title',
					{ month: 'contract.title' }
				])
					expect(
						Result.isFailure(
							readValue(() => read_answer(catalog, { loan: { aggregate: { by } } }), {})
						)
					).toBe(true);
			})
	);
});
