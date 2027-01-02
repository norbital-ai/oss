// Positive and negative tests for Phase 3 static i18n checks (`messages.ts`) and purely static policy/API
// contradiction checks (`rules.ts` + `source.ts`).
import { describe, expect, it } from 'vitest';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import { manifest as baseManifest } from '../../fuselage/tests/engine-fixture.ts';
import type { Discovered } from '../src/compiler/discover.ts';
import {
	messageAdvice,
	messageRules,
	partialLocaleReleaseRules
} from '../src/compiler/check/messages.ts';
import { checkAdvice, checkRules } from '../src/compiler/check/rules.ts';
import { sourceRules } from '../src/compiler/check/source.ts';

const where = (role: string, name: string) => `${role}:${name}`;

const orderModel: EngineManifest['models'][string] = {
	description: 'models.order.description',
	record_label: 'record.code',
	fields: {
		code: { kind: 'text' },
		channel: { kind: 'enum', values: ['web', 'pos'], default: 'web' },
		note: { kind: 'text', optional: true },
		status: {
			kind: 'state',
			initial: 'draft',
			states: {
				draft: { to: ['approved'] },
				approved: { to: ['paid'] },
				paid: {}
			}
		}
	},
	locks: {
		paid_lock: { where: { status: { eq: 'paid' } } }
	},
	messages: {
		paid_lock: 'order.paid_locked'
	}
};

const orderLineModel: EngineManifest['models'][string] = {
	description: 'models.order_line.description',
	record_label: 'record.sku',
	fields: {
		sku: { kind: 'text' },
		qty: { kind: 'int' }
	}
};

const makeManifest = (overrides: Partial<EngineManifest> = {}): EngineManifest => ({
	...baseManifest,
	workspace: {
		...baseManifest.workspace,
		languages: ['en', 'zh']
	},
	models: {
		order: orderModel,
		order_line: orderLineModel
	},
	relationships: {
		'order_line.order_id': { to: 'order', inverse: 'lines', owned: true }
	},
	exposures: {
		order: {
			queries: {
				default: { order: { fields: 'all' } },
				picker: { order: { fields: ['code'] } },
				full_copy: { order: { fields: 'all' } }
			},
			create: {
				columns: {
					order: ['code', 'channel'],
					'order.lines': ['sku', 'qty']
				}
			},
			update: {
				columns: { order: ['code', 'note', 'status'] }
			},
			delete: {}
		},
		order_line: {
			queries: { default: { order_line: { fields: 'all' } } }
		}
	},
	policies: {
		staff: {
			audience: 'member',
			description: 'Plain English description for staff policy',
			grants: {
				order: {
					queries: { default: {} },
					create: { columns: { order: ['code'], 'order.lines': ['sku', 'qty'] } },
					update: {
						columns: { order: ['code', 'note', 'status'] },
						where: { status: { in: ['draft', 'approved'] } },
						refuse: 'order.cannot_edit',
						moves: { status: ['draft->approved', 'approved->paid'] }
					},
					delete: { where: { status: { eq: 'draft' } }, refuse: 'order.cannot_delete' }
				}
			}
		}
	},
	automations: {},
	apps: {},
	...overrides
});

