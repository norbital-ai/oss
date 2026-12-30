// A connection from workspace code, over real `sys_integration` rows: how it stands in one word, its log, "Sync now" and an
// MCP server's tools; each for a run whose policies hold it, and refused to one that may only read the row.
import { Effect, Layer, Schema } from 'effect';
import type { McpLinkTool } from '@norbital-ai/host-api';
import { expect, layer } from '@effect/vitest';
import { randomUUID } from 'node:crypto';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { writeStatus } from '../src/engine/integrations/instances.ts';
import { Callables } from '../src/engine/services.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { settledRun } from '../../fuselage-cli/src/test/runs.ts';

const manifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: 'An order',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		orders: {
			queries: { default: { orders: { fields: 'all' } } },
			create: { columns: { orders: ['name'] } },
			update: { columns: { orders: ['name'] } },
			syncs: { erp: { with: 'erp', policies: ['keeper'], starters: ['keeper'], read: true } }
		}
	},
	integrations: {
		erp: {
			description: 'An ERP database',
			driver: 'sqlserver',
			every: '1h',
			configuration: {},
			credential: { connection: { kind: 'text' } }
		},
		diary: {
			description: 'A member’s own diary',
			driver: 'http',
			scope: 'personal',
			http: { base_url: 'https://diary.example' }
		}
	},
	policies: {
		keeper: {
			audience: 'member',
			description: 'Keeps the connections running',
			grants: {
				orders: { queries: { default: {} }, create: {}, update: {} },
				sys_integration: {
					queries: { default: {} },
					update: { where: { integration: { eq: 'erp' } } }
				}
			}
		},
		reader: {
			audience: 'member',
			description: 'Reads how the connections stand',
			grants: {
				orders: { queries: { default: {} } },
				sys_integration: { queries: { default: {} } }
			}
		},
		starter: {
			audience: 'member',
			description: 'Starts them',
			grants: {}
		}
	},
	automations: {
		keep: {
			description: 'keep',
			policies: ['keeper'],
			starters: ['starter'],
			output: { kind: 'json' }
		},
		look: {
			description: 'look',
			policies: ['reader'],
			starters: ['starter'],
			output: { kind: 'json' }
		},
		down: {
			description: 'Listens for a connection that goes down',
			policies: ['reader'],
			on: [
				{
					model: 'sys_integration',
					where: { integration: { eq: 'erp' }, state: { eq: 'error' } },
					enters: true
				}
			]
		}
	},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
} satisfies EngineManifest;
/** The same body in both automations: what each call answers, or the tag and words of its failure. */
const body = `function* (_, ctx) {
	const { rows } = yield* ctx.query.sys_integration({ name: 'default', order_by: 'name' });
	const by = Object.fromEntries(rows.map((row) => [row.name, row]));
	const told = (effect) => effect.pipe(Effect.match({
		onFailure: (e) => ({ failed: e._tag, message: e.message ?? null }),
		onSuccess: (value) => value
	}));
	const log = yield* told(ctx.logs.list({ connection: by['ERP'].id, limit: 5 }));
	const sync = yield* told(ctx.sync_control('orders', 'erp', { instance: by['ERP'].id }));
	return {
		states: Object.fromEntries(rows.map((row) => [row.name, row.state])),
		log: log.rows === undefined ? log : log.rows.map((line) => line.event),
		sync: sync.kind === undefined ? sync : [sync.kind, sync.output.automation],
		mine: yield* told(ctx.logs.list({ connection: 'Someone', limit: 5 })),
		other: yield* told(ctx.logs.list({ connection: by['Notes'].id, limit: 5 })),
		found: yield* told(ctx.request(by['Notes'].id, { tool: 'search', input: { query: 'minutes' } })),
		asks: yield* told(ctx.request(by['Notes'].id, { tool: 'erase' })),
		fails: yield* told(ctx.request(by['Notes'].id, { tool: 'broken' })),
		none: yield* told(ctx.request(by['Notes'].id, { tool: 'serach' }))
	};
}`;
const guest = program(`import { Effect } from 'effect';
export default {
	automation: { keep: { body: ${body} }, look: { body: ${body} }, down: { body: function* () {} } },
	model: { orders: { bodies: { syncs: { erp: { read: function* (_, ctx) {
		yield* ctx.request({ op: 'values', values: {} });
		return { rows: [], cursor: null, more: false };
	} } } } } }
};`);
const MEMBER = '0199a000-0000-7000-8000-0000000000a1';
const row = (id: string, name: string, more: object = {}) => ({
	id,
	name,
	integration: 'erp',
	configuration: {},
	...more
});
const Fixture = Layer.unwrap(
	Effect.map(guest, (guest) =>
		TestWorkspace.layer({
			manifest,
			guest,
			now: '2026-12-28T01:00:00.000Z',
			seed: {
				sys_user: [{ id: MEMBER, email: 'ann@example.test', name: 'Ann', kind: 'staff' }],
				sys_integration: [
					row('erp1', 'ERP'),
					row('broken', 'Broken'),
					row('fresh', 'Fresh'),
					row('off', 'Off', { active: false }),
					{
						id: 'someone',
						name: 'Someone',
						integration: 'diary',
						owner: MEMBER,
						configuration: {}
					},
					{
						id: 'notes',
						name: 'Notes',
						integration: 'mcp',
						configuration: { url: 'https://notes.example/mcp', policies: ['keeper'] }
					}
				]
			}
		})
	)
);
const tool = (name: string, read_only: boolean): McpLinkTool => ({
	name,
	description: name,
	input: { type: 'object' },
	read_only,
	state: 'seen'
});
const Op = Schema.Struct({ op: Schema.String, tool: Schema.optionalKey(Schema.String) });

