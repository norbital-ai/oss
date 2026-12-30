// Real Chromium UI acceptance matrix across 1280x800 and 390x844, light and dark themes,
// and English and Chinese locales for RFCs 0004, 0005, and 0006 surfaces.
import { addIcon, getIcon } from '@iconify/svelte/dist/functions';
import { expect, it } from '@effect/vitest';
import { Effect, Exit, Layer, ManagedRuntime, Scope, Stream } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import type { UiContext } from '@norbital-ai/ui';
import type { LogViewerEntry } from '@norbital-ai/ui/logs';
import { mount, tick, unmount } from 'svelte';
import { page } from 'vitest/browser';
import Configuration from './support/system-configuration.svelte';
import LogViewerFixture from './support/log-viewer-fixture.svelte';
import RunsFixture from './support/runs-fixture.svelte';
import SignIn from '../src/shell/auth/SignIn.svelte';
import PersonalSettings from '../src/shell/settings/PersonalSettings.svelte';
import { driverIcon } from '../src/shell/integration/setup.ts';
import { framework_text, load_framework_zh } from '../src/shell/i18n.ts';
import { shell_api, shell_fuselage } from '../src/shell/runtime.ts';
import { view_client } from '../src/page/view-client.ts';
import type { Settings } from '../src/shell/settings/data.ts';
import { required } from './support/required.ts';
import './support/shell.css';

addIcon(driverIcon('whatsapp'), required(getIcon('lucide:message-square')));

const nativeApi = shell_api(async () => Response.json({ value: [] }));

const matrixSettings: Settings = {
	members: [],
	teams: [{ id: 'ops', name: 'Operations', parent: null, policies: ['operator'] }],
	invitations: [],
	keys: [],
	policies: ['operator'],
	envoys: [],
	envoy_channels: [],
	instances: [
		{
			id: 'wa-unpaired',
			name: 'Unpaired WhatsApp',
			integration: 'whatsapp',
			owner: null,
			listen: null,
			classifier: null,
			active: true,
			state: 'unpaired',
			status: { state: 'unpaired' },
			configuration: {},
			revision: 1,
			delivery: {
				sent: 0,
				pending: 0,
				retrying: 0,
				failed: 0,
				skipped: 0,
				nextRetry: null,
				lastError: null
			}
		}
	],
	secrets: [],
	integrations: [
		{
			name: 'whatsapp',
			driver: 'whatsapp',
			description: 'WhatsApp channel',
			scope: 'workspace',
			custom: false,
			declared: true,
			conversation: true,
			personal: false,
			sends: true,
			syncs: false,
			configuration: {}
		}
	],
	signup: { open: true, via: ['email', 'phone'] },
	retention: { notifications_days: 30, runs_days: 90 },
	access: { invitation_days: 7, session_days: 7 },
	theme: null,
	policy_catalogue: [
		{
			audience: 'member',
			extends: [],
			name: 'operator',
			description: 'Operations policy',
			used_by: {
				teams: [{ id: 'ops', name: 'Operations' }],
				envoys: [],
				automations: ['daily_sync'],
				public_apps: [],
				public_kiosks: [],
				member_kiosks: [],
				mcp_servers: [],
				signup: false
			},
			grants: [],
			capabilities: {
				apps: ['operations'],
				automations: ['daily_sync'],
				syncs: [],
				tools: [],
				personal_connections: []
			},
			limits: [{ key: 'act', rate: '100/min', per: 'actor', source: 'workspace' }],
			has_custom_limits: true
		}
	],
	has_system1: true
};

