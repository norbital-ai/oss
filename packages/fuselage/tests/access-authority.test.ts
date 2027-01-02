import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { MEMO_MS } from '../src/engine/db/held.ts';
import { describe, expect, it } from '@effect/vitest';
import {
	admitMove,
	compile_authority,
	exposed,
	grantedArms,
	historyArms,
	readPredicates,
	viewQuery,
	writePredicates,
	type Holder
} from '../src/engine/access/authority.ts';
import { addressBucket, charges_for, parse_rate, RateWindows } from '../src/engine/access/rate.ts';
import { or } from '../src/engine/access/pred.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { teamGraph } from '../src/engine/identity/graph.ts';
import { required } from './support/required.ts';

const state = {
	kind: 'state',
	initial: 'draft',
	states: {
		draft: { to: ['submitted'] },
		submitted: { to: ['ordered', 'draft'] },
		ordered: {}
	}
} as const;
const m: EngineManifest = {
	needs: [],
	workspace: {
		tz: 'UTC',
		locale: 'en',
		limits: {
			rep: { act: '10/min' },
			desk: {
				'envoys.receive': [
					{ rate: '30/min', per: 'sender' },
					{ rate: '300/min', per: 'subject' }
				]
			}
		}
	},
	models: {
		orders: {
			description: '',
			record_label: 'record.region',
			locks: { ordered: { where: { status: { eq: 'ordered' } } } },
			fields: {
				status: state,
				region: { kind: 'text' },
				amount: { kind: 'money' },
				note: { kind: 'text', optional: true }
			}
		},
		lines: { description: '', record_label: 'record.qty', fields: { qty: { kind: 'int' } } },
		employees: {
			description: '',
			record_label: 'record.face',
			fields: {
				face: { kind: 'enum', values: ['NONE', 'PENDING', 'APPROVED'] },
				checked_at: { kind: 'instant', optional: true }
			}
		}
	},
	relationships: { 'lines.order': { to: 'orders', inverse: 'lines', owned: true } },
	exposures: {
		orders: {
			queries: {
				default: { orders: { fields: 'all' }, 'orders.lines': { fields: 'all' } },
				summary: { orders: { fields: ['status', 'region'] } }
			},
			update: { columns: { orders: ['note', 'status'], 'orders.lines': ['qty'] } }
		},
		lines: { queries: { default: { lines: { fields: 'all' } } } },
		employees: {
			queries: { default: { employees: { fields: 'all' } } },
			update: { columns: { employees: ['face', 'checked_at'] } }
		}
	},
	integrations: {},
	policies: {
		clerk: {
			audience: 'member',
			description: '',
			grants: {
				orders: { queries: { summary: { scopes: { orders: { region: { eq: 'south' } } } } } }
			}
		},
		rep: {
			audience: 'member',
			description: '',
			grants: {
				orders: {
					queries: {
						default: {
							scopes: { orders: { region: { eq: 'north' } }, 'orders.lines': { qty: { gt: 0 } } }
						}
					},
					update: {
						columns: { orders: ['note', 'status'] },
						verdict: true,
						moves: { status: ['draft->submitted'] }
					}
				}
			}
		},
		// a device reading only a named query, writing through it
		counter: {
			audience: 'member',
			description: '',
			grants: {
				orders: {
					queries: { summary: { scopes: { orders: { region: { eq: 'south' } } } } },
					update: { columns: { orders: ['note'] } }
				}
			}
		},
		auditor: {
			audience: 'member',
			description: '',
			grants: { orders: { queries: { default: {} } } }
		},
		root_only: {
			audience: 'member',
			description: '',
			grants: { orders: { queries: { default: { scopes: { orders: {} } } } } }
		},
		kiosk: {
			audience: 'member',
			description: '',
			grants: {
				employees: { update: { columns: { employees: ['face'] }, verdict: true } }
			}
		},
		stamp: {
			audience: 'member',
			description: '',
			grants: {
				employees: { update: { verdict: true } }
			}
		},
		desk: {
			audience: 'member',
			description: '',
			grants: {}
		}
	},
	automations: {
		nightly: { description: '', policies: ['auditor'] }
	},
	apps: {
		careers: {
			title: 'Careers',
			description: 'Public careers',
			icon: 'lucide:briefcase',
			pages: {},
			audience: { public: ['auditor'] }
		}
	},
	custom_fields: {},
	agent: { skills: {} }
};

