import { addIcon, getIcon } from '@iconify/svelte/dist/functions';
import { driverIcon } from '../src/shell/integration/setup.ts';
import { required } from './support/required.ts';
import { expect, it } from '@effect/vitest';
import { Effect, Exit, Layer, ManagedRuntime, Schema, Scope, Stream } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { mount, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import Configuration from './support/system-configuration.svelte';
import RunsFixture from './support/runs-fixture.svelte';
import type { WorkspaceAlerts } from '../src/protocol/shell-schemas.ts';
import { WORKSPACE_SETTINGS_ID } from '../src/system/settings.ts';
import type { Settings } from '../src/shell/settings/data.ts';
import type { Json } from '../src/decl/values.ts';
import type { ReadCatalog } from '../src/protocol/read-answer.ts';
import type { ShellBoot } from '../src/shell/nav.ts';
import { shell_api, shell_fuselage } from '../src/shell/runtime.ts';
import { view_client } from '../src/page/view-client.ts';
import './support/shell.css';

addIcon(driverIcon('whatsapp'), required(getIcon('lucide:message-square')));

const baseSettings: Settings = {
	members: [],
	teams: [{ id: 'ops', name: 'Operations', parent: null, policies: ['operator'] }],
	invitations: [],
	keys: [],
	policies: ['operator', 'public_portal'],
	envoys: [
		{
			id: 'envoy-1',
			name: 'Front Desk',
			audience: 'private',
			task: 'Help members',
			policies: ['operator'],
			group_messages: 'mention_or_reply',
			delegation: 'disabled',
			triage: true,
			dm: 'union',
			active: true
		}
	],
	envoy_channels: [
		{
			id: 'ec-1',
			envoy: 'envoy-1',
			integration: 'wa-1',
			scope: null,
			group_messages: null,
			active: true,
			revision: 1
		}
	],
	instances: [
		{
			id: 'wa-1',
			name: 'Support WhatsApp',
			integration: 'whatsapp',
			owner: null,
			listen: null,
			classifier: { enabled: true, guidance: 'Orders only' },
			active: true,
			state: 'connected',
			status: { state: 'connected', account: '+6590001111' },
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
	signup: {
		open: true,
		via: ['email', 'phone']
	},
	retention: { notifications_days: 30, runs_days: 90 },
	access: { invitation_days: 7, session_days: 7 },
	theme: null,
	policy_catalogue: [
		{
			audience: 'member',
			extends: [],
			name: 'operator',
			description: 'Day-to-day operations',
			used_by: {
				teams: [{ id: 'ops', name: 'Operations' }],
				envoys: [{ id: 'envoy-1', name: 'Front Desk' }],
				automations: ['daily_sync'],
				public_apps: [],
				public_kiosks: [],
				member_kiosks: [],
				mcp_servers: [],
				signup: false
			},
			grants: [
				{
					model: 'orders',
					queries: [{ name: 'default', scoped: true, scopes: {}, history: true }],
					create: { restricted_fields: false, conditional: false, verdict: false },
					update: {
						restricted_fields: true,
						conditional: true,
						verdict: true,
						moves: { status: ['confirmed', 'shipped'] }
					},
					delete: null,
					erase: false
				}
			],
			capabilities: {
				apps: ['operations'],
				automations: ['daily_sync'],
				syncs: [],
				tools: [],
				personal_connections: ['personal_email']
			},
			limits: [
				{ key: 'act', rate: '100/min', per: 'actor', source: 'workspace' },
				{ key: 'read', rate: '3000/min', per: 'actor', source: 'default' },
				{ key: 'agent', rate: '250/h', per: 'envoy', source: 'workspace' }
			],
			has_custom_limits: true
		},
		{
			audience: 'member',
			extends: [],
			name: 'public_portal',
			description: 'Public booking portal',
			used_by: {
				teams: [],
				envoys: [],
				automations: [],
				public_apps: ['booking'],
				public_kiosks: [],
				member_kiosks: [],
				mcp_servers: [],
				signup: true
			},
			grants: [],
			capabilities: {
				apps: [],
				automations: [],
				syncs: [],
				tools: [],
				personal_connections: []
			},
			limits: [
				{ key: 'act', rate: '120/h', per: 'ip', source: 'default' },
				{ key: 'read', rate: '600/min', per: 'ip', source: 'default' }
			],
			has_custom_limits: false
		}
	],
	has_system1: true
};

const nativeApi = shell_api(async () => Response.json({ value: [] }));

const makeFuselage = async (
	runtime: ManagedRuntime.ManagedRuntime<never, never>,
	scope: Scope.Closeable,
	opts?: {
		readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
		readonly catalog?: ShellBoot['catalog'];
		readonly read_catalog?: ReadCatalog;
	}
) =>
	runtime.runPromise(
		shell_fuselage(
			{
				workspace: {
					name: 'Acme',
					handle: 'acme',
					locale: 'en',
					tz: 'UTC',
					languages: ['en', 'zh']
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
				read_catalog: opts?.read_catalog ?? { models: {}, queries: {} },
				operation_outputs: { automations: {} },
				surfaces: { inbox: false, runs: true, settings: true, agent: true, studio: true },
				catalog: opts?.catalog ?? {}
			},
			{
				fetch:
					opts?.fetch ??
					(async () =>
						Response.json({
							answers: [
								{
									sys_workspace: {
										rows: [{ id: 'ws', revision: 1, name: 'Acme' }],
										next: null,
										total: 1
									}
								}
							]
						})),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);

it('General: unified name + logo save updates reactively without reload, renders source-fixed metadata, and gates workspace address rename', async () => {
	Object.defineProperty(window, 'fuselage_live_mode', { value: 'snapshot', configurable: true });
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const acts: Json[] = [];
	const logos: (string | null)[] = [];
	const logoCallbacks: (string | null)[] = [];
	const checks: string[] = [];
	const renames: string[] = [];

	const read_catalog: ReadCatalog = {
		models: {
			sys_integration: {
				fields: { id: { kind: 'text' }, revision: { kind: 'int' } },
				always: [],
				heavy: []
			},
			sys_workspace: {
				fields: {
					id: { kind: 'text' },
					revision: { kind: 'int' },
					name: { kind: 'text', optional: true }
				},
				always: [],
				heavy: []
			}
		},
		queries: {
			sys_integration: {
				default: { sys_integration: { model: 'sys_integration', fields: 'all' } }
			},
			sys_workspace: {
				default: { sys_workspace: { model: 'sys_workspace', fields: 'all' } }
			}
		}
	};
	const fuselage = await makeFuselage(runtime, scope, {
		read_catalog,
		catalog: {
			sys_workspace: {
				record_label: 'record.name',
				label: ['name'],
				fields: {
					id: { kind: 'text' },
					revision: { kind: 'int' },
					name: { kind: 'text', optional: true }
				},
				update: { columns: ['name'] }
			}
		},
		fetch: async (input, init) => {
			const req = new Request(input, init);
			const text = await req.text();
			if (new URL(req.url).pathname.endsWith('/act')) {
				acts.push(
					Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ acts: Schema.Json })))(
						text
					).acts
				);
				return Response.json({
					outcome: {
						kind: 'committed',
						output: { 'sys_workspace.update': null },
						records: []
					},
					v: 0
				});
			}
			const parsed = Schema.decodeUnknownSync(
				Schema.fromJsonString(Schema.Struct({ reads: Schema.Array(Schema.Json) }))
			)(text);
			return Response.json({
				answers: parsed.reads.map((read) =>
					JSON.stringify(read).includes('sys_integration')
						? { sys_integration: { rows: [], next: null, total: 0 } }
						: {
								sys_workspace: {
									rows: [{ id: WORKSPACE_SETTINGS_ID, revision: 2, name: 'Acme' }],
									next: null,
									total: 1
								}
							}
				)
			});
		}
	});
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(baseSettings),
		organization: (logo: string | null) =>
			Effect.sync(() => {
				logos.push(logo);
				return { logo };
			}),
		rename_workspace_check: (_url: string, handle: string) =>
			Effect.sync(() => {
				checks.push(handle);
				return {
					available: true as const,
					current: 'acme',
					handle,
					url: `https://${handle}.norbital.ai`
				};
			}),
		rename_workspace: (_url: string, handle: string) =>
			Effect.sync(() => {
				renames.push(handle);
				// return a hash-only redirect so Vitest browser doesn't leave the test page
				return { handle, url: `https://${handle}.norbital.ai`, redirect: `#renamed-${handle}` };
			})
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			read_catalog,
			t: (x: string) => x,
			route: { kind: 'organization', sub: { kind: 'general' } },
			workspace: {
				name: 'Acme',
				handle: 'acme',
				locale: 'en',
				tz: 'Asia/Singapore',
				languages: ['en', 'zh'],
				organization: true,
				logo: 'data:image/png;base64,iVBORw0KGgo=',
				organization_rename_url: 'https://colony.example/__colony/rename'
			},
			manifest_workspace: {
				tz: 'Asia/Singapore',
				locale: 'en',
				currency: 'SGD',
				languages: ['en', 'zh']
			},
			on_logo_change: (logo: string | null) => logoCallbacks.push(logo)
		}
	});
	const beforeHash = location.hash;
	try {
		// Source-fixed metadata card
		await expect.element(page.getByText('Fixed in workspace source')).toBeVisible();
		await expect.element(page.getByText('Asia/Singapore')).toBeVisible();
		await expect.element(page.getByText('SGD')).toBeVisible();

		// Unified name + logo removal saves in one click and updates reactive callback
		const nameInput = page.getByLabelText('Display name');
		await expect.element(nameInput).toHaveValue('Acme');
		await nameInput.fill('Acme Corp');
		await page.getByRole('button', { name: 'Remove logo' }).click();
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect
			.poll(() => acts)
			.toEqual([
				{
					'sys_workspace.update': [
						{ target: { id: WORKSPACE_SETTINGS_ID, revision: 2 }, set: { name: 'Acme Corp' } }
					]
				}
			]);
		await expect.poll(() => logos).toEqual([null]);
		await expect.poll(() => logoCallbacks).toEqual([null]);

		// Guarded Change workspace address dialog
		await page.getByRole('button', { name: 'Change workspace address…' }).click();
		await expect
			.element(page.getByRole('heading', { name: 'Change workspace address' }))
			.toBeVisible();
		const handleInput = page.getByLabelText(/^New workspace handle/);
		await handleInput.fill('acme-ops');
		await expect.poll(() => checks).toContain('acme-ops');
		await expect.element(page.getByText('Available: https://acme-ops.norbital.ai')).toBeVisible();
		// Confirm button disabled until typed handle matches
		const confirmBtn = page.getByRole('button', { name: 'Change address', exact: true });
		await expect.element(confirmBtn).toBeDisabled();
		await page.getByLabelText(/^Type acme-ops to confirm/).fill('acme-ops');
		await expect.element(confirmBtn).toBeEnabled();
		await confirmBtn.click();
		await expect.poll(() => renames).toEqual(['acme-ops']);
		await expect.poll(() => location.hash).toBe('#renamed-acme-ops');
	} finally {
		Reflect.deleteProperty(window, 'fuselage_live_mode');
		history.replaceState(null, '', `${location.pathname}${location.search}${beforeHash}`);
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('Policies Inspector: filters, collapsible baseline strip, detail sheet with Foundry link, and clickable policy chips across Teams/Access', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await makeFuselage(runtime, scope);
	const navs: string[] = [];
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(baseSettings)
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			t: (x: string) => x,
			route: { kind: 'organization', sub: { kind: 'policies' } },
			has_foundry: true,
			on_navigate: (href: string) => navs.push(href),
			workspace: { name: 'Acme', locale: 'en', tz: 'UTC' }
		}
	});
	await page.viewport(1200, 900);
	try {
		await expect.element(page.getByText('operator', { exact: true }).first()).toBeVisible();
		await expect.element(page.getByText('public_portal', { exact: true }).first()).toBeVisible();

		// Filter to Public hides operator
		await page.getByRole('button', { name: /Public/ }).click();
		await expect.element(page.getByText('public_portal', { exact: true }).first()).toBeVisible();
		await expect.element(page.getByText('Day-to-day operations')).not.toBeInTheDocument();

		// Filter to Custom limits shows operator
		await page.getByRole('button', { name: /Custom limits/ }).click();
		await expect.element(page.getByText('Day-to-day operations')).toBeVisible();

		// Open detail sheet for operator
		await page.getByText('operator', { exact: true }).first().click();
		await expect.element(page.getByRole('button', { name: /Open in Foundry/ })).toBeVisible();
		await expect.element(page.getByText(/strictest matching rate applies/)).toBeVisible();
		await expect.element(page.getByText('per envoy')).toBeVisible();
		await expect.element(page.getByText('orders', { exact: true })).toBeVisible();
		expect(navs).toContain('/workspace/organization/policies/operator');

		// Switch to Access tab and click policy chip -> navigates to Policy Inspector
		await page.getByRole('button', { name: 'Close' }).first().click();
		await page.getByRole('tab', { name: 'Access' }).click();
		await page.getByRole('button', { name: 'public_portal' }).click();
		await expect.poll(() => navs).toContain('/workspace/organization/policies/public_portal');
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('Retention: lazy preview fetches once, preset switching is instant, and shortening prompts confirmation with counts', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await makeFuselage(runtime, scope);
	let previewCalls = 0;
	const writes: { name: string; input: Readonly<Record<string, Json>> }[] = [];
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(baseSettings),
		retention_preview: () =>
			Effect.sync(() => {
				previewCalls++;
				return {
					last_pass_day: '2026-04-01',
					runs: {
						total_finished: 40,
						older_than: { '30': 25, '90': 10, '180': 2, '365': 0 },
						outbox_older_than: { '30': 8, '90': 1, '180': 0, '365': 0 },
						channel_notices_older_than: { '30': 3, '90': 0, '180': 0, '365': 0 }
					},
					notifications: {
						total_read: 50,
						total_unread: 4,
						older_than: { '7': 40, '30': 12, '90': 4, '180': 0 }
					}
				};
			}),
		settings_op: (name: string, input: Readonly<Record<string, Json>>) =>
			Effect.sync(() => {
				writes.push({ name, input });
				return null;
			})
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			t: (x: string) => x,
			route: { kind: 'organization', sub: { kind: 'retention' } },
			workspace: { name: 'Acme', locale: 'en', tz: 'UTC' }
		}
	});
	try {
		await expect.poll(() => previewCalls).toBe(1);
		await expect.element(page.getByText('Last daily cleanup: 2026-04-01 (auto)')).toBeVisible();
		await expect
			.element(page.getByText('What stays safe & what the platform manages'))
			.toBeVisible();

		// Switch Quick Profile to Compact (30d / 7d) -> zero extra preview calls
		await page.getByRole('button', { name: /Compact/ }).click();
		expect(previewCalls).toBe(1);
		await expect.element(page.getByText(/25 finished runs will be removed/)).toBeVisible();

		// Saving a shorter window with affected > 0 opens confirmation dialog
		await page.getByRole('button', { name: 'Save retention policy', exact: true }).click();
		const dialog = page.getByRole('alertdialog');
		await expect.element(dialog).toBeVisible();
		await expect.element(dialog.getByText('Shorten retention window?')).toBeVisible();
		await expect.element(dialog.getByText(/25 finished runs older than/)).toBeVisible();
		expect(writes).toEqual([]);
		await dialog.getByRole('button', { name: 'Save retention policy' }).click();
		await expect
			.poll(() => writes)
			.toEqual([{ name: 'set_retention', input: { notifications_days: 7, runs_days: 30 } }]);
		// Preview refreshes after save
		await expect.poll(() => previewCalls).toBe(2);
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('Access & People: setSignup lives in Access with bot-check badge, Sign out all members defaults keep_current=true, and People shows read-only status pill', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await makeFuselage(runtime, scope);
	const writes: { name: string; input: Readonly<Record<string, Json>> }[] = [];
	const navs: string[] = [];
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(baseSettings),
		settings_op: (name: string, input: Readonly<Record<string, Json>>) =>
			Effect.sync(() => {
				writes.push({ name, input });
				return null;
			})
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const accessView = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			t: (x: string) => x,
			route: { kind: 'organization', sub: { kind: 'access' } },
			workspace: { name: 'Acme', locale: 'en', tz: 'UTC' },
			manifest_workspace: {
				tz: 'UTC',
				locale: 'en',
				signup: { via: ['email', 'phone'], policies: ['public_portal'], challenge: true }
			}
		}
	});
	try {
		await expect.element(page.getByText('Bot check: Active')).toBeVisible();
		await page.getByRole('switch', { name: 'Newcomers may sign up' }).click();
		await expect.poll(() => writes).toContainEqual({ name: 'setSignup', input: { open: false } });

		// 1d session preset displays gentle warning
		await page.getByRole('button', { name: '1 day', exact: true }).first().click();
		await expect.element(page.getByText(/Frequent sign-ins/)).toBeVisible();

		// Sign out all members defaults keep_current = true
		await page.getByRole('button', { name: 'Sign out all members', exact: true }).click();
		const dialog = page.getByRole('dialog');
		await expect.element(dialog).toBeVisible();
		await expect.element(dialog.getByLabelText('Keep my current session signed in')).toBeChecked();
		await dialog.getByRole('button', { name: 'Sign out all members' }).click();
		await expect
			.poll(() => writes)
			.toContainEqual({
				name: 'endAllSessions',
				input: { keep_current: true }
			});
	} finally {
		await unmount(accessView);
	}

	// People Invitations tab shows read-only pill linking to /workspace/organization/access (no switch!)
	const peopleView = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			people: true,
			people_tab: 'invitations',
			on_navigate: (href: string) => navs.push(href),
			t: (x: string) => x,
			route: { kind: 'organization', sub: { kind: 'access' } },
			workspace: { name: 'Acme', locale: 'en', tz: 'UTC' },
			manifest_workspace: {
				tz: 'UTC',
				locale: 'en',
				signup: { via: ['email', 'phone'], policies: ['public_portal'], challenge: true }
			}
		}
	});
	try {
		const pill = page.getByRole('button', { name: 'Self sign-up: Open' });
		await expect.element(pill).toBeVisible();
		expect(target.querySelectorAll('[role=switch]')).toHaveLength(0);
		await pill.click();
		expect(navs).toContain('/workspace/organization/access');
	} finally {
		await unmount(peopleView);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('Assistant: spend bar + inline alert sync, Paused confirm dialog, Auto-translate Paused maps to 0, Triaging card & personal_mcp toggle', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await makeFuselage(runtime, scope);
	const writes: { name: string; input: Readonly<Record<string, Json>> }[] = [];
	const savedAlerts: WorkspaceAlerts[] = [];
	const navs: string[] = [];
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(baseSettings),
		alerts: () =>
			Effect.succeed({
				settings: {
					automation_failed: true,
					integration_failed: true,
					ai_spend_threshold_pct: 80
				},
				ai_monthly_cap: 100,
				ai_monthly_spent: 25
			}),
		save_alerts: (next: WorkspaceAlerts) =>
			Effect.sync(() => {
				savedAlerts.push(next);
				return next;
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
						deciders: {
							models: [{ id: 'fast-1', label: 'Fast 1', in: 0.1, out: 0.2 }],
							default: 'fast-1'
						},
						settings: {
							monthly: 100,
							member: null,
							translation: 10,
							policies: {},
							models: [],
							system1: 'fast-1',
							system2: null,
							system: { automations: true, monthly: 10, task: 1 },
							triage: true,
							personal_mcp: true
						},
						spent: 25,
						translation_spent: 1.5,
						policies: ['operator']
					}
				})
		},
		settings_op: (name: string, input: Readonly<Record<string, Json>>) =>
			Effect.sync(() => {
				writes.push({ name, input });
				return null;
			})
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			t: (x: string) => x,
			route: { kind: 'organization', sub: { kind: 'assistant' } },
			on_navigate: (href: string) => navs.push(href),
			workspace: { name: 'Acme', locale: 'en', tz: 'UTC' }
		}
	});
	try {
		// Triaging card links to Envoys and Channels
		await expect.element(page.getByText('Triaging', { exact: true })).toBeVisible();
		await expect.element(page.getByText('1 of 1 active')).toBeVisible();
		await expect.element(page.getByText('1 of 1 configured')).toBeVisible();

		// Toggle in-app triage and personal_mcp off, pause workspace AI + translation
		await page.getByRole('switch', { name: 'In-app Norbius burst batching' }).click();
		await page
			.getByRole('switch', { name: 'Allow members to connect personal MCP servers' })
			.click();
		// Pause Workspace monthly limit and Auto-translate
		await page.getByRole('radio', { name: 'Paused', exact: true }).first().click();
		await page.getByRole('radio', { name: 'Paused', exact: true }).nth(1).click();

		// Saving with workspace AI paused opens confirmation dialog
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		const confirm = page.getByRole('alertdialog');
		await expect.element(confirm).toBeVisible();
		await expect.element(confirm.getByText('Pause all workspace AI?')).toBeVisible();
		expect(writes).toEqual([]);
		await confirm.getByRole('button', { name: 'Pause workspace AI' }).click();

		await expect
			.poll(() => writes)
			.toEqual([
				{
					name: 'set_agent',
					input: {
						monthly: 0,
						member: null,
						translation: 0,
						policies: {},
						models: [],
						system1: 'fast-1',
						system2: null,
						system: { automations: true, monthly: 10, task: 1 },
						triage: false,
						personal_mcp: false
					}
				}
			]);
		expect(savedAlerts).toEqual([]);
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('Queue Automations tab: fetches queue_automations (not settings), toggles On/Off with waiting confirm, runs disabled with allow_disabled, and links policy chips', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const actBodies: Json[] = [];
	const fuselage = await makeFuselage(runtime, scope, {
		fetch: async (input, init) => {
			const req = new Request(input, init);
			if (new URL(req.url).pathname.endsWith('/act')) {
				actBodies.push(
					Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await req.text())
				);
				return Response.json({ outcome: { kind: 'committed', output: {}, records: [] }, v: 0 });
			}
			return Response.json({ answers: [] });
		}
	});
	const viewClient = view_client(fuselage, { models: {}, queries: {} }, fuselage.catalog);
	const ctx = {
		ui: {
			fuselage: viewClient,
			kinds: { catalog: fuselage.catalog, locale: 'en', zone: 'UTC' }
		}
	};
	let settingsCalled = 0;
	const toggles: (readonly [string, boolean])[] = [];
	const navs: string[] = [];
	const api = {
		...nativeApi,
		settings: () =>
			Effect.sync(() => {
				settingsCalled++;
				return baseSettings;
			}),
		queue_automations: () =>
			Effect.succeed({
				disabled_count: 1,
				automations: [
					{
						name: 'daily_sync',
						description: 'Sync orders daily',
						policies: ['operator'],
						triggers: [{ kind: 'cron' as const, cron: '0 6 * * *', zone: 'UTC' }],
						enabled: true,
						can_toggle: true,
						waiting_count: 2,
						running_count: 0,
						can_run: true,
						needs_input: false,
						last_run: null
					},
					{
						name: 'paused_job',
						description: 'Paused nightly sweep',
						policies: ['operator'],
						triggers: [{ kind: 'cron' as const, cron: '0 2 * * *', zone: 'UTC' }],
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
		set_automation_enabled: (name: string, enabled: boolean) =>
			Effect.sync(() => {
				toggles.push([name, enabled]);
				return { automation: name, enabled, stopped: enabled ? 0 : 2 };
			}),
		runs: () => Effect.succeed({ rows: [], next: null }),
		conversations: () => Effect.succeed({ rows: [], next: null })
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(RunsFixture, {
		target,
		props: {
			ctx,
			api,
			fuselage,
			t: (x: string) => x,
			admin: true,
			tab: 'automations',
			on_navigate: (href: string) => navs.push(href)
		}
	});
	await page.viewport(1200, 900);
	try {
		await expect.element(page.getByText('1 automation turned off')).toBeVisible();
		expect(settingsCalled).toBe(0);

		// Turning off daily_sync with waiting_count=2 prompts confirmation with waiting count
		await page.getByRole('switch', { name: 'Toggle Daily sync' }).click();
		const turnOffDialog = page.getByRole('alertdialog');
		await expect.element(turnOffDialog).toBeVisible();
		await expect.element(turnOffDialog.getByText(/2 waiting runs will be stopped/)).toBeVisible();
		await turnOffDialog.getByRole('button', { name: 'Turn off' }).click();
		await expect.poll(() => toggles).toEqual([['daily_sync', false]]);

		// Running disabled automation prompts confirmation and passes allow_disabled: true
		await page.getByText('Paused job', { exact: true }).first().click();
		await expect.element(page.getByText(/This automation is turned off\./)).toBeVisible();
		await page.getByRole('button', { name: 'operator', exact: true }).click();
		expect(navs).toContain('/workspace/organization/policies/operator');
		await page.getByRole('dialog').getByRole('button', { name: 'Run now', exact: true }).click();
		const runOnceDialog = page.getByRole('alertdialog');
		await expect.element(runOnceDialog).toBeVisible();
		await expect
			.element(runOnceDialog.getByText('This automation is off — run once anyway?'))
			.toBeVisible();
		await runOnceDialog.getByRole('button', { name: 'Run once' }).click();
		await expect.poll(() => actBodies.length).toBe(1);
		expect(actBodies[0]).toMatchObject({
			callable: 'run',
			input: {
				automation: 'paused_job',
				allow_disabled: true,
				runs: [expect.objectContaining({ input: {} })]
			}
		});
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('EnvoyFields: defaults triage=true when has_system1, sets triage_scope=all when triage turns off, warns on group_messages=all without triage, and gates dm to private', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const acts: Json[] = [];
	const fields = {
		name: { kind: 'text' },
		audience: { kind: 'enum', values: ['private', 'public'], default: 'private' },
		task: { kind: 'text', optional: true },
		policies: { kind: 'text', many: true },
		group_messages: {
			kind: 'enum',
			values: ['disabled', 'mention_or_reply', 'all'],
			default: 'mention_or_reply'
		},
		delegation: {
			kind: 'enum',
			values: ['enabled', 'disabled'],
			optional: true,
			default: 'disabled'
		},
		dm: { kind: 'enum', values: ['union', 'envoy'], default: 'union' },
		triage: { kind: 'bool', default: false },
		triage_scope: { kind: 'enum', values: ['all', 'non_members'], optional: true, default: 'all' },
		active: { kind: 'bool', optional: true, default: true }
	} satisfies ShellBoot['catalog'][string]['fields'];
	const fuselage = await makeFuselage(runtime, scope, {
		catalog: {
			sys_envoy: {
				record_label: 'record.name',
				label: ['name'],
				fields,
				create: {
					columns: [
						'name',
						'audience',
						'task',
						'policies',
						'group_messages',
						'delegation',
						'dm',
						'triage',
						'triage_scope'
					]
				}
			}
		},
		fetch: async (input, init) => {
			const req = new Request(input, init);
			if (new URL(req.url).pathname.endsWith('/act')) {
				acts.push(
					Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ acts: Schema.Json })))(
						await req.text()
					).acts
				);
				return Response.json({ outcome: { kind: 'committed', output: {}, records: [] }, v: 0 });
			}
			return Response.json({ answers: [] });
		}
	});
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(baseSettings),
		integration_offers: () => Effect.succeed([]),
		integration: (instance: string) => ({
			...nativeApi.integration(instance),
			status: () =>
				Effect.succeed({
					instance,
					integration: 'whatsapp',
					driver: 'whatsapp',
					state: 'connected' as const,
					account: '+6590001111',
					stored: true,
					providers: []
				}),
			watch: () => Stream.never
		})
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			t: (x: string) => x,
			route: { kind: 'connection', sub: { kind: 'envoys' } },
			workspace: { name: 'Acme', locale: 'en', tz: 'UTC' }
		}
	});
	await page.viewport(1200, 900);
	try {
		await page.getByRole('button', { name: 'New', exact: true }).click();
		await expect.element(page.getByText('Message handling & triage')).toBeVisible();
		const triageSwitch = page.getByRole('switch', { name: 'Smart message triage' });
		await expect.element(triageSwitch).toHaveAttribute('aria-checked', 'true');

		// Private audience shows DM control; switching to Public hides it
		await expect
			.element(page.getByRole('radiogroup', { name: 'In direct messages' }))
			.toBeVisible();
		await page.getByRole('combobox', { name: /^Audience/ }).click();
		await page.getByRole('option', { name: /public/i }).click();
		await expect
			.element(page.getByRole('radiogroup', { name: 'In direct messages' }))
			.not.toBeInTheDocument();

		// Turn off triage and choose All relevant messages -> warning + 1-click Turn on Smart triage
		await triageSwitch.click();
		await expect.element(triageSwitch).toHaveAttribute('aria-checked', 'false');
		await page.getByRole('radio', { name: 'All relevant messages' }).click();
		await expect
			.element(page.getByText('Without Smart triage, this envoy replies to every group message.'))
			.toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Turn on Smart triage' })).toBeVisible();

		// Fill required Name & Policies and submit while triage is false -> verifies triage_scope: 'all'
		await page.getByLabelText(/^Name/).fill('Intake Bot');
		await page.getByRole('combobox', { name: /^Policies/ }).click();
		await page.getByRole('option', { name: 'operator' }).click();
		await userEvent.keyboard('{Escape}');
		await page.getByRole('button', { name: 'Create envoy', exact: true }).click();
		await expect.poll(() => acts.length).toBeGreaterThan(0);
		const first = required(acts[0]);
		expect(first).toMatchObject({
			'sys_envoy.create': [
				expect.objectContaining({
					name: 'Intake Bot',
					triage: false,
					triage_scope: 'all',
					group_messages: 'all'
				})
			]
		});
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('Queue Runs tab: renders roots inside integrated Table and expands child execution steps into NestedTable', async () => {
	Object.defineProperty(window, 'fuselage_live_mode', { value: 'snapshot', configurable: true });
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await makeFuselage(runtime, scope, {
		fetch: async () =>
			Response.json({
				answers: [
					{
						rows: [
							{
								id: 'run-parent',
								automation: 'daily_sync',
								cause: 'cron',
								status: 'succeeded',
								due_at: '2026-12-28T06:00:00.000Z',
								alive_at: '2026-12-28T06:00:10.000Z',
								finished_at: '2026-12-28T06:00:10.000Z',
								attempt_count: 1,
								trigger: {
									kind: 'system',
									cause: 'cron',
									zone: 'UTC',
									at: '2026-12-28T06:00:00.000Z'
								},
								error: null,
								progress: null,
								detail: 'summary'
							},
							{
								id: 'run-child',
								automation: 'fuselage.mail',
								cause: 'schedule',
								status: 'failed',
								due_at: '2026-12-28T06:00:04.000Z',
								alive_at: '2026-12-28T06:00:05.000Z',
								finished_at: '2026-12-28T06:00:05.000Z',
								attempt_count: 1,
								trigger: {
									kind: 'system',
									cause: 'schedule',
									key: null,
									at: '2026-12-28T06:00:04.000Z',
									by: { run: 'run-parent', automation: 'daily_sync' }
								},
								error: { code: 'upstream' },
								progress: null,
								detail: 'summary'
							}
						],
						next: null
					}
				]
			})
	});
	const viewClient = view_client(fuselage, { models: {}, queries: {} }, fuselage.catalog);
	const ctx = {
		ui: {
			fuselage: viewClient,
			kinds: { catalog: fuselage.catalog, locale: 'en', zone: 'UTC' }
		}
	};
	const api = {
		...nativeApi,
		queue_automations: () => Effect.succeed({ disabled_count: 0, automations: [] }),
		run: (id: string) =>
			Effect.succeed({
				id,
				automation: id === 'run-child' ? 'fuselage.mail' : 'daily_sync',
				cause: 'schedule',
				status: 'failed',
				due_at: '2026-12-28T06:00:04.000Z',
				alive_at: '2026-12-28T06:00:05.000Z',
				finished_at: '2026-12-28T06:00:05.000Z',
				attempt_count: 1,
				trigger: {
					kind: 'system',
					cause: 'schedule',
					key: null,
					by: { run: 'run-parent', automation: 'daily_sync' }
				},
				error: { code: 'upstream' },
				progress: null,
				detail: 'full' as const,
				input: {},
				result: null,
				attempts: []
			})
	};
	const target = document.createElement('div');
	target.style.height = '680px';
	target.style.display = 'flex';
	target.style.flexDirection = 'column';
	document.body.replaceChildren(target);
	const view = mount(RunsFixture, {
		target,
		props: {
			ctx,
			api,
			fuselage,
			t: (x: string) => x,
			admin: true,
			tab: 'runs'
		}
	});
	await page.viewport(1200, 900);
	try {
		await expect.element(page.getByText('Daily sync', { exact: true })).toBeVisible();
		expect(target.querySelector('[data-nested-table]')).toBeNull();
		const expandBtn = target.querySelector<HTMLButtonElement>(
			'tbody button[aria-expanded="false"]'
		);
		expect(expandBtn).not.toBeNull();
		expandBtn?.click();
		await expect.poll(() => target.querySelector('[data-nested-table]')).not.toBeNull();
		await expect.element(page.getByText('mail', { exact: true })).toBeVisible();
		await expect.element(page.getByText('upstream', { exact: true })).toBeVisible();
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
		Reflect.deleteProperty(window, 'fuselage_live_mode');
	}
});