describe('Phase 3 static i18n checks', () => {
	const files: readonly Discovered[] = [
		{ role: 'workspace', name: '', path: 'src/+workspace.ts' },
		{ role: 'model', name: 'order', path: 'src/data/model/order/+model.ts' },
		{ role: 'policy', name: 'staff', path: 'src/access_control/policy/+staff.policy.ts' },
		{ role: 'messages', name: '', path: 'src/i18n/+messages.ts' },
		{ role: 'locale', name: 'zh', path: 'src/i18n/+zh.messages.ts' },
		{ role: 'page', name: 'sales/orders', path: 'src/app/sales/+orders.page.svelte' }
	];

	it('validates policy refuse keys & constraint messages, rejects duplicate keys, incomplete enum templates, partial releases, and flags untranslated copy', () => {
		const m = makeManifest();
		const sources = new Map<string, string>([
			[
				'src/i18n/+messages.ts',
				`export default messages({
					'models.order.description': 'Orders',
					'models.order_line.description': 'Order lines',
					'order.paid_locked': 'Order is paid and locked',
					'order.cannot_edit': 'Cannot edit order',
					'order.cannot_delete': 'Cannot delete order',
					'order.cannot_delete': 'Duplicate delete message',
					'status.draft': 'Draft',
					'status.approved': 'Approved'
				});`
			],
			[
				'src/i18n/+zh.messages.ts',
				`export default messages({
					'models.order.description': '订单',
					'models.order_line.description': '订单行',
					'order.paid_locked': 'Order is paid and locked',
					'order.cannot_edit': '无法编辑订单'
				}, { partial: true });`
			],
			[
				'src/app/sales/+orders.page.svelte',
				`<script lang="ts">
					let { ctx, row }: { ctx: any; row: { status: string } } = $props();
					const label = ctx.t(\`status.\${row.status}\`);
				</script>
				<p>{label}</p>`
			]
		]);

		// Check mode allows { partial: true }, catches duplicate key & incomplete enum ('status.paid' missing)
		const checkErrors = messageRules(files, sources, m);
		expect(checkErrors.map((e) => e.code)).toContain('check/messages-duplicate-key');
		expect(checkErrors.map((e) => e.code)).toContain('check/messages-incomplete-enum');
		expect(checkErrors.map((e) => e.code)).not.toContain('check/messages-partial-release');
		// Plain-text policy.description is NOT flagged
		expect(checkErrors.some((e) => e.message.includes('Plain English description'))).toBe(false);

		// Release build rejects { partial: true }
		expect(partialLocaleReleaseRules(files, sources).map((e) => e.code)).toEqual([
			'check/messages-partial-release'
		]);
		expect(
			messageRules(files, sources, m, undefined, { release: true }).map((e) => e.code)
		).toContain('check/messages-partial-release');

		// Advisory flags multi-word English copied verbatim into +zh.messages.ts
		const advice = messageAdvice(files, sources);
		expect(advice.map((a) => a.code)).toEqual(['check/messages-untranslated-copy']);
		expect(advice[0]?.message).toContain('order.paid_locked');

		// Undeclared policy.grants.<m>.<verb>.refuse and model.constraints.<name>.message fail check/messages-undeclared-key
		const badManifest = makeManifest({
			models: {
				...m.models,
				order: { ...orderModel, messages: { paid_lock: 'Raw untranslated constraint message' } }
			},
			policies: {
				staff: {
					audience: 'member',
					description: 'Plain text policy description stays allowed',
					grants: {
						order: {
							queries: { default: {} },
							delete: { where: { status: { eq: 'draft' } }, refuse: 'Raw untranslated refusal' }
						}
					}
				}
			}
		});
		const undeclared = messageRules(files, sources, badManifest).filter(
			(e) => e.code === 'check/messages-undeclared-key'
		);
		expect(undeclared.some((e) => e.message.includes('constraints.paid_lock.message'))).toBe(true);
		expect(undeclared.some((e) => e.message.includes('grants.order.delete.refuse'))).toBe(true);
	});

	it('passes cleanly when catalogs have unique keys, complete enum variants, and localized strings', () => {
		const m = makeManifest();
		const sources = new Map<string, string>([
			[
				'src/i18n/+messages.ts',
				`export default messages({
					'models.order.description': 'Orders',
					'models.order_line.description': 'Order lines',
					'order.paid_locked': 'Order is paid and locked',
					'order.cannot_edit': 'Cannot edit order',
					'order.cannot_delete': 'Cannot delete order',
					'status.draft': 'Draft',
					'status.approved': 'Approved',
					'status.paid': 'Paid'
				});`
			],
			[
				'src/i18n/+zh.messages.ts',
				`export default messages({
					'models.order.description': '订单',
					'models.order_line.description': '订单行',
					'order.paid_locked': '订单已付款并锁定',
					'order.cannot_edit': '无法编辑订单',
					'order.cannot_delete': '无法删除订单',
					'status.draft': '草稿',
					'status.approved': '已批准',
					'status.paid': '已付款'
				});`
			],
			[
				'src/app/sales/+orders.page.svelte',
				`<script>
					let { ctx, row } = $props();
					const label = ctx.t(\`status.\${row.status}\`);
				</script>
				<p>{label}</p>`
			]
		]);

		expect(messageRules(files, sources, m, undefined, { release: true })).toEqual([]);
		expect(messageAdvice(files, sources)).toEqual([]);
	});
});

