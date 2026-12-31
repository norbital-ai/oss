// The shell routes' answers decode with real Schemas (boot, settings, studio): every key the host's types carry
// survives the decode (an excess key refuses), and a malformed answer is the shell's protocol failure.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { SettingsAnswer, ShellBootAnswer } from '../src/shell/api-types.ts';
import { shell_api } from '../src/shell/runtime.ts';
import type { ShellBoot } from '../src/shell/nav.ts';
import type { Settings } from '../src/shell/settings/data.ts';
import { StudioFile, StudioView } from '@norbital-ai/host-api';

const strict = <A>(schema: Schema.Decoder<A>, value: A) =>
	expect(Schema.decodeUnknownSync(schema)(value, { onExcessProperty: 'error' })).toEqual(value);

const boot = {
	workspace: {
		name: 'Acme',
		locale: 'en',
		tz: 'UTC',
		logo: '/logo.svg',
		environment: 'local',
		handle: 'acme',
		apex: 'https://example.test',
		live: 'https://acme.example.test',
		organization: true
	},
	client: 'c1',
	studio_bundle: '/__studio/main.js',
	host_surfaces: [
		{
			key: 'improvements',
			label: 'Improvements',
			icon: 'concept:agents',
			segment: 'improvements',
			badge: 2
		}
	],
	personal_connections: ['personal_email'],
	browser_sign_ins: '/__colony/browser',
	notifications: {
		channels: [
			{
				channel: 'email',
				kind: 'email',
				on: true,
				address: 'a@acme.co',
				linkable: false,
				offered: true
			}
		]
	},
	actor: {
		kind: 'member',
		id: 'u1',
		email: 'a@example.test',
		phone: null,
		external: false,
		teams: ['ops'],
		team_path: ['ops'],
		admin: true,
		party: { model: 'customer', id: 'c1' }
	},
	policies: [],
	name: 'Ann',
	admin: true,
	preview: { team: 'ops', name: 'Operations', by: 'u2' },
	notice: { text: 'Trial ends', tone: 'warning', link: { href: '/billing', action: 'Upgrade' } },
	nav: [
		{
			kind: 'group',
			name: 'g',
			title: 'G',
			description: 'Group',
			icon: 'folder',
			href: '/g',
			children: [
				{
					kind: 'app',
					name: 'crm',
					title: 'CRM',
					description: 'Customers',
					icon: 'users',
					banner: '/banner.svg',
					href: '/app/crm',
					pages: [
						{ name: 'home', title: 'Home', icon: 'home', section: 'Main', portal: true, href: '/' }
					]
				}
			]
		}
	],
	surfaces: { inbox: true, runs: true, settings: true, agent: true, studio: true },
	kiosks: [{ name: 'desk', title: 'Desk', icon: 'tablet', href: '/kiosk/desk' }],
	startable: [{ name: 'sync', description: 'Sync now' }],
	envoys: { helper: 'Helper' },
	search: [
		{
			kind: 'automation',
			name: 'sync',
			description: 'Sync data',
			href: '/command-center/automations?automation=sync'
		}
	],
	push: 'vapid',
	visitor: { app: 'shop', site_key: 'site' },
	catalog: {
		customer: {
			label: ['name'],
			record_label:
				"[record.name != null ? string(record.name) : ''].filter(part, part != '').join(' · ')",
			search: ['name'],
			semantic: true,
			indexes: { near: { input: { q: { kind: 'text' } }, description: 'Near' } },
			fields: { name: { kind: 'text', default: 'Ann' }, holder: { kind: 'text' } },
			relations: {
				holder: {
					targets: ['sys_user'],
					optional: true,
					label: 'Holder',
					inverse: 'customers',
					where: { active: true }
				}
			},
			layers: ['holder'],
			many: ['orders'],
			children: { orders: { model: 'order', parent: 'customer', owned: true } },
			query: 'brief',
			create: {
				columns: ['name'],
				filled: ['holder'],
				proposal_only: true,
				with: {
					orders: {
						model: 'order',
						parent: 'customer',
						owned: true,
						create: { columns: ['total'], filled: [], proposal_only: true },
						update: { columns: ['total'] },
						delete: true,
						link: true,
						unlink: true
					}
				}
			},
			update: { columns: ['name'], with: {} },
			readonly_fields: { name: 'sync_owned' },
			locks: [{ where: { status: { eq: 'closed' } } }],
			description: 'Customers',
			delete: true,
			syncs: {
				file: {
					kind: 'file',
					parser: ['csv', { type: 'text/x', extensions: ['x'] }],
					import: true
				},
				remote: { kind: 'remote', with: 'crm' }
			}
		}
	},
	read_catalog: {
		models: { customer: { fields: { name: { kind: 'text' } }, always: [], heavy: [] } },
		queries: { customer: { brief: { customer: { model: 'customer', fields: 'all' } } } }
	},
	automations: { sync: { input: { since: { kind: 'date' } }, description: 'Sync' } },
	operation_outputs: { automations: { sync: { mode: 'job', output: { kind: 'void' } } } },
	ai_unconfigured: true,
	contract: 'abc'
} satisfies Required<ShellBoot>;

