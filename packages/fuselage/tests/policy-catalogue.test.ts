// Pure unit tests for `policyCatalogue` (`shell/settings/policy-catalogue.ts`): verifies static
// manifest + runtime usage projection, MEMBER vs VISITOR defaults, fixed platform START_LIMIT,
// envoy `per: 'envoy'` labeling, no synthetic `envoys.receive` default, and strict schema shape.
import { describe, expect, it } from '@effect/vitest';
import { Result, Schema } from 'effect';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { PolicySummary } from '../src/protocol/shell-schemas.ts';
import { MEMBER_RATE_DEFAULTS, VISITOR_RATE_DEFAULTS } from '../src/engine/access/authority.ts';
import {
	PLATFORM_SECURITY_LIMITS,
	START_RATE_LIMIT,
	policyCatalogue
} from '../src/shell/settings/policy-catalogue.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: {
			tz: 'UTC',
			locale: 'en',
			signup: { via: ['email'], policies: ['member_basic'] },
			personal_connections: [{ type: 'personal_email', policies: ['contractor'] }],
			limits: {
				contractor: {
					act: '100/min',
					upload: { rate: '20/min', per: 'actor' }
				},
				whatsapp_desk: {
					'envoys.receive': ['10/min', { rate: '120/h', per: 'subject' }],
					agent: '60/h'
				},
				portal_visitor: {
					read: { rate: '300/min', per: 'ip' }
				},
				shared_ops: {
					'envoys.receive': { rate: '50/h', per: 'subject' },
					agent: '200/h'
				}
			}
		},
		models: {
			tickets: {
				description: 'Support ticket',
				record_label: 'record.title',
				fields: {
					title: { kind: 'text' },
					status: {
						kind: 'state',
						states: { open: { to: ['closed'] }, closed: {} },
						initial: 'open'
					},
					priority: {
						kind: 'state',
						states: { low: { to: ['high'] }, high: {} },
						initial: 'low'
					}
				}
			},
			notes: {
				description: 'Internal note',
				record_label: 'record.body',
				fields: { body: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			tickets: {
				queries: {
					default: { tickets: { fields: 'all' } },
					public_status: { tickets: { fields: ['title', 'status'] } }
				},
				create: { columns: { tickets: ['title'] } },
				update: { columns: { tickets: ['title', 'status'] } },
				delete: {},
				syncs: {
					csv: { with: 'erp', read: true, starters: ['contractor'] }
				}
			},
			notes: {
				queries: { default: { notes: { fields: 'all' } } }
			}
		},
		integrations: {},
		policies: {
			contractor: {
				audience: 'member',
				description: 'Field contractors',
				grants: {
					tickets: {
						queries: {
							default: {
								scopes: { tickets: { status: { eq: 'open' } } },
								history: true
							}
						},
						create: { columns: { tickets: ['title'] }, verdict: true },
						update: {
							columns: { tickets: ['status'] },
							where: { status: { eq: 'open' } },
							moves: { status: ['open->closed'] }
						},
						delete: { where: { status: { eq: 'open' } } }
					}
				},
				tools: ['run_js']
			},
			member_basic: {
				audience: 'member',
				description: 'Default signed-up staff',
				grants: {
					tickets: {
						queries: { default: {} },
						update: { moves: 'all' },
						erase: {}
					}
				}
			},
			whatsapp_desk: {
				audience: 'member',
				description: 'WhatsApp envoy policy',
				grants: {
					tickets: { queries: { default: {} } }
				}
			},
			silent_envoy: {
				audience: 'member',
				description: 'Envoy policy without envoys.receive limit',
				grants: {
					tickets: { queries: { default: {} } }
				}
			},
			shared_ops: {
				audience: 'member',
				description: 'Shared by staff team and envoy',
				grants: {
					tickets: { queries: { default: {} } }
				}
			},
			portal_visitor: {
				audience: 'member',
				description: 'Public portal visitor',
				grants: {
					tickets: { queries: { public_status: {} } }
				}
			},
			public_kiosk_pol: {
				audience: 'member',
				description: 'Public lobby kiosk',
				grants: {
					tickets: { queries: { public_status: {} } }
				}
			},
			member_kiosk_pol: {
				audience: 'member',
				description: 'Signed-in warehouse kiosk',
				grants: {
					tickets: { queries: { default: {} } }
				}
			}
		},
		automations: {
			dispatch_job: {
				description: 'Dispatches a job',
				policies: ['contractor'],
				starters: ['contractor'],
				on: [{ cron: '0 * * * *' }]
			}
		},
		apps: {
			ops: {
				title: 'Ops',
				description: 'Operations',
				icon: 'wrench',
				policies: ['contractor'],
				pages: { home: { title: 'Home', icon: 'home' } }
			},
			portal: {
				title: 'Portal',
				description: 'Public tracker',
				icon: 'globe',
				audience: { public: ['portal_visitor'] },
				pages: { home: { title: 'Home', icon: 'home' } }
			},
			lobby_kiosk: {
				title: 'Lobby',
				description: 'Public kiosk',
				icon: 'tablet',
				shell: 'kiosk',
				audience: { public: ['public_kiosk_pol'] },
				pages: { home: { title: 'Home', icon: 'home' } }
			},
			floor_kiosk: {
				title: 'Floor',
				description: 'Member kiosk',
				icon: 'tablet',
				shell: 'kiosk',
				audience: 'members',
				policies: ['member_kiosk_pol'],
				pages: { home: { title: 'Home', icon: 'home' } }
			}
		},
		custom_fields: {},
		agent: { skills: {} }
	})
);