const makeApi = () => ({
	...nativeApi,
	settings: () => Effect.succeed(matrixSettings),
	retention_preview: () =>
		Effect.succeed({
			last_pass_day: '2026-12-27',
			runs: {
				total_finished: 42,
				older_than: { '30': 20, '90': 5, '180': 0, '365': 0 },
				outbox_older_than: { '30': 4, '90': 1, '180': 0, '365': 0 },
				channel_notices_older_than: { '30': 2, '90': 0, '180': 0, '365': 0 }
			},
			notifications: {
				total_read: 60,
				total_unread: 3,
				older_than: { '7': 40, '30': 15, '90': 2, '180': 0 }
			}
		}),
	alerts: () =>
		Effect.succeed({
			settings: { automation_failed: true, integration_failed: true, ai_spend_threshold_pct: 80 },
			ai_monthly_cap: 100,
			ai_monthly_spent: 25
		}),
	agent: {
		...nativeApi.agent,
		models: () =>
			Effect.succeed({
				models: [],
				default: 'default',
				mcp: [],
				admin: {
					catalog: [],
					deciders: { models: [{ id: 'fast', label: 'Fast', in: 0.1, out: 0.2 }], default: 'fast' },
					settings: {
						monthly: 100,
						member: null,
						translation: 10,
						policies: {},
						models: [],
						system1: 'fast',
						system2: null,
						system: { automations: true, monthly: 10, task: 1 },
						triage: true,
						personal_mcp: true
					},
					spent: 25,
					translation_spent: 1,
					policies: ['operator']
				}
			})
	},
	skills: () =>
		Effect.succeed({
			system: [
				{
					name: 'authoring',
					description: 'Built-in workspace authoring skill',
					body: '# Authoring\nBuilt-in guide.',
					files: ['SKILL.md']
				}
			],
			external: [
				{
					name: 'stripe-ops',
					description: 'External Stripe guide',
					origin: {
						kind: 'git' as const,
						url: 'https://github.com/example/stripe-ops',
						ref: 'main',
						sha: 'abcdef1234567890'
					},
					active: true,
					installed_at: '2026-12-01T00:00:00.000Z',
					files: [{ path: 'SKILL.md', size: 120 }]
				}
			],
			custom: [
				{
					name: 'internal-sop',
					description: 'Team SOP',
					active: true,
					body: '# SOP',
					files: ['SKILL.md']
				}
			]
		}),
	queue_automations: () =>
		Effect.succeed({
			disabled_count: 1,
			automations: [
				{
					name: 'daily_sync',
					description: 'Daily sync',
					policies: ['operator'],
					triggers: [{ kind: 'cron' as const, cron: '0 6 * * *', zone: 'UTC' }],
					enabled: false,
					can_toggle: true,
					waiting_count: 0,
					running_count: 0,
					can_run: true,
					needs_input: false,
					last_run: null
				}
			]
		}),
	runs: () => Effect.succeed({ rows: [], next: null }),
	conversations: () => Effect.succeed({ rows: [], next: null }),
	integration_offers: () => Effect.succeed([]),
	integration: (id: string) => ({ ...nativeApi.integration(id), watch: () => Stream.never }),
	methods: () => Effect.succeed({ email: true, phone: true, signup: [] })
});