const member = (over: Partial<Extract<EngineActor, { kind: 'member' }>> = {}): EngineActor => ({
	kind: 'member',
	id: 'u1',
	email: 'a@x.io',
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: false,
	party: null,
	...over
});
const auth = (policies: string[], over: Partial<Holder> = {}) =>
	Effect.runSync(compile_authority(m, { actor: member(), admin: false, policies, ...over }, 'k'));

const combined_scope = (authority: ReturnType<typeof auth>, model: string, query = 'default') => {
	const predicates = readPredicates(authority, model, query);
	return predicates === undefined || predicates.length === 0 ? undefined : or(predicates);
};

describe('engine/access: Authority', () => {
	it('grants union per query and path; a query no held grant names or is wider than is not read; queries fix their fields', () => {
		const rep = auth(['rep']);
		// `summary` shows less than the `default` rep holds, and answers the same rows
		expect(Object.keys(required(rep.models.orders).read)).toEqual(['default', 'summary']);
		expect(combined_scope(rep, 'orders', 'summary')).toEqual(combined_scope(rep, 'orders'));
		expect(grantedArms(rep, 'orders', 'summary')?.every((arm) => arm.lent === true)).toBe(true);
		expect(viewQuery(m, rep, 'orders')).toBe('default');
		const clerk = auth(['clerk']);
		expect(grantedArms(clerk, 'orders')).toBeUndefined();
		expect(combined_scope(clerk, 'orders')).toBeUndefined();
		expect(combined_scope(clerk, 'orders', 'summary')).toEqual({
			t: 'cmp',
			field: 'region',
			op: 'eq',
			arg: { _tag: 'Lit', value: 'south' }
		});
		expect(viewQuery(m, clerk, 'orders')).toBe('summary');
		expect(viewQuery(m, auth(['kiosk']), 'orders')).toBeUndefined();
		const both = auth(['rep', 'auditor']);
		expect(
			required(required(required(both.models.orders).read.default).orders).map((a) => a.policy)
		).toEqual(['rep', 'auditor']);
		expect(combined_scope(both, 'orders')).toEqual({ t: 'const', value: true });
		expect(combined_scope(auth(['kiosk']), 'orders')).toBeUndefined();
		const admin = auth([], { admin: true, actor: member({ admin: true }) });
		expect(Object.keys(required(admin.models.orders).read)).toEqual(['default', 'summary']);
		expect(exposed(m, 'orders', 'orders', 'orders', 'summary')).toEqual(['status', 'region']);
		expect(exposed(m, 'orders', 'orders', 'orders')).toEqual([
			'status',
			'region',
			'amount',
			'note'
		]);
		// a relationship's foreign key is a field of the query that reads it
		expect(exposed(m, 'lines', 'lines', 'lines')).toEqual(['qty', 'order']);
	});

	it.effect(
		"history uses the reader's current read scope; an explicit history grant cannot widen it",
		() =>
			Effect.gen(function* () {
				const north = {
					t: 'cmp' as const,
					field: 'region',
					op: 'eq' as const,
					arg: { _tag: 'Lit' as const, value: 'north' }
				};
				const rep = auth(['rep']);
				expect(combined_scope(rep, 'orders')).toEqual(north);
				const clerk = auth(['clerk']);
				expect(combined_scope(clerk, 'orders')).toBeUndefined();
				expect(combined_scope(clerk, 'orders', 'summary')).toEqual({
					t: 'cmp',
					field: 'region',
					op: 'eq',
					arg: { _tag: 'Lit', value: 'south' }
				});
				expect(combined_scope(auth(['auditor']), 'orders')).toEqual({ t: 'const', value: true });
				expect(combined_scope(auth(['kiosk']), 'orders')).toBeUndefined();
				const wider: EngineManifest = {
					...m,
					policies: {
						...m.policies,
						over: {
							audience: 'member',
							description: '',
							grants: {
								orders: {
									queries: {
										default: { history: true, scopes: { orders: { region: { eq: 'north' } } } }
									}
								}
							}
						},
						lurker: { audience: 'member', description: '', grants: { orders: {} } }
					}
				};
				const over = yield* compile_authority(
					wider,
					{ actor: member(), admin: false, policies: ['over'] },
					'k'
				);
				expect(combined_scope(over, 'orders')).toEqual(north);
				expect(historyArms(over, 'orders', 'default')).toEqual([
					{ policy: 'over', where: north, history: true }
				]);
				const combined = yield* compile_authority(
					wider,
					{ actor: member(), admin: false, policies: ['over', 'auditor'] },
					'combined'
				);
				expect(combined_scope(combined, 'orders')).toEqual({ t: 'const', value: true });
				expect(historyArms(combined, 'orders', 'default')).toEqual([
					{ policy: 'over', where: north, history: true }
				]);
				const lurker = yield* compile_authority(
					wider,
					{ actor: member(), admin: false, policies: ['lurker'] },
					'k'
				);
				expect(combined_scope(lurker, 'orders')).toBeUndefined();
			})
	);

	it("write arms hold their columns and the check flag; a bare check admits every declared column; an administrator holds every write arm but identity's", () => {
		const rep = required(auth(['rep']).models.orders);
		expect(rep.update).toEqual([
			{ policy: 'rep', columns: { orders: ['note', 'status'] }, check: true }
		]);
		expect(rep.create).toEqual([]);
		expect(required(auth(['kiosk']).models.employees).update).toEqual([
			{ policy: 'kiosk', columns: { employees: ['face'] }, check: true }
		]);
		expect(required(auth(['stamp']).models.employees).update).toEqual([
			{ policy: 'stamp', columns: { employees: ['face', 'checked_at'] }, check: true }
		]);
		const admin = auth([], { admin: true, actor: member({ admin: true }) });
		expect(required(admin.models.orders).create).toHaveLength(1);
		expect(required(admin.models.orders).update).toEqual([
			{
				policy: '$admin',
				columns: { orders: ['note', 'status'], 'orders.lines': ['qty'] },
				check: false
			}
		]);
		expect(required(admin.models.sys_user).update).toEqual([
			{
				policy: '$personal',
				columns: { sys_user: ['name', 'preferences', 'time_zone'] },
				check: false
			}
		]); // protected identity fields keep their native admin verbs
	});

	it("update reaches its own policy's default scope, else that policy's named queries; never another policy's", () => {
		const scope = (policies: string[]) =>
			(writePredicates(auth(policies), 'orders', 'update') ?? []).map((p) => JSON.stringify(p));
		const south = JSON.stringify(required(combined_scope(auth(['clerk']), 'orders', 'summary')));
		const north = JSON.stringify(required(combined_scope(auth(['rep']), 'orders')));
		expect(scope(['rep', 'clerk'])).toEqual([north]);
		expect(scope(['counter'])).toEqual([south]);
		expect(scope(['counter', 'auditor'])).toEqual([south]);
		expect(scope(['auditor'])).toEqual([]);
	});

	it('moves: only listed edges; `all` and admins every declared one', () => {
		expect(admitMove(auth(['rep']), 'orders', 'status', 'draft', 'submitted')).toBe(true);
		expect(admitMove(auth(['rep']), 'orders', 'status', 'submitted', 'ordered')).toBe(false);
		expect(admitMove(auth([], { admin: true }), 'orders', 'status', 'submitted', 'ordered')).toBe(
			true
		);
	});

	it("a layer's arms come from its root's policy alone; the layer's own model gains no access point", () => {
		const rep = auth(['rep']);
		const orders = required(required(rep.models.orders).read.default);
		expect(orders.orders).toEqual([
			{
				policy: 'rep',
				where: { t: 'cmp', field: 'region', op: 'eq', arg: { _tag: 'Lit', value: 'north' } }
			}
		]);
		expect(orders['orders.lines']).toEqual([
			{
				policy: 'rep',
				where: { t: 'cmp', field: 'qty', op: 'gt', arg: { _tag: 'Lit', value: 0 } }
			}
		]);
		// reading `lines` directly is a different access point: `rep` grants none
		expect(rep.models.lines).toBeUndefined();
		expect(combined_scope(rep, 'lines')).toBeUndefined();
	});

	it('a declared layer a grant does not name is read in full; `read: true` opens every declared layer', () => {
		const open = { where: { t: 'const', value: true } };
		expect(
			required(required(auth(['root_only']).models.orders).read.default)['orders.lines']
		).toEqual([{ policy: 'root_only', ...open }]);
		expect(required(auth(['auditor']).models.orders).read).toMatchObject({
			default: {
				orders: [{ policy: 'auditor', ...open }],
				'orders.lines': [{ policy: 'auditor', ...open }]
			}
		});
	});

	it('an unknown policy confers nothing', () => {
		const a = auth(['nope']);
		expect(a.policies).toEqual([]);
		expect(Object.keys(a.models).filter((c) => !c.startsWith('sys_'))).toEqual([]);
	});

	it.effect(
		'a check-only grant grants only its write verb, with every declared column; an empty flow is invalid',
		() =>
			Effect.gen(function* () {
				const empty: EngineManifest = {
					...m,
					policies: {
						...m.policies,
						open: {
							audience: 'member',
							description: '',
							grants: { orders: { queries: { default: {} }, update: { verdict: true } } }
						}
					}
				};
				const granted = required(
					(yield* compile_authority(
						empty,
						{ actor: member(), admin: false, policies: ['open'] },
						'k'
					)).models.orders
				);
				expect(granted.update).toEqual([
					{
						policy: 'open',
						columns: { orders: ['note', 'status'], 'orders.lines': ['qty'] },
						check: true
					}
				]);
				expect(granted.create).toEqual([]);
				expect(granted.delete).toEqual([]);
			})
	);

	it.effect(
		'the kernel directory: staff read staff (id, name); externals themselves and their party',
		() =>
			Effect.gen(function* () {
				expect(required(auth([]).models.sys_user).read.directory).toEqual({
					sys_user: [
						{
							policy: '$directory',
							where: { t: 'cmp', field: 'kind', op: 'eq', arg: { _tag: 'Lit', value: 'staff' } }
						}
					]
				});
				expect(exposed(m, 'sys_user', 'sys_user', 'sys_user', 'directory')).toEqual(['name']); // id is a system column
				const ext = yield* compile_authority(
					m,
					{ actor: member({ external: true }), admin: false, policies: [] },
					'k'
				);
				expect(required(ext.models.sys_user).read.directory?.sys_user?.[0]?.where).toMatchObject({
					t: 'or'
				});
				expect(Object.keys(ext.models)).toEqual(['sys_user', 'sys_workspace']);
				const visitor = yield* compile_authority(
					m,
					{ actor: { kind: 'visitor', app: 'careers', visitor: 'v' }, admin: false, policies: [] },
					'k'
				);
				expect(visitor.models.sys_user).toBeUndefined();
			})
	);

	it.effect(
		'limits: declared buckets replace the default of their key; visitors default per IP',
		() =>
			Effect.gen(function* () {
				const rep = auth(['rep']);
				expect(rep.limits.filter((l) => l.key === 'act')).toEqual([
					{ key: 'act', rate: '10/min', per: 'actor' }
				]);
				expect(rep.limits.find((l) => l.key === 'read')).toEqual({
					key: 'read',
					rate: '3000/min',
					per: 'actor'
				});
				expect(
					charges_for(auth(['desk']), ['envoys.receive'], { sender: 's', subject: 'e' }).map(
						(c) => c.limit
					)
				).toEqual([30, 300]);
				const v = yield* compile_authority(
					m,
					{ actor: { kind: 'visitor', app: 'careers', visitor: 'v' }, admin: false, policies: [] },
					'k'
				);
				expect(charges_for(v, ['register'], { ip: 'mac' })).toEqual([
					{ rule: 'register:20/h:ip', bucket: 'mac', limit: 20, windowMs: 3_600_000 }
				]);
			})
	);

	it('a limit two of a holder’s policies both declare is one bucket, charged once', () => {
		const rep = auth(['rep']);
		const twice = { ...rep, limits: [...rep.limits, ...rep.limits] };
		expect(charges_for(twice, ['act'], { actor: 'u' })).toEqual(
			charges_for(rep, ['act'], { actor: 'u' })
		);
		expect(charges_for(twice, ['act'], { actor: 'u' })).toHaveLength(1);
	});

	it.effect('compiled once per key; a run holds exactly its policies', () =>
		Effect.gen(function* () {
			const as = new Authorities(m, 'r1');
			const h: Holder = { actor: member(), admin: false, policies: ['rep'] };
			const x = yield* as.compile(h, 'x');
			expect(yield* as.compile(h, 'x')).toBe(x);
			expect(yield* as.compile(h, 'y')).not.toBe(x);
			expect((yield* as.visitor('careers', 'v1')).policies).toEqual(['auditor']);
		})
	);

	it.effect(
		'past its bound the authority used longest ago is compiled again, never one in use',
		() =>
			Effect.gen(function* () {
				const as = new Authorities(m, 'r1', { max: 2 });
				const h: Holder = { actor: member(), admin: false, policies: ['rep'] };
				const x = yield* as.compile(h, 'x'),
					y = yield* as.compile(h, 'y');
				expect(yield* as.compile(h, 'x')).toBe(x);
				yield* as.compile(h, 'z');
				expect(yield* as.compile(h, 'x')).toBe(x);
				expect(yield* as.compile(h, 'y')).not.toBe(y);
			})
	);

	it.effect(
		'surface-owned personal connections compile native own-row sys_integration arms for internal members only',
		() =>
			Effect.gen(function* () {
				const withPersonal: EngineManifest = {
					...m,
					workspace: {
						...m.workspace,
						personal_connections: [{ type: 'personal_whatsapp', policies: ['connector'] }]
					},
					integrations: {
						gcal: {
							description: 'Calendar',
							driver: 'calendar',
							scope: 'personal',
							policies: ['connector']
						}
					},
					policies: {
						...m.policies,
						connector: {
							audience: 'member',
							description: 'Personal connections',
							grants: {}
						}
					}
				};
				const staff = yield* compile_authority(
					withPersonal,
					{ actor: member(), admin: false, policies: ['connector'] },
					'staff'
				);
				expect(staff.capabilities.personal_connections).toEqual(['gcal', 'personal_whatsapp']);
				const sys = required(staff.models.sys_integration);
				expect(sys.read.default?.sys_integration).toEqual([
					{
						policy: '$personal_connections',
						where: {
							t: 'and',
							of: [
								{ t: 'cmp', field: 'owner', op: 'eq', arg: { _tag: 'Var', text: 'actor.id' } },
								{
									t: 'in',
									field: 'integration',
									negated: false,
									args: ['gcal', 'personal_whatsapp']
								}
							]
						}
					}
				]);
				expect(sys.create).toEqual([
					{
						policy: '$personal_connections',
						columns: {
							sys_integration: [
								'integration',
								'name',
								'owner',
								'configuration',
								'listen',
								'classifier'
							]
						},
						check: false
					}
				]);
				expect(sys.update).toEqual([
					{
						policy: '$personal_connections',
						columns: {
							sys_integration: [
								'name',
								'active',
								'configuration',
								'import_start',
								'listen',
								'classifier'
							]
						},
						check: false
					}
				]);
				expect(sys.delete).toEqual([{ policy: '$personal_connections', check: false }]);

				const ext = yield* compile_authority(
					withPersonal,
					{ actor: member({ external: true }), admin: false, policies: ['connector'] },
					'ext'
				);
				expect(ext.capabilities.personal_connections).toEqual([]);
				expect(ext.models.sys_integration).toBeUndefined();

				const visitor = yield* compile_authority(
					withPersonal,
					{
						actor: { kind: 'visitor', app: 'careers', visitor: 'v' },
						admin: false,
						policies: ['connector']
					},
					'visitor'
				);
				expect(visitor.capabilities.personal_connections).toEqual([]);
				expect(visitor.models.sys_integration).toBeUndefined();
			})
	);

	it.effect(
		'extends inherits grants, tools, and surface admission transitively; kiosk-only omits sys_team kernel; manifestAccess indexes both directions',
		() =>
			Effect.gen(function* () {
				const { manifestAccess } = yield* Effect.promise(
					() => import('../src/engine/access/manifest-access.ts')
				);
				const rich: EngineManifest = {
					...m,
					policies: {
						...m.policies,
						base_rep: {
							audience: 'member',
							description: 'Base rep',
							grants: {
								orders: { queries: { default: {} } }
							},
							tools: ['browser']
						},
						senior_rep: {
							audience: 'member',
							extends: ['base_rep'],
							description: 'Senior rep',
							grants: {
								orders: { update: { moves: { status: ['draft->submitted'] } } }
							}
						},
						floor_kiosk: {
							audience: 'kiosk',
							description: 'Shop floor kiosk',
							grants: {
								orders: { queries: { default: {} } }
							}
						},
						bg_worker: {
							audience: 'system',
							description: 'Background worker',
							grants: {
								orders: { queries: { default: {} }, update: {} }
							}
						}
					},
					apps: {
						sales: {
							title: 'Sales',
							description: 'Sales',
							icon: 'lucide:store',
							policies: ['base_rep', 'senior_rep'],
							pages: {
								list: { title: 'List' },
								margins: { title: 'Margins', policies: ['senior_rep'] }
							}
						},
						floor: {
							title: 'Floor',
							description: 'Floor kiosk',
							icon: 'lucide:tablet',
							shell: 'kiosk',
							policies: ['floor_kiosk'],
							launchers: ['senior_rep'],
							pages: { scan: { title: 'Scan' } }
						}
					},
					automations: {
						recompute: {
							description: 'Recompute',
							policies: ['bg_worker'],
							starters: ['senior_rep']
						}
					}
				};

				const senior = yield* compile_authority(
					rich,
					{ actor: member(), admin: false, policies: ['senior_rep'] },
					'senior'
				);
				expect(senior.models.orders?.read.default).toBeDefined();
				expect(senior.models.orders?.update.length).toBeGreaterThan(0);
				expect(senior.capabilities.tools).toEqual(['browser']);
				expect(senior.capabilities.apps).toContain('sales');
				expect(senior.automations).toContain('recompute');

				// Kiosk-only holder gets NO member kernel sys_team grant
				const kioskAuth = yield* compile_authority(
					rich,
					{ actor: member(), admin: false, policies: ['floor_kiosk'] },
					'kiosk'
				);
				expect(kioskAuth.models.orders?.read.default).toBeDefined();
				expect(kioskAuth.models.sys_team).toBeUndefined();

				// Authorities.policy compiles a standalone policy POV cleanly
				const mockDb = TenantDb.typed({
					read: () => Effect.succeed([{ rows: [], affected: 0 }]),
					write: () => Effect.succeed({ rows: [], affected: 0 }),
					transaction: () => Effect.die(new Error('unused'))
				});
				const auths = new Authorities(rich, 'r1');
				const previewer = member();
				if (previewer.kind !== 'member') throw new Error('expected member actor');
				const previewSenior = yield* auths.policy(mockDb, previewer, 'senior_rep');
				expect(previewSenior?.admin).toBe(false);
				expect(previewSenior?.policies).toEqual(['senior_rep']);
				expect(previewSenior?.capabilities.apps).toContain('sales');

				// Bidirectional manifestAccess query
				const access = manifestAccess(rich);
				expect(access.policies.senior_rep?.extends).toEqual(['base_rep']);
				expect(access.policies.senior_rep?.apps.sales).toEqual(['list', 'margins']);
				expect(access.policies.base_rep?.apps.sales).toEqual(['list']);
				expect(access.policies.senior_rep?.launchable_kiosks).toEqual(['floor']);
				expect(access.policies.floor_kiosk?.executed_kiosks).toEqual(['floor']);
				expect(access.policies.senior_rep?.automations).toEqual(['recompute']);
				expect(access.surfaces.pages['sales/margins']).toEqual(['senior_rep']);
				expect(access.surfaces.kiosks.floor?.policies).toEqual(['floor_kiosk']);
				expect(access.surfaces.kiosks.floor?.launchers).toEqual(['senior_rep']);
			})
	);
});

