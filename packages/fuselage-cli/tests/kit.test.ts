// Kit edge cases: the generated verb catalogue owns erase (on a model that opts into it), and member setup is never a
// counted statement.
import { expect, it } from '@effect/vitest';
import { Effect, Result, Schema } from 'effect';
import { VERBS } from '../../fuselage/src/engine/callables/index.ts';
import { decode_projected_manifest } from '../../fuselage/src/engine/manifest.ts';
import { ActRefused } from '../../fuselage/src/decl/errors.ts';
import { TestWorkspace } from '../src/test/effect.ts';
import { id_of } from '../../fuselage/src/decl/id.ts';
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			customers: {
				description: 'A customer',
				record_label: 'record.name',
				fields: { name: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			customers: {
				queries: { default: { customers: { fields: 'all' } } },
				create: { columns: { customers: ['name'] } },
				erase: { fields: ['name'] }
			}
		},
		policies: {
			reader: {
				audience: 'member',
				description: 'Reads customers',
				grants: { customers: { queries: { default: {} } } }
			},
			lead: {
				audience: 'member',
				extends: ['reader'],
				description: 'Leads customers',
				grants: {}
			},
			desk: {
				audience: 'kiosk',
				description: 'Kiosk terminal',
				grants: {}
			},
			runner: {
				audience: 'system',
				description: 'Automation runner',
				grants: {}
			},
			guest: {
				audience: 'external',
				description: 'External guest',
				grants: {}
			},
			anon: {
				audience: 'visitor',
				description: 'Public visitor',
				grants: {}
			}
		},
		automations: {},
		integrations: {},
		apps: {},
		groups: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);
it.effect('dispatches generated verbs through the host catalogue and records typed refusals', () =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		expect(VERBS).toContain('erase');
		const created = yield* (yield* t.as(t.admin)).wire_act({
			'customers.create': [{ name: 'Acme' }]
		});
		expect(created.kind).toBe('committed');
		if (created.kind !== 'committed') throw new Error('the create did not commit');
		const record = created.records.find((record) => record.model === 'customers');
		if (record === undefined || record.model !== 'customers')
			throw new Error('the create returned no customer');
		const target = {
			id: yield* Schema.decodeUnknownEffect(id_of('customers'))(record.id),
			revision: record.revision
		};
		expect(
			yield* Effect.flip(
				(yield* t.as(t.member(['reader']))).wire_act({ 'customers.erase': { target } })
			)
		).toMatchObject({ _tag: 'ActRefused', code: 'forbidden' });
		expect(yield* (yield* t.as(t.admin)).wire_act({ 'customers.erase': { target } })).toMatchObject(
			{
				kind: 'committed'
			}
		);
		expect(
			(yield* t.db.read([{ text: 'SELECT count(*)::int AS n FROM customers', params: [] }]))[0]
				?.rows
		).toEqual([{ n: 0 }]);
		const failure = yield* Effect.flip(
			(yield* t.as(t.member(['reader']))).wire_act({ 'customers.create': [{ name: 'Beta' }] })
		);
		expect(failure).toBeInstanceOf(ActRefused);
		expect(failure).toMatchObject({ _tag: 'ActRefused', code: 'forbidden' });
	}).pipe(Effect.provide(TestWorkspace.layer({ manifest })))
);
it.effect(
	'serializes new members before the next database statement without charging member setup',
	() =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			// what the cold start owed the database runs before its first statement
			yield* t.db.read([{ text: 'SELECT 1', params: [] }]);
			const users = Array.from({ length: 4 }, () => t.member(['reader']));
			t.count.reset();
			const results = yield* Effect.all(
				users.map((member) =>
					t.db.read([{ text: 'SELECT id FROM sys_user WHERE id = $1', params: [member.id] }])
				),
				{ concurrency: 'unbounded' }
			);
			expect(results.map(([result]) => result?.rows[0]?.['id'])).toEqual(
				users.map((member) => member.id)
			);
			expect(t.count.reads).toBe(4);
			expect(t.count.writes).toBe(0);
		}).pipe(Effect.provide(TestWorkspace.layer({ manifest })))
);

it.effect('enforces single-policy member/kiosk constraints on sys_team runtime writes', () =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		const admin = yield* t.as(t.admin);

		// Valid: 0 policies, 1 member policy, or 1 kiosk policy
		const created = yield* admin.wire_act({
			'sys_team.create': [
				{ name: 'Empty', policies: [] },
				{ name: 'Staff', policies: ['reader'] },
				{ name: 'Terminal', policies: ['desk'] }
			]
		});
		expect(created.kind).toBe('committed');
		if (created.kind !== 'committed') throw new Error('expected sys_team.create to commit');
		const staff = created.records.find((r) => r.model === 'sys_team');
		if (staff === undefined) throw new Error('missing created sys_team record');
		const target = {
			id: yield* Schema.decodeUnknownEffect(id_of('sys_team'))(staff.id),
			revision: staff.revision
		};

		// Refused on create: more than one policy
		expect(
			yield* Effect.flip(
				admin.wire_act({
					'sys_team.create': [{ name: 'TooMany', policies: ['reader', 'lead'] }]
				})
			)
		).toMatchObject({
			_tag: 'ActRefused',
			code: 'invalid_input',
			message: expect.stringContaining('at most one policy')
		});

		// Refused on update: more than one policy
		expect(
			yield* Effect.flip(
				admin.wire_act({
					'sys_team.update': [{ target, set: { policies: ['reader', 'lead'] } }]
				})
			)
		).toMatchObject({
			_tag: 'ActRefused',
			code: 'invalid_input',
			message: expect.stringContaining('at most one policy')
		});

		// Refused: unknown policy
		expect(
			yield* Effect.flip(
				admin.wire_act({
					'sys_team.create': [{ name: 'Unknown', policies: ['ghost'] }]
				})
			)
		).toMatchObject({
			_tag: 'ActRefused',
			code: 'invalid_input',
			message: expect.stringContaining("'ghost'")
		});

		// Refused: system, external, or visitor policy
		for (const bad of ['runner', 'guest', 'anon']) {
			expect(
				yield* Effect.flip(
					admin.wire_act({
						'sys_team.create': [{ name: `Bad_${bad}`, policies: [bad] }]
					})
				)
			).toMatchObject({
				_tag: 'ActRefused',
				code: 'invalid_input',
				message: expect.stringContaining("only 'member' or 'kiosk'")
			});
		}

		// Valid update from 0/1 policy to another single member policy
		expect(
			yield* admin.wire_act({
				'sys_team.update': [{ target, set: { policies: ['lead'] } }]
			})
		).toMatchObject({ kind: 'committed' });
	}).pipe(Effect.provide(TestWorkspace.layer({ manifest })))
);