const makeFuselage = async (
	runtime: ManagedRuntime.ManagedRuntime<never, never>,
	scope: Scope.Closeable,
	locale: string
) =>
	runtime.runPromise(
		shell_fuselage(
			{
				workspace: {
					name: 'Acme',
					handle: 'acme',
					locale,
					tz: 'Asia/Singapore',
					languages: ['en', 'zh'],
					organization: true,
					organization_rename_url: 'https://colony.example/__colony/workspace-rename'
				},
				actor: null,
				policies: [],
				name: null,
				admin: true,
				preview: null,
				nav: [],
				kiosks: [],
				startable: [],
				envoys: {},
				search: [],
				contract: 'fixture',
				push: null,
				visitor: null,
				automations: {},
				read_catalog: { models: {}, queries: {} },
				operation_outputs: { automations: {} },
				surfaces: { inbox: true, runs: true, settings: true, agent: true, studio: true },
				catalog: {}
			},
			{
				fetch: async () => Response.json({ answers: [] }),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);

const sampleLogs: readonly LogViewerEntry[] = [
	{
		id: 'log-1',
		at: '2026-12-28T06:00:00.120Z',
		level: 'info',
		source: 'worker',
		event: 'run.started',
		message: 'Started daily_sync batch=42',
		meta: [
			{
				key: 'run',
				label: 'Run',
				value: 'run_01',
				mono: true,
				pivot: { field: 'run', value: 'run_01' }
			}
		],
		payload: { batch: 42, ok: true }
	},
	{
		id: 'log-2',
		at: '2026-12-28T06:01:05.000Z',
		level: 'warn',
		source: 'crm',
		event: 'sync.retry',
		message: 'Rate limited 429, retrying in 5s'
	},
	{
		id: 'log-3',
		at: '2026-12-28T06:02:10.500Z',
		level: 'error',
		source: 'crm',
		event: 'sync.failed',
		message: 'Upstream returned 500 Internal Server Error'
	}
];

it('renders RFC 0004/0005/0006 surfaces cleanly across 1280x800 and 390x844, light and dark, English and Chinese, with zero overflow and console errors', async () => {
	await load_framework_zh();
	const previous = { width: window.innerWidth, height: window.innerHeight };
	const errors: string[] = [];
	const onError = (event: ErrorEvent) => errors.push(event.message);
	const origConsoleError = console.error;
	console.error = (...args: unknown[]) => {
		errors.push(args.map(String).join(' '));
		origConsoleError(...args);
	};
	window.addEventListener('error', onError);

	const cells = [
		{ width: 1280, height: 800, dark: false, locale: 'en' as const },
		{ width: 1280, height: 800, dark: true, locale: 'zh' as const },
		{ width: 390, height: 844, dark: false, locale: 'zh' as const },
		{ width: 390, height: 844, dark: true, locale: 'en' as const }
	];

	try {
		for (const cell of cells) {
			await page.viewport(cell.width, cell.height);
			document.documentElement.classList.toggle('dark', cell.dark);
			const copy = framework_text(cell.locale);
			const t = (key: string) => copy[key] ?? key;
			const runtime = ManagedRuntime.make(Layer.empty);
			const dispose = mount_edge(runtime);
			const scope = Effect.runSync(Scope.make());
			const fuselage = await makeFuselage(runtime, scope, cell.locale);
			const api = makeApi();
			const target = document.createElement('div');
			target.style.width = '100%';
			target.style.height = `${cell.height}px`;
			document.body.replaceChildren(target);

			try {
				// 1. Settings surfaces: General, Retention, Access, Assistant, Policies, Envoys (healthy-channel gate), 3-tier Skills
				const routes = [
					{ kind: 'organization' as const, sub: { kind: 'general' as const } },
					{ kind: 'organization' as const, sub: { kind: 'retention' as const } },
					{ kind: 'organization' as const, sub: { kind: 'access' as const } },
					{ kind: 'organization' as const, sub: { kind: 'assistant' as const } },
					{ kind: 'organization' as const, sub: { kind: 'policies' as const } },
					{ kind: 'connection' as const, sub: { kind: 'envoys' as const } },
					{ kind: 'connection' as const, sub: { kind: 'skills' as const, tier: 'system' as const } }
				];

				for (const r of routes) {
					const view = mount(Configuration, {
						target,
						props: {
							api,
							fuselage,
							t,
							route: r,
							workspace: {
								name: 'Acme',
								handle: 'acme',
								locale: cell.locale,
								tz: 'Asia/Singapore',
								languages: ['en', 'zh'],
								organization: true,
								skills: true,
								organization_rename_url: 'https://colony.example/__colony/workspace-rename'
							},
							manifest_workspace: {
								tz: 'Asia/Singapore',
								locale: cell.locale,
								currency: 'SGD',
								languages: ['en', 'zh'],
								signup: { via: ['email', 'phone'], policies: ['operator'], challenge: true }
							},
							has_foundry: true
						}
					});
					try {
						await tick();
						await expect.poll(() => target.textContent?.trim().length ?? 0).toBeGreaterThan(0);
						if (cell.locale === 'zh') {
							await expect.poll(() => target.textContent ?? '').toMatch(/[\u4e00-\u9fff]/);
						}
						// Envoys healthy-channel prerequisite blocks creation when only unpaired channels exist
						if (r.kind === 'connection' && r.sub.kind === 'envoys') {
							await expect
								.element(
									page.getByText(
										t(
											'Connect a workspace channel under Channels first, then create an envoy to answer on it.'
										)
									)
								)
								.toBeVisible();
						}
						// 3-tier Skills renders System, External, Custom tabs
						if (r.kind === 'connection' && r.sub.kind === 'skills') {
							await expect.element(page.getByRole('tab', { name: t('System') })).toBeVisible();
							await expect.element(page.getByRole('tab', { name: t('External') })).toBeVisible();
							await expect.element(page.getByRole('tab', { name: t('Custom') })).toBeVisible();
						}
						expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(cell.width + 1);
					} finally {
						await unmount(view);
					}
				}

				// 2. Queue Automations tab
				const viewClient = view_client(fuselage, { models: {}, queries: {} }, fuselage.catalog);
				const ctx: UiContext = {
					ui: {
						fuselage: viewClient,
						kinds: { catalog: fuselage.catalog, locale: cell.locale, zone: 'Asia/Singapore' }
					}
				};
				const runsView = mount(RunsFixture, {
					target,
					props: { ctx, api, fuselage, t, admin: true, tab: 'automations' }
				});
				try {
					await tick();
					await expect.poll(() => target.textContent?.trim().length ?? 0).toBeGreaterThan(0);
					if (cell.locale === 'zh') {
						await expect.poll(() => target.textContent ?? '').toMatch(/[\u4e00-\u9fff]/);
					}
					expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(cell.width + 1);
				} finally {
					await unmount(runsView);
				}

				// 3. Personal Settings (/personal/settings/preferences)
				const personalView = mount(PersonalSettings, {
					target,
					props: {
						api,
						sub: { kind: 'preferences' },
						on_navigate: () => {},
						locale: cell.locale,
						languages: ['en', 'zh'],
						on_locale: () => {},
						theme: cell.dark ? 'dark' : 'light',
						on_theme: () => {},
						chimes: true,
						sound_status: 'ready',
						on_chimes: () => {},
						on_test_sound: () => {},
						has_memory: true,
						t
					}
				});
				try {
					await tick();
					if (cell.locale === 'zh') expect(target.textContent).toMatch(/[\u4e00-\u9fff]/);
					expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(cell.width + 1);
				} finally {
					await unmount(personalView);
				}

				// 4. Compact <LogViewer>: desktop split inspector vs phone inline inspector
				const logView = mount(LogViewerFixture, {
					target,
					props: {
						locale: cell.locale,
						props: {
							ctx,
							rows: sampleLogs,
							live: true,
							on_live_change: () => {},
							on_refresh: () => {}
						}
					}
				});
				try {
					await tick();
					await expect.element(page.getByText('Started daily_sync batch=42')).toBeVisible();
					// Click first row to open inspector
					await page.getByText('Started daily_sync batch=42').click();
					await tick();
					const inspector = target.querySelector('[data-log-inspector]');
					expect(inspector).not.toBeNull();
					expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(cell.width + 1);
				} finally {
					await unmount(logView);
				}
			} finally {
				await runtime.runPromise(Scope.close(scope, Exit.void));
				await dispose();
				target.remove();
			}
		}

		// 5. SignIn phone icon avatar renders phone icon instead of '+' initials
		localStorage.setItem('fuselage.signin.recent', JSON.stringify(['+6591234567']));
		await page.viewport(390, 844);
		document.documentElement.classList.remove('dark');
		const runtime = ManagedRuntime.make(Layer.empty);
		const dispose = mount_edge(runtime);
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const phoneOnlyApi = {
			...makeApi(),
			methods: () => Effect.succeed({ email: false, phone: true, signup: [] })
		};
		const chooser = mount(SignIn, {
			target,
			props: {
				api: phoneOnlyApi,
				t: (x: string) => x,
				next: '/',
				workspace: 'Acme',
				handle: 'acme',
				booted: true
			}
		});
		try {
			await tick();
			await expect.element(page.getByText('+6591234567')).toBeVisible();
			// Avatar renders phone icon (SVG), never '+' initials text
			const accountBtn = page.getByRole('button', { name: /^\+6591234567/ }).element();
			expect(accountBtn.querySelector('svg')).not.toBeNull();
			expect(accountBtn.textContent?.trim()).toMatch(/^\+6591234567/);
		} finally {
			await unmount(chooser);
			await dispose();
			target.remove();
			localStorage.removeItem('fuselage.signin.recent');
		}

		expect(errors).toEqual([]);
	} finally {
		window.removeEventListener('error', onError);
		console.error = origConsoleError;
		document.documentElement.classList.remove('dark');
		await page.viewport(previous.width, previous.height);
	}
});