const settings = {
	members: [
		{
			id: 'u1',
			revision: 1,
			email: 'a@example.test',
			phone: null,
			telegram: null,
			slack: null,
			discord: null,
			name: 'Ann',
			kind: 'staff',
			active: true,
			admin: true,
			team: null,
			last_seen: null
		}
	],
	teams: [{ id: 'ops', name: 'Ops', parent: null, policies: [] }],
	invitations: [
		{
			id: 'i1',
			email: 'b@example.test',
			phone: null,
			team: null,
			external: false,
			status: 'open',
			expires_at: '2026-01-01T00:00:00Z'
		}
	],
	keys: [
		{
			id: 'k1',
			name: 'CI',
			prefix: 'nb_',
			team: null,
			created_by: 'u1',
			created_at: '2026-01-01',
			revoked_at: null,
			last_used_at: null
		}
	],
	policies: ['admin'],
	secrets: [{ name: 'TOKEN', label: 'Token', set: null }],
	envoys: [
		{
			id: 'e1',
			name: 'Helper',
			audience: 'public',
			task: '',
			policies: [],
			group_messages: 'mention_or_reply',
			delegation: 'enabled',
			triage: false,
			dm: 'envoy',
			active: true
		}
	],
	envoy_channels: [],
	instances: [
		{
			id: 'n1',
			name: 'Mail',
			integration: 'mail',
			owner: null,
			listen: null,
			classifier: null,
			active: true,
			state: 'connected',
			status: { state: 'connected' },
			configuration: { from: 'a@example.test' },
			revision: 1,
			delivery: {
				sent: 1,
				pending: 0,
				retrying: 0,
				failed: 0,
				skipped: 0,
				nextRetry: null,
				lastError: null
			}
		}
	],
	integrations: [
		{
			name: 'mail',
			driver: 'email',
			description: 'Mail',
			declared: true,
			conversation: true,
			personal: false,
			sends: true,
			syncs: false,
			configuration: { from: { kind: 'text', format: 'email' } }
		}
	],
	signup: { via: ['email'], open: true },
	retention: { notifications_days: 30, runs_days: 90 },
	access: { invitation_days: 7, session_days: 7 },
	theme: null,
	policy_catalogue: [],
	has_system1: false
} satisfies Settings;