describe('engine/identity: remembered member rows', () => {
	it.effect('a remembered row is read again once the session memo passes', () =>
		Effect.gen(function* () {
			let reads = 0;
			const db = TenantDb.typed({
				read: ([statement]) =>
					Effect.sync(() => {
						// no team, no open approval request naming the member, and default agent settings
						if (
							statement?.text.includes('fus_approvals') ||
							statement?.text.includes('FROM sys_team') ||
							statement?.text.includes('FROM sys_config')
						)
							return [{ rows: [], affected: 0 }];
						reads++;
						const user = {
							id: 'u1',
							email: null,
							phone: null,
							kind: 'staff',
							active: true,
							admin: false,
							team: null,
							party: null,
							signup: false,
							revision: 1
						};
						return [{ rows: [user], affected: 0 }];
					}),
				write: () => Effect.succeed({ rows: [], affected: 0 }),
				transaction: () => Effect.die(new Error('unused'))
			});
			const as = new Authorities(m, 'r1', { cache: 'session' });
			yield* as.member(db, 'bootstrap', 'u1');
			yield* as.member(db, 'bootstrap', 'u1');
			expect(reads).toBe(1);
			yield* TestClock.adjust(MEMO_MS);
			yield* as.member(db, 'bootstrap', 'u1');
			expect(reads).toBe(2);
			// a statement writing people reads it again at once
			yield* db.write({
				text: 'UPDATE "sys_user" t SET admin = false WHERE t.id = $1',
				params: ['u1']
			});
			yield* as.member(db, 'bootstrap', 'u1');
			expect(reads).toBe(3);
		})
	);
	it.effect('the team graph is read again after a team write or once the session memo passes', () =>
		Effect.gen(function* () {
			let reads = 0;
			const db = TenantDb.typed({
				read: () =>
					Effect.sync(() => {
						reads++;
						return [{ rows: [], affected: 0 }];
					}),
				write: () => Effect.succeed({ rows: [], affected: 0 }),
				transaction: () => Effect.die(new Error('unused'))
			});
			yield* teamGraph(db);
			yield* teamGraph(db);
			expect(reads).toBe(1);
			// a statement that only reads teams writes none
			yield* db.write({
				text: 'INSERT INTO fus_approvals (route) SELECT policies FROM sys_team',
				params: []
			});
			yield* teamGraph(db);
			expect(reads).toBe(1);
			yield* db.write({ text: 'UPDATE sys_team SET name = $1', params: ['Ops'] });
			yield* teamGraph(db);
			expect(reads).toBe(2);
			yield* TestClock.adjust(MEMO_MS);
			yield* teamGraph(db);
			expect(reads).toBe(3);
		})
	);
});