layer(Fixture, { excludeTestServices: true })('a connection from workspace code', (it) => {
	const run = Effect.fnUntraced(function* (automation: 'keep' | 'look') {
		const t = yield* TestWorkspace,
			calls = yield* Callables,
			{ authority } = yield* t.as(t.member(['starter']));
		for (const id of ['erp1', 'off', 'someone', 'notes'])
			yield* writeStatus(id, { state: 'connected' });
		yield* writeStatus('broken', { state: 'error', error: 'refused' });
		const asked: unknown[] = [];
		t.fakes.links.answer = (instance, op) => {
			const { op: kind, tool: called } = Schema.decodeUnknownSync(Op)(op);
			if (instance === 'notes') asked.push(called ?? kind);
			return Effect.succeed(
				kind === 'tools'
					? {
							listed: true,
							tools: [tool('search', true), tool('erase', false), tool('broken', true)]
						}
					: kind === 'call'
						? {
								result:
									called === 'broken'
										? { isError: true, content: [{ type: 'text', text: 'The index is closed.' }] }
										: {
												content: [{ type: 'text', text: 'Minutes of 3 May' }],
												structuredContent: { hits: 1 }
											}
							}
						: { rows: [] }
			);
		};
		const id = randomUUID(),
			now = t.clock.now();
		const started = yield* calls.start({
			automation,
			runs: [{ id, input: {} }],
			authority,
			bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
		});
		expect(started).toMatchObject({ kind: 'committed' });
		const { output, error } = yield* settledRun(t, id);
		expect(error).toBeNull();
		return { output, asked, t };
	});

	it.effect(
		'says how each stands, reads its log, syncs it now and calls an MCP server’s tools',
		() =>
			Effect.gen(function* () {
				const { output, asked, t } = yield* run('keep');
				expect(output).toMatchObject({
					states: {
						ERP: 'connected',
						Broken: 'error',
						Fresh: 'unpaired',
						Off: 'paused',
						Notes: 'connected'
					},
					sync: ['committed', 'orders.sync.erp'],
					// a member's own account stays theirs, whatever the policies say; and one they may read but not update keeps its log
					mine: { failed: 'ReadFailed' },
					other: { failed: 'ReadFailed' },
					found: {
						content: [{ type: 'text', text: 'Minutes of 3 May' }],
						structuredContent: { hits: 1 }
					},
					asks: { failed: 'Unavailable' },
					fails: { failed: 'FacilityFailure', message: 'The index is closed.' },
					none: {
						failed: 'Unavailable',
						message: expect.stringContaining('the tool one of: search, erase, broken')
					}
				});
				expect(output).toHaveProperty('log', ['connection.state']);
				expect(asked.filter((one) => one !== 'tools')).toEqual(['search', 'broken']);
				// the refresh is a link of the run's own chain, started by the automation
				expect(
					yield* t.db.rows(
						Schema.Struct({ depth: Schema.Number, by: Schema.Json, state: Schema.String }),
						{
							text: `SELECT depth, trigger->'by'->'automation' AS by, state FROM sys_run WHERE automation = 'orders.sync.erp' AND cause = 'start'`,
							params: []
						}
					)
				).toEqual([{ depth: 1, by: 'keep', state: 'succeeded' }]);
			})
	);
	it.effect('leaves a run that may only read the row with how it stands, and nothing more', () =>
		Effect.gen(function* () {
			const { output, asked } = yield* run('look');
			expect(output).toMatchObject({
				states: { ERP: 'connected' },
				log: { failed: 'ReadFailed' },
				sync: { failed: 'ActRefused' },
				mine: { failed: 'ReadFailed' },
				found: { failed: 'Unavailable' }
			});
			expect(asked).toEqual([]);
		})
	);
	it.effect('wakes an automation once each time a connection goes down', () =>
		Effect.gen(function* () {
			const { db } = yield* TestWorkspace;
			const told = db.value(Schema.Number, {
				text: `SELECT count(*)::int FROM sys_run WHERE automation = 'down'`,
				params: []
			});
			yield* writeStatus('erp1', { state: 'connected' });
			const before = yield* told;
			yield* writeStatus('erp1', { state: 'error', error: 'refused' });
			// more about the same outage is no second one
			yield* writeStatus('erp1', { state: 'error', error: 'still refused' });
			yield* writeStatus('notes', { state: 'error' });
			expect(yield* told).toBe(before + 1);
			yield* writeStatus('erp1', { state: 'connected' });
			yield* writeStatus('erp1', { state: 'error' });
			expect(yield* told).toBe(before + 2);
		})
	);
});