const line = { at: '2026-01-01T00:00:00Z', level: 'warn', message: 'slow' } as const;
const diagnostic = {
	code: 'model/x',
	path: 'src/a.ts',
	line: 3,
	message: 'Bad',
	help: 'Fix it',
	severity: 'warn'
} as const;
const build = {
	commit: 'c1',
	at: '2026-01-01',
	status: 'built',
	message: 'ok',
	deployed: true,
	live: true,
	lines: 3,
	diagnostics: 1
} as const;
const preview = {
	status: 'shelved',
	commit: 'c1',
	artifact: 'a1',
	stale: false,
	destructive: ['drop x'],
	impact: { duration_ms: 5, steps: [{ id: 's', hazard: 'drop', rows: 1, summary: 'Drops x' }] }
} as const;
const entries = [{ name: 'crm', path: 'src/app/crm/+app.ts', href: '/app/crm' }];
const studio = {
	working: 'draft',
	tree: 'tree',
	commit: 'c1',
	message: 'Edit',
	zone: 'UTC',
	files: { 'src/a.ts': { bytes: 10 } },
	changes: [{ path: 'src/a.ts', change: 'modified', text: 'b', baseline: 'a' }],
	log: [line],
	preview: 'https://preview.example.test',
	releases: [
		{
			commit: 'c0',
			at: '2026-01-01',
			message: 'First',
			current: true,
			origin: { kind: 'rollback', commit: 'c-1' },
			restore: { state: 'discards', at: 'cp1', since: '2026-01-02' }
		}
	],
	environments: [{ name: 'live', release: 'r1', url: null }],
	change: 'ch1',
	branch: 'change/ch1',
	preview_of: preview,
	preview_control: { holder: 'norbius', conversation: 'conv', at: '2026-01-01' },
	base: 'c0',
	behind: 1,
	conflicts: [{ path: 'src/b.ts', kind: 'content' }],
	change_sets: [
		{
			id: 'ch1',
			title: 'Edit',
			state: 'open',
			opened_by: 'u1',
			contributors: ['u1'],
			branch: 'change/ch1',
			base: 'c0',
			head: 'c1',
			commits: [],
			history: [{ commit: 'c1', message: 'Add it' }],
			behind: 0,
			preview,
			merge: {
				state: 'failed',
				at: '2026-01-01',
				head: 'c1',
				error: 'conflict'
			},
			log: [line],
			created_at: '2026-01-01',
			updated_at: '2026-01-01',
			diagnostics: [diagnostic]
		}
	],
	diagnostics: [diagnostic],
	builds: [build],
	approvals: [
		{
			id: 'ap1',
			op: { op: 'change.merge', id: 'ch1', accept: ['drop x'], at: '2026-01-02' },
			requestor: 'u1',
			conversation: 'conv',
			at: '2026-01-01',
			head: 'c1',
			destructive: ['drop x']
		}
	],
	manifest: {
		status: 'ready',
		sections: {
			models: [],
			apps: entries,
			kiosks: [],
			policies: [],
			automations: [],
			secrets: []
		}
	}
} satisfies StudioView;
const files = [
	{ text: 'x', truncated: { limit: 1, bytes: 2 } },
	{ binary: true, bytes: 4 }
] satisfies StudioFile[];

describe('shell answers', () => {
	it('decode every key their types carry', () => {
		strict(ShellBootAnswer, boot);
		strict(SettingsAnswer, settings);
		strict(StudioView, studio);
		for (const file of files) strict(StudioFile, file);
	});
	it.effect('refuse a malformed answer as a protocol failure', () =>
		Effect.gen(function* () {
			const answering = (value: unknown) =>
				shell_api(async () => Response.json({ value }), { base: 'http://localhost' });
			const protocol = { status: 200, code: 'protocol' };
			expect(yield* Effect.flip(answering({ ...boot, nav: {} }).boot())).toMatchObject(protocol);
			expect(yield* Effect.flip(answering({ contract: 'x' }).boot())).toMatchObject(protocol);
			for (const field of ['envoys', 'startable', 'search', 'contract'])
				expect(yield* Effect.flip(answering({ ...boot, [field]: undefined }).boot())).toMatchObject(
					protocol
				);
			expect(
				yield* Effect.flip(answering({ ...settings, members: null }).settings())
			).toMatchObject(protocol);
			expect(yield* Effect.flip(answering({ ...studio, files: [] }).studio())).toMatchObject(
				protocol
			);
		})
	);
});