describe('Phase 3 static policy & API contradiction checks', () => {
	it('catches disjoint-write-scope, unreachable-move, locked-write-field, unsatisfiable-create, mixed-query-scope, child-create-required, and unused limits', () => {
		const broken = makeManifest({
			workspace: {
				tz: 'UTC',
				locale: 'en',
				limits: {
					broken_policy: {
						register: '10/h',
						convert: '5/min',
						read: '100/min'
					}
				}
			},
			policies: {
				broken_policy: {
					audience: 'member',
					description: 'Contradictory policy',
					grants: {
						order: {
							queries: {
								default: { scopes: { order: { status: { eq: 'draft' } } } },
								full_copy: {} // unscoped and NOT strictly narrower than default
							},
							create: {
								columns: {
									order: ['code'], // omits 'channel' (has default 'web') & 'note' (optional -> null)
									'order.lines': ['sku'] // omits required 'qty'!
								},
								where: {
									and: [
										{ status: { eq: 'approved' } }, // contradicts initial 'draft'
										{ channel: { eq: 'pos' } }, // contradicts default 'web'
										{ note: { is_null: false } } // contradicts optional null without filled
									]
								}
							},
							update: {
								columns: { order: ['code', 'status'] },
								where: { status: { eq: 'paid' } }, // locked state + disjoint from draft query + excludes draft->approved
								moves: { status: ['draft->approved'] }
							},
							delete: {
								where: { status: { eq: 'approved' } } // disjoint from draft query (if only default were granted)
							}
						}
					}
				},
				disjoint_only: {
					audience: 'member',
					description: 'Disjoint delete/update policy',
					grants: {
						order: {
							queries: { default: { scopes: { order: { status: { eq: 'draft' } } } } },
							delete: { where: { status: { eq: 'paid' } } }
						}
					}
				}
			}
		});

		const errors = checkRules(broken, { automations: [] }, where);
		const codes = errors.map((e) => e.code);
		expect(codes).toContain('access/disjoint-write-scope');
		expect(codes).toContain('access/unreachable-move');
		expect(codes).toContain('access/locked-write-field');
		expect(codes).toContain('access/unsatisfiable-create');
		expect(codes).toContain('access/mixed-query-scope');
		expect(codes).toContain('access/child-create-required');

		const advice = checkAdvice(broken, where);
		expect(advice.filter((a) => a.code === 'limits/unused-target').map((a) => a.message)).toEqual([
			expect.stringContaining('limits.broken_policy.register'),
			expect.stringContaining('limits.broken_policy.convert')
		]);

		// Positive case: clean manifest with narrower unscoped picker query passes with zero contradictions
		const clean = makeManifest({
			workspace: { tz: 'UTC', locale: 'en', limits: { staff: { read: '100/min', act: '50/min' } } },
			policies: {
				staff: {
					audience: 'member',
					description: 'Clean staff policy',
					grants: {
						order: {
							queries: {
								default: { scopes: { order: { status: { in: ['draft', 'approved'] } } } },
								picker: {} // strictly narrower (['code'] vs 'all')
							},
							create: {
								columns: { order: ['code'], 'order.lines': ['sku', 'qty'] },
								where: { status: { eq: 'draft' }, channel: { eq: 'web' } }
							},
							update: {
								columns: { order: ['code', 'status'] },
								where: { status: { eq: 'draft' } },
								moves: { status: ['draft->approved'] }
							}
						}
					}
				}
			}
		});
		expect(checkRules(clean, { automations: [] }, where)).toEqual([]);
		expect(checkAdvice(clean, where).filter((a) => a.code === 'limits/unused-target')).toEqual([]);
	});

	it('reads every operator a policy writes, `ne` and a negated list included', () => {
		type Grant = EngineManifest['policies'][string]['grants'][string];
		type Where = NonNullable<NonNullable<Grant['delete']>['where']>;
		/** The findings on one policy of the order model, its locks replaced by `lock` where one is given. */
		const findings = (grant: Grant, lock: Where = { status: { eq: 'paid' } }) =>
			checkRules(
				makeManifest({
					workspace: { tz: 'UTC', locale: 'en' },
					models: {
						order: { ...orderModel, locks: { paid_lock: { where: lock } } },
						order_line: orderLineModel
					},
					policies: {
						clerk: { audience: 'member', description: 'Clerk', grants: { order: grant } }
					}
				}),
				{ automations: [] },
				where
			).map((e) => e.code);
		const reads = (scope: Where) => ({
			queries: { default: { scopes: { order: scope } } }
		});

		// the rows a delete may take are none the policy reads, however the read says so
		const paid = { where: { status: 'paid' } };
		for (const unpaid of [
			{ status: { ne: 'paid' } },
			{ not: { status: 'paid' } },
			{ not: { status: { eq: 'paid' } } },
			{ not: { status: { in: ['paid', 'approved'] } } }
		])
			expect(findings({ ...reads(unpaid), delete: paid }), JSON.stringify(unpaid)).toEqual([
				'access/disjoint-write-scope'
			]);
		for (const met of [{ status: { ne: 'draft' } }, { not: { status: { ne: 'paid' } } }])
			expect(findings({ ...reads(met), delete: paid }), JSON.stringify(met)).toEqual([]);

		// a state its own update leaves out, and a create that refuses the state every row starts in
		expect(
			findings({
				...reads({ status: { ne: 'paid' } }),
				create: { columns: { order: ['code'] }, where: { status: { ne: 'draft' } } },
				update: {
					columns: { order: ['status'] },
					where: { status: { ne: 'draft' } },
					moves: { status: ['draft->approved'] }
				}
			})
		).toEqual(['access/unreachable-move', 'access/unsatisfiable-create']);

		// a lock on every state but one leaves nothing to write in the others
		const writes = (state: string) => ({
			queries: { default: {} },
			update: { columns: { order: ['code'] }, where: { status: state } }
		});
		for (const lock of [{ status: { ne: 'draft' } }, { status: { in: ['approved', 'paid'] } }]) {
			expect(findings(writes('paid'), lock), JSON.stringify(lock)).toEqual([
				'access/locked-write-field'
			]);
			expect(findings(writes('draft'), lock), JSON.stringify(lock)).toEqual([]);
		}
		// a lock that asks more than the state does not lock every row in it
		expect(findings(writes('paid'), { status: { ne: 'draft' }, channel: 'web' })).toEqual([]);
		expect(findings(writes('paid'), { status: { ne: 'draft', in: ['approved'] } })).toEqual([]);
	});

	it('catches access/actor-scoped-verdict, access/automation-missing-grant, and access/public-missing-grant', () => {
		const base = makeManifest();
		const orderExposure = base.exposures['order'];
		if (orderExposure === undefined) throw new Error('missing order exposure');
		const m = makeManifest({
			policies: {
				auto_policy: {
					audience: 'system',
					description: 'Automation policy',
					grants: {
						order: {
							queries: { default: {} },
							update: { columns: { order: ['note'] }, verdict: true }
						}
					}
				},
				sync_policy: {
					audience: 'system',
					description: 'Sync policy',
					grants: {
						order: {
							queries: { default: {} },
							update: { columns: { order: ['note'] }, verdict: true }
						}
					}
				},
				visitor_policy: {
					audience: 'visitor',
					description: 'Public visitor policy',
					grants: {
						order: {
							queries: { picker: {} }
						}
					}
				}
			},
			exposures: {
				...base.exposures,
				order: {
					...orderExposure,
					syncs: {
						erp: { with: 'erp_api', read: true, policies: ['sync_policy'] }
					}
				}
			},
			integrations: {
				erp_api: {
					description: 'ERP',
					driver: 'http'
				}
			},
			automations: {
				reconcile: {
					description: 'Reconcile orders',
					policies: ['auto_policy']
				},
				secret_rpc: {
					description: 'Internal RPC',
					mode: 'call',
					policies: ['auto_policy']
				}
			},
			apps: {
				portal: {
					title: 'Portal',
					description: 'Public portal',
					icon: 'globe',
					audience: { public: ['visitor_policy'] },
					pages: { home: { title: 'Home' } }
				}
			}
		});

		const files: readonly Discovered[] = [
			{
				role: 'policy',
				name: 'auto_policy',
				path: 'src/access_control/policy/+auto_policy.policy.ts'
			},
			{
				role: 'policy',
				name: 'sync_policy',
				path: 'src/access_control/policy/+sync_policy.policy.ts'
			},
			{
				role: 'policy',
				name: 'visitor_policy',
				path: 'src/access_control/policy/+visitor_policy.policy.ts'
			},
			{ role: 'automation', name: 'reconcile', path: 'src/automation/+reconcile.automation.ts' },
			{ role: 'page', name: 'portal/home', path: 'src/app/portal/+home.page.svelte' }
		];

		const sources = new Map<string, string>([
			[
				'src/access_control/policy/+auto_policy.policy.ts',
				`export default policy({
					audience: 'system',
					description: 'Automation policy',
					grants: {
						order: {
							update: {
								verdict: function*(batch, ctx) {
									if (ctx.actor.id === 'u1') return { ok: true };
									return { ok: false };
								}
							}
						}
					}
				});`
			],
			[
				'src/access_control/policy/+sync_policy.policy.ts',
				`export default policy({
					audience: 'system',
					description: 'Sync policy',
					grants: {
						order: {
							update: {
								verdict: function*(batch, ctx) {
									if (ctx.actor.instance === 'inst-1') return { ok: true };
									return { ok: false };
								}
							}
						}
					}
				});`
			],
			[
				'src/automation/+reconcile.automation.ts',
				`export default automation({
					policies: ['auto_policy'],
					run: function*(input, ctx) {
						yield* ctx.query.order({ name: 'default' });
						yield* ctx.query.order({ name: 'picker' }); // lent via narrowerThan(default)
						yield* ctx.delete.order([]);
						yield* ctx.query.order_line({ name: 'default' });
					}
				});`
			],
			[
				'src/app/portal/+home.page.svelte',
				`<script>
					let { ctx } = $props();
					const me = $derived(ctx.actor?.kind === 'member');
					const ok = ctx.query.order({ name: 'picker' });
					const signedOnly = $derived(me ? ctx.query.order_line({ name: 'default' }) : null);
					const bad = ctx.query.order({ name: 'default' });
					const runBad = () => ctx.run.secret_rpc({});
				</script>
				<p>{ok.current?.rows.length}{signedOnly?.current?.rows.length}{bad.current?.rows.length}</p>`
			]
		]);

		const findings = sourceRules(m, sources, files);
		// auto_policy verdict using ctx.actor.id is flagged; sync_policy using ctx.actor.instance is allowed!
		const actorFindings = findings.filter((f) => f.code === 'access/actor-scoped-verdict');
		expect(actorFindings).toHaveLength(1);
		expect(actorFindings[0]?.path).toBe('src/access_control/policy/+auto_policy.policy.ts');

		// automation missing grants: delete.order and query.order_line(default) flagged; query.order(default & lent picker) allowed
		const autoMissing = findings.filter((f) => f.code === 'access/automation-missing-grant');
		expect(autoMissing).toHaveLength(2);
		expect(autoMissing.some((f) => f.message.includes('ctx.delete.order'))).toBe(true);
		expect(
			autoMissing.some((f) => f.message.includes("ctx.query.order_line({ name: 'default' })"))
		).toBe(true);

		// public page missing grants: unguarded query.order(default) and run.secret_rpc flagged; picker and actor-guarded order_line allowed
		const pubMissing = findings.filter((f) => f.code === 'access/public-missing-grant');
		expect(pubMissing).toHaveLength(2);
		expect(pubMissing.some((f) => f.message.includes("ctx.query.order({ name: 'default' })"))).toBe(
			true
		);
		expect(pubMissing.some((f) => f.message.includes('ctx.run.secret_rpc'))).toBe(true);
	});
});