describe('policyCatalogue', () => {
	const catalogue = policyCatalogue(manifest, {
		teams: [
			{ id: 't-field', name: 'Field Crew', policies: ['contractor'] },
			{ id: 't-ops', name: 'Ops Team', policies: ['shared_ops'] }
		],
		envoys: [
			{ id: 'e-wa', name: 'WhatsApp Desk', policies: ['whatsapp_desk'] },
			{ id: 'e-silent', name: 'Quiet Desk', policies: ['silent_envoy'] },
			{ id: 'e-shared', name: 'Shared Desk', policies: ['shared_ops'] }
		],
		instances: [
			{
				id: 'mcp-shared',
				name: 'Linear MCP',
				integration: 'mcp',
				owner: null,
				configuration: { policies: ['contractor'] }
			},
			{
				id: 'mcp-personal',
				name: 'Personal MCP',
				integration: 'mcp',
				owner: 'u1',
				configuration: { policies: ['contractor'] }
			},
			{
				id: 'mail-1',
				name: 'Mail',
				integration: 'email',
				owner: null,
				configuration: { policies: ['contractor'] }
			}
		]
	});

	const byName = (name: string) => {
		const found = catalogue.find((item) => item.name === name);
		if (found === undefined) throw new Error(`Missing policy '${name}'`);
		return found;
	};

	it('decodes strictly against PolicySummary with no excess properties', () => {
		expect(
			Schema.decodeUnknownSync(Schema.Array(PolicySummary))(catalogue, {
				onExcessProperty: 'error'
			})
		).toEqual(catalogue);
		expect(catalogue.map((p) => p.name)).toEqual([...catalogue.map((p) => p.name)].sort());
	});

	it('projects grants, capabilities, custom + default limits, START_LIMIT, and used_by accurately', () => {
		const contractor = byName('contractor');
		expect(contractor.has_custom_limits).toBe(true);
		expect(contractor.grants).toEqual([
			{
				model: 'tickets',
				queries: [
					{
						name: 'default',
						scoped: true,
						scopes: { tickets: { status: { eq: 'open' } } },
						history: true
					}
				],
				create: { restricted_fields: true, conditional: false, verdict: true },
				update: {
					restricted_fields: true,
					conditional: true,
					verdict: false,
					moves: { status: ['open->closed'] }
				},
				delete: { conditional: true, verdict: false },
				erase: false
			}
		]);
		expect(contractor.capabilities).toEqual({
			apps: ['ops'],
			automations: ['dispatch_job'],
			syncs: ['tickets.csv'],
			tools: ['run_js'],
			personal_connections: ['personal_email']
		});
		// Declared act + upload override defaults; remaining member defaults + convert + platform start limit appear.
		expect(contractor.limits).toEqual([
			{ key: 'act', rate: '100/min', per: 'actor', source: 'workspace' },
			{ key: 'upload', rate: '20/min', per: 'actor', source: 'workspace' },
			{ key: 'read', rate: '3000/min', per: 'actor', source: 'default' },
			{ key: 'convert', rate: '30/min', per: 'actor', source: 'default' },
			{ key: 'agent', rate: '100/h', per: 'actor', source: 'default' },
			START_RATE_LIMIT
		]);
		// Only workspace-level MCP servers (`owner === null`, `integration === 'mcp'`) appear in used_by.
		expect(contractor.used_by).toEqual({
			teams: [{ id: 't-field', name: 'Field Crew' }],
			envoys: [],
			automations: ['dispatch_job'],
			public_apps: [],
			public_kiosks: [],
			member_kiosks: [],
			mcp_servers: [{ id: 'mcp-shared', name: 'Linear MCP' }],
			signup: false
		});
	});

	it('expands update.moves = "all" across declared state fields and marks signup usage', () => {
		const basic = byName('member_basic');
		expect(basic.has_custom_limits).toBe(false);
		expect(basic.used_by.signup).toBe(true);
		expect(basic.grants[0]?.update?.moves).toEqual({
			status: 'all',
			priority: 'all'
		});
		expect(basic.grants[0]?.erase).toBe(true);
		// No capabilities.automations -> no START_RATE_LIMIT.
		expect(basic.limits).toEqual(
			MEMBER_RATE_DEFAULTS.map((rule) => ({ ...rule, source: 'default' }))
		);
	});

	it('uses VISITOR_DEFAULTS for public apps and public kiosks, and MEMBER_DEFAULTS for member kiosks', () => {
		const portal = byName('portal_visitor');
		expect(portal.used_by.public_apps).toEqual(['portal']);
		expect(portal.limits).toEqual([
			{ key: 'read', rate: '300/min', per: 'ip', source: 'workspace' },
			{ key: 'act', rate: '120/h', per: 'ip', source: 'default' },
			{ key: 'register', rate: '20/h', per: 'ip', source: 'default' },
			{ key: 'upload', rate: '20/h', per: 'ip', source: 'default' }
		]);

		const publicKiosk = byName('public_kiosk_pol');
		expect(publicKiosk.used_by.public_kiosks).toEqual(['lobby_kiosk']);
		expect(publicKiosk.limits).toEqual(
			VISITOR_RATE_DEFAULTS.map((rule) => ({ ...rule, source: 'default' }))
		);

		const memberKiosk = byName('member_kiosk_pol');
		expect(memberKiosk.used_by.member_kiosks).toEqual(['floor_kiosk']);
		expect(memberKiosk.limits).toEqual(
			MEMBER_RATE_DEFAULTS.map((rule) => ({ ...rule, source: 'default' }))
		);
	});

	it('labels envoy-only agent and envoys.* subject limits as per envoy, with no synthetic envoys.receive default', () => {
		const wa = byName('whatsapp_desk');
		expect(wa.used_by.envoys).toEqual([{ id: 'e-wa', name: 'WhatsApp Desk' }]);
		expect(wa.limits).toContainEqual({
			key: 'envoys.receive',
			rate: '10/min',
			per: 'sender',
			source: 'workspace'
		});
		expect(wa.limits).toContainEqual({
			key: 'envoys.receive',
			rate: '120/h',
			per: 'envoy',
			source: 'workspace'
		});
		expect(wa.limits).toContainEqual({
			key: 'agent',
			rate: '60/h',
			per: 'envoy',
			source: 'workspace'
		});

		const silent = byName('silent_envoy');
		expect(silent.has_custom_limits).toBe(false);
		expect(silent.limits.find((rule) => rule.key === 'envoys.receive')).toBeUndefined();
		expect(silent.limits).toContainEqual({
			key: 'agent',
			rate: '100/h',
			per: 'envoy',
			source: 'default'
		});

		// Policy shared by BOTH a team and an envoy keeps `agent` as `per: 'actor'`, while `envoys.*` subject stays `per: 'envoy'`.
		const shared = byName('shared_ops');
		expect(shared.limits).toContainEqual({
			key: 'envoys.receive',
			rate: '50/h',
			per: 'envoy',
			source: 'workspace'
		});
		expect(shared.limits).toContainEqual({
			key: 'agent',
			rate: '200/h',
			per: 'actor',
			source: 'workspace'
		});
	});

	it('exports fixed platform security walls including session.ip', () => {
		expect(PLATFORM_SECURITY_LIMITS).toContainEqual({
			key: 'session.ip',
			rate: '60/h',
			per: 'ip',
			source: 'platform'
		});
	});
});
