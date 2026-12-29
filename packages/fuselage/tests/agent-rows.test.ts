// The rows the catalogue shows Norbius are the SDK's own: the type checker takes each for exactly the row its query types,
// over one field of every kind, shapes that nest and repeat, joins and lists.
import { expect, it } from '@effect/vitest';
import { Effect, Result } from 'effect';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { rowTexts, rowTypesOf } from '../src/engine/agent/tools/rows.ts';
import { rowsUnlike } from './support/row-types.ts';
import { scriptChecker } from './support/script-checker.ts';

const checker = scriptChecker();
/** A shape long enough to be named once it stands twice. */
const address = {
	kind: 'object',
	fields: {
		street: { kind: 'text' },
		floor: { kind: 'int', optional: true },
		country: { kind: 'enum', values: ['SG', 'MY'] },
		'post code': { kind: 'text', default: '' }
	}
} as const;
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		custom_fields: { address: { description: 'Where something stands', shape: address } },
		models: {
			depots: {
				description: 'A depot',
				record_label: 'record.name',
				fields: { name: { kind: 'text' }, held_at: { kind: 'custom', of: 'address' } }
			},
			crates: {
				description: 'One field of every kind',
				record_label: 'record.name',
				fields: {
					name: { kind: 'text' },
					notes: { kind: 'text', format: 'markdown', optional: true },
					zone: { kind: 'text', format: 'zone' },
					rank: { kind: 'int' },
					weight: { kind: 'number', optional: true },
					rate: { kind: 'decimal', scale: 4 },
					currency: { kind: 'currency' },
					net: { kind: 'money', currency: 'currency' },
					sealed: { kind: 'bool' },
					at: { kind: 'point', optional: true },
					due_on: { kind: 'date' },
					sent_at: { kind: 'instant', optional: true },
					opens: { kind: 'time', optional: true },
					span: { kind: 'period', of: 'date' },
					slot: { kind: 'period', of: 'instant', optional: true },
					size: { kind: 'enum', values: ['small', 'large'] },
					marks: { kind: 'enum', values: ['fragile', 'cold'], many: true },
					tags: { kind: 'text', many: true, optional: true },
					stage: {
						kind: 'state',
						initial: 'packed',
						states: { packed: { to: ['gone'] }, gone: {} }
					},
					number: { kind: 'seq', pattern: 'C-{0000}' },
					position: { kind: 'seq' },
					raw: { kind: 'json', optional: true },
					label: {
						kind: 'json',
						shape: {
							kind: 'union',
							by: 'type',
							arms: {
								plain: { text: { kind: 'text' } },
								code: { digits: { kind: 'int' }, check: { kind: 'bool', optional: true } }
							}
						}
					},
					mixed: {
						kind: 'json',
						shape: {
							kind: 'record',
							of: { kind: 'union', of: [{ kind: 'text' }, { kind: 'number' }] }
						}
					},
					stops: { kind: 'json', shape: { ...address, many: true } },
					goes_to: { kind: 'custom', of: 'address', optional: true },
					slip: { kind: 'file', accept: ['image/*'], max: '10MiB', optional: true },
					photos: { kind: 'file', accept: ['image/*'], max: '10MiB', many: true }
				},
				computed: { shout: { kind: 'text', expr: { upper: { field: 'name' } } } }
			},
			moves: {
				description: 'A move of a crate',
				record_label: 'record.reason',
				fields: { reason: { kind: 'text' }, moved_on: { kind: 'date' } }
			}
		},
		relationships: {
			'crates.depot': { to: 'depots', on_delete: 'restrict', optional: true, inverse: 'crates' },
			'moves.crate': { to: 'crates', on_delete: 'restrict', inverse: 'moves' },
			'moves.about': { to: ['depots', 'crates'], on_delete: 'restrict', optional: true }
		},
		exposures: {
			depots: { queries: { default: { depots: { fields: 'all' } } } },
			crates: {
				queries: {
					default: { crates: { fields: 'all' } },
					joined: {
						crates: { fields: ['name', 'depot'] },
						'crates.depot': { fields: ['name', 'held_at'] },
						'crates.moves': { fields: ['reason', 'about'] }
					}
				}
			},
			moves: {
				queries: { default: { moves: { fields: 'all' }, 'moves.crate': { fields: ['name'] } } }
			}
		},
		policies: {},
		automations: {},
		apps: {},
		integrations: {},
		agent: { skills: {} }
	})
);

it.live('writes out each row exactly as the SDK types it, system tables included', () =>
	Effect.gen(function* () {
		const authority = yield* compile_authority(
			manifest,
			{
				actor: {
					kind: 'member',
					id: '0199a000-0000-4000-8000-000000000001',
					email: 'ann@x.test',
					phone: null,
					external: false,
					admin: true,
					party: null,
					teams: [],
					team_path: []
				},
				admin: true,
				policies: []
			},
			'rows'
		);
		const { told, shared, wrong } = yield* rowsUnlike(yield* checker, manifest, authority);
		expect(wrong).toEqual([]);
		// every model's every query, the system tables' among them
		expect(told.map(({ model, query }) => `${model}.${query}`)).toEqual(
			expect.arrayContaining([
				'crates.default',
				'crates.joined',
				'moves.default',
				'sys_user.default',
				'sys_integration.default'
			])
		);
		expect(told.every(({ text }) => text.length > 2)).toBe(true);
		// a shape that stands more than once is written once
		expect(shared.map(([name]) => name)).toContain('DepotsHeldAt');
	})
);

it('says only the types its rows name', () => {
	const { rows } = rowTexts(manifest, [{ model: 'crates', query: 'joined' }]);
	expect(rowTypesOf([...rows.values()])).toBe('');
	expect(rowTypesOf(['{ span: DatePeriod }'])).toBe(
		'DatePeriod = { from: PlainDate; to: PlainDate | null }, PlainDate = "2026-01-31"'
	);
});