describe('engine/access: rate windows', () => {
	it('the second request over a 1/min limit is refused, refusals count, and the window rolls', () => {
		const w = new RateWindows();
		const c = [{ rule: 'act', bucket: 'u1', ...parse_rate('1/min') }];
		expect(w.charge(c, 0)).toEqual({ ok: true });
		expect(w.charge(c, 1_000)).toEqual({ ok: false, retryAfter: 59 });
		expect(w.charge(c, 60_000)).toEqual({ ok: true });
		expect(parse_rate('1/15min')).toEqual({ limit: 1, windowMs: 900_000 });
	});

	it('forgets the limit that ends soonest when full of open ones; a bucket restarts from its persisted count', () => {
		const w = new RateWindows(2);
		const c = (bucket: string) => [{ rule: 'act', bucket, limit: 1, windowMs: 60_000 }];
		const hour = [{ rule: 'agent', bucket: 'a', limit: 1, windowMs: 3_600_000 }];
		w.charge(hour, 0);
		w.charge(c('a'), 0);
		w.charge(c('b'), 0);
		expect(w.charge(hour, 0)).toEqual({ ok: false, retryAfter: 3_600 }); // the oldest, kept
		expect(w.charge(c('a'), 0).ok).toBe(true); // its minute made room for b's
		const fresh = new RateWindows(2);
		fresh.load([{ rule: 'act', bucket: 'b', end: 60_000, n: 1 }], 0);
		expect(fresh.charge(c('b'), 0).ok).toBe(false);
	});

	it('one IPv6 /64 is one bucket', () => {
		expect(addressBucket('2001:db8:1:2:aaaa::1')).toBe(
			addressBucket('2001:db8:1:2:bbbb:cccc:dddd:eeee')
		);
		expect(addressBucket('2001:db8:1:3::1')).not.toBe(addressBucket('2001:db8:1:2::1'));
		expect(addressBucket('::ffff:1.2.3.4')).toBe('1.2.3.4');
	});
});
