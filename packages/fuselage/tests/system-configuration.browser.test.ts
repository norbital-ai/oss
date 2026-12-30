import { addIcon, getIcon } from '@iconify/svelte/dist/functions';
import { driverIcon } from '../src/shell/integration/setup.ts';
import { required } from './support/required.ts';
import { expect, it } from '@effect/vitest';
import { Effect, Exit, Layer, ManagedRuntime, Record, Schema, Scope, Stream } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { mount, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import Configuration from './support/system-configuration.svelte';
import ConfigurationTab from './support/configuration-tab.svelte';
import type { Settings } from '../src/shell/settings/data.ts';
import type { Json } from '../src/decl/values.ts';
import { ActRefused } from '../src/decl/errors.ts';
import ConnectCard from '../src/shell/agent/ConnectCard.svelte';
import ClassifierEditor from '../src/shell/integration/ClassifierEditor.svelte';
import ListeningScopeEditor from '../src/shell/integration/ListeningScopeEditor.svelte';
import type { ClassifierConfig } from '../src/decl/message-import.ts';
import type { ListeningScope } from '../src/engine/integrations/scope.ts';
import { systemUiIntent, type SystemUiIntent } from '../src/protocol/system-ui.ts';
import type { InstanceStatus } from '@norbital-ai/host-api';
import type { ReadCatalog } from '../src/protocol/read-answer.ts';
import type { ShellBoot } from '../src/shell/nav.ts';
import { shell_api, shell_fuselage } from '../src/shell/runtime.ts';
import './support/shell.css';

for (const driver of ['whatsapp', 'discord'])
	addIcon(driverIcon(driver), required(getIcon('lucide:message-square')));

const settings: Settings = {
	members: [],
	teams: [{ id: 'sales', name: 'Sales desk', parent: null, policies: ['quoting'] }],
	invitations: [],
	keys: [],
	policies: [],
	envoys: [],
	envoy_channels: [],
	instances: [
		{
			id: 'erp',
			name: 'Fixture ERP',
			integration: 'erp',
			owner: null,
			listen: null,
			classifier: null,
			active: true,
			state: 'unpaired',
			status: { state: 'unpaired' },
			configuration: {},
			revision: 3,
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
	secrets: [{ name: 'TOKEN', label: 'Fixture token', set: false }],
	integrations: [
		{
			name: 'erp',
			driver: 'http',
			description: 'Fixture ERP',
			declared: true,
			conversation: false,
			personal: false,
			sends: false,
			syncs: false,
			configuration: {}
		}
	],
	signup: null,
	retention: { notifications_days: 30, runs_days: 90 },
	access: { invitation_days: 7, session_days: 7 },
	theme: null,
	policy_catalogue: [],
	has_system1: false
};
const nativeApi = shell_api(async () => Response.json({ value: [] }));

it.each(['secret', 'key', 'integration'] as const)(
	'a typed %s request opens the native form and waits for the person',
	async (kind) => {
		const runtime = ManagedRuntime.make(Layer.empty),
			dispose = mount_edge(runtime);
		const scope = Effect.runSync(Scope.make());
		const writes: { name: string; input: Readonly<Record<string, Json>> }[] = [];
		let paired = 0;
		const status: InstanceStatus = {
			instance: 'erp',
			integration: 'erp',
			driver: 'http',
			state: 'unpaired',
			stored: false,
			providers: [
				{
					id: 'http',
					label: 'HTTP',
					setup: {
						kind: 'form',
						steps: [],
						fields: [{ name: 'api_key', label: 'API key', secret: true }]
					}
				}
			]
		};
		const api = {
			...nativeApi,
			settings: () => Effect.succeed(settings),
			// the card offers what the host offers for the definition
			integration_offers: () =>
				Effect.succeed([
					{
						integration: 'erp',
						driver: 'http' as const,
						description: 'Fixture ERP',
						scope: 'workspace' as const,
						conversation: false,
						providers: status.providers ?? []
					}
				]),
			integration: (instance: string) => ({
				...nativeApi.integration(instance),
				status: () => Effect.succeed(status),
				watch: () => Stream.never,
				pair: () =>
					Effect.sync(() => {
						paired++;
						return status;
					})
			}),
			settings_op: (name: string, input: Readonly<Record<string, Json>>) =>
				Effect.sync(() => {
					writes.push({ name, input });
					return name === 'issueKey' ? { key: 'synthetic-one-time-key' } : null;
				})
		};
		const fuselage = await runtime.runPromise(
			shell_fuselage(
				{
					workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
					surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
					catalog: {
						sys_integration: {
							record_label: 'record.id',
							label: ['id'],
							fields: { id: { kind: 'text' }, revision: { kind: 'int' } }
						}
					}
				},
				{
					fetch: async () =>
						Response.json({ answers: [{ sys_integration: { rows: [], next: null, total: 0 } }] }),
					open_stream: () => ({ onmessage: null, onerror: null, close() {} })
				}
			).pipe(Effect.provideService(Scope.Scope, scope))
		);
		const intent: SystemUiIntent = {
			key: kind,
			request:
				kind === 'key'
					? { capability: 'api_key.create' }
					: kind === 'integration'
						? { capability: 'integration.manage', record: 'erp' }
						: { capability: 'secret.set', record: 'TOKEN' }
		};
		const target = document.createElement('div');
		target.style.width = '280px';
		document.body.replaceChildren(target);
		const { request } = intent;
		const answers: boolean[] = [];
		const card = mount(ConnectCard, {
			target,
			props: {
				api,
				t: (x: string) => x,
				busy: false,
				problem: null,
				input: {
					setup: request.capability,
					...('record' in request ? { record: request.record } : {}),
					...(kind === 'integration' ? { target: 'Books & orders' } : {})
				},
				answer: (done: boolean) => answers.push(done)
			}
		});
		if (kind === 'integration')
			expect(target.querySelector('bdi')?.textContent).toBe('Books & orders');
		const link = required(target.querySelector('a'));
		const url = new URL(link.href);
		expect(url.origin).toBe(location.origin);
		const configuration = required(systemUiIntent(url));
		expect(configuration.request).toEqual(request);
		expect(target.scrollWidth).toBeLessThanOrEqual(target.clientWidth);
		expect(answers).toEqual([]);
		expect(writes).toEqual([]);
		await page.getByRole('button', { name: 'Decline' }).click();
		expect(answers).toEqual([false]);
		await unmount(card);
		target.style.width = '';
		const view = mount(Configuration, {
			target,
			props: {
				api,
				fuselage,
				t: (x: string) => x,
				route:
					kind === 'secret'
						? { kind: 'secrets' }
						: kind === 'key'
							? { kind: 'connection', sub: { kind: 'api_keys' } }
							: { kind: 'connection', sub: { kind: 'integrations' } },
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
				configuration
			}
		});
		try {
			if (kind === 'integration') {
				// the connection opens in its representation sheet; clicking Connect opens the form provider's setup without pairing
				await page.getByRole('tab', { name: 'Account', exact: true }).click();
				await page.getByRole('button', { name: 'Connect', exact: true }).click();
				await expect.element(page.getByLabelText('API key')).toBeVisible();
				expect(document.querySelectorAll('[role=dialog] [role=dialog]')).toHaveLength(0);
				expect(document.querySelectorAll('input[name=api_key]')).toHaveLength(1);
				expect(paired).toBe(0);
				expect(writes).toEqual([]);
			} else if (kind === 'key') {
				await expect.element(page.getByLabelText('Key name')).toBeVisible();
				expect(writes).toEqual([]);
				await page.getByLabelText('Key name').fill('Fixture key');
				await page.getByRole('button', { name: 'Issue key', exact: true }).click();
				await expect
					.element(page.getByText('synthetic-one-time-key', { exact: true }))
					.toBeVisible();
				expect(writes).toEqual([{ name: 'issueKey', input: { name: 'Fixture key', team: null } }]);
			} else {
				await expect.element(page.getByLabelText('New value')).toBeVisible();
				expect(writes).toEqual([]);
				await page.getByLabelText('New value').fill('synthetic-user-input');
				await page.getByRole('button', { name: 'Set', exact: true }).click();
				await expect.element(page.getByLabelText('New value')).toHaveValue('');
				expect(writes).toEqual([
					{ name: 'setSecret', input: { name: 'TOKEN', value: 'synthetic-user-input' } }
				]);
			}
		} finally {
			await unmount(view);
			await runtime.runPromise(Scope.close(scope, Exit.void));
			await dispose();
			target.remove();
		}
	}
);

it("a held connect card pairs on the connection's own setup: a refusal stays on the card, a pairing answers once and keeps nothing typed", async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const providers: NonNullable<InstanceStatus['providers']> = [
		{
			id: 'http',
			label: 'HTTP',
			setup: {
				kind: 'form',
				steps: [],
				fields: [{ name: 'api_key', label: 'API key', secret: true }]
			}
		}
	];
	const unpaired: InstanceStatus = {
		instance: 'erp',
		integration: 'erp',
		driver: 'http',
		state: 'unpaired',
		stored: false,
		providers
	};
	const connected: InstanceStatus = {
		instance: 'erp',
		integration: 'erp',
		driver: 'http',
		state: 'connected',
		stored: true,
		account: 'erp-tenant-7',
		providers
	};
	const pairs: Json[] = [];
	const api = {
		integration: (instance: string) => ({
			...nativeApi.integration(instance),
			status: () => Effect.succeed(unpaired),
			watch: () => Stream.never,
			// the host refuses the first key and pairs on the second
			pair: (input: Json = {}) =>
				Effect.suspend(() => {
					pairs.push(input);
					return pairs.length === 1
						? Effect.fail(new ActRefused({ code: 'refused', message: 'That key was refused.' }))
						: Effect.succeed(connected);
				})
		})
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const answers: boolean[] = [];
	const card = mount(ConnectCard, {
		target,
		props: {
			api,
			t: (x: string) => x,
			busy: false,
			problem: null,
			input: { instance: 'erp', integration: 'erp' },
			answer: (done: boolean) => answers.push(done)
		}
	});
	try {
		const key = page.getByLabelText('API key');
		await expect.element(key).toBeVisible();
		expect(target.querySelectorAll('[data-connect-setup] input[name=api_key]')).toHaveLength(1);
		await key.fill('refused-key');
		await page.getByRole('button', { name: 'Connect', exact: true }).click();
		await expect
			.poll(() => target.querySelector('[data-connection-error]')?.textContent?.trim())
			.toBe('That key was refused.');
		await expect.element(key).toHaveValue('');
		expect(answers).toEqual([]);
		await key.fill('working-key');
		await page.getByRole('button', { name: 'Try again', exact: true }).click();
		await expect.poll(() => answers).toEqual([true]);
		expect(pairs).toEqual([{ api_key: 'refused-key' }, { api_key: 'working-key' }]);
		expect(target.querySelectorAll('input[name=api_key]')).toHaveLength(0);
		const typed = [...target.querySelectorAll('input')].map((input) => input.value);
		for (const secret of ['refused-key', 'working-key']) expect(typed).not.toContain(secret);
		await page.getByRole('button', { name: 'Decline' }).click();
		expect(answers).toEqual([true, false]);
	} finally {
		await unmount(card);
		await dispose();
		target.remove();
	}
});

it("a held connect card draws the definition's own setup in place of the generic form", async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const status: InstanceStatus = {
		instance: 'erp',
		integration: 'erp',
		driver: 'http',
		state: 'unpaired',
		stored: false
	};
	const api = {
		integration: (instance: string) => ({
			...nativeApi.integration(instance),
			status: () => Effect.succeed(status),
			watch: () => Stream.never
		})
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const card = mount(ConnectCard, {
		target,
		props: {
			api,
			t: (x: string) => x,
			busy: false,
			problem: null,
			input: { instance: 'erp', integration: 'erp' },
			answer: () => undefined,
			integration_ui: (name: string) =>
				name === 'erp' ? { setup: () => import('./support/own-setup.svelte') } : undefined
		}
	});
	try {
		await expect
			.poll(() => target.querySelector('[data-connect-setup] [data-own-connect]')?.textContent)
			.toBe('erp');
		expect(target.querySelectorAll('input[name=api_key]')).toHaveLength(0);
	} finally {
		await unmount(card);
		await dispose();
		target.remove();
	}
});

it('a connection takes words and exceptions one at a time, and gives each up again', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const classifiers: (ClassifierConfig | null)[] = [],
		scopes: (ListeningScope | null)[] = [],
		t = (key: string) => key;
	const words = mount(ClassifierEditor, {
		target,
		props: {
			value: { enabled: true, keep_out: ['lottery'], guidance: 'Repairs' },
			on_change: (next: ClassifierConfig | null) => classifiers.push(next),
			t
		}
	});
	const scope = mount(ListeningScopeEditor, {
		target,
		props: {
			driver: 'email',
			instance: 'desk',
			client: { ...nativeApi.integration('desk'), threads: () => Effect.succeed([]) },
			value: { dm: { mode: 'all', except: ['@ads.example'] } },
			on_change: (next: ListeningScope | null) => scopes.push(next),
			t
		}
	});
	try {
		await page.getByRole('textbox', { name: 'Always let through' }).fill('leak');
		await userEvent.keyboard('{Enter}');
		await page.getByRole('button', { name: 'Remove lottery' }).click();
		expect(classifiers).toEqual([
			{ enabled: true, guidance: 'Repairs', let_in: ['leak'], keep_out: ['lottery'] },
			{ enabled: true, guidance: 'Repairs' }
		]);
		await page.getByRole('textbox', { name: 'Except' }).fill('Bot@Buyer.example');
		await userEvent.keyboard('{Enter}');
		await page.getByRole('button', { name: 'Remove @ads.example' }).click();
		expect(scopes).toEqual([
			{
				dm: { mode: 'all', except: ['@ads.example', 'Bot@Buyer.example'] },
				groups: { mode: 'all' }
			},
			null
		]);
	} finally {
		await unmount(words);
		await unmount(scope);
		await dispose();
		target.remove();
	}
});

it('organization settings are one tab per concern, each saving only its own', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await runtime.runPromise(
		shell_fuselage(
			{
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
				surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
				catalog: {
					sys_integration: {
						record_label: 'record.id',
						label: ['id'],
						fields: { id: { kind: 'text' }, revision: { kind: 'int' } }
					}
				}
			},
			{
				fetch: async () =>
					Response.json({ answers: [{ sys_integration: { rows: [], next: null, total: 0 } }] }),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);
	const writes: { name: string; input: Readonly<Record<string, Json>> }[] = [];
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(settings),
		retention_preview: () =>
			Effect.succeed({
				last_pass_day: '2026-04-01',
				runs: {
					total_finished: 40,
					older_than: { '30': 12, '90': 10, '180': 4, '365': 1 },
					outbox_older_than: { '30': 5, '90': 2, '180': 0, '365': 0 },
					channel_notices_older_than: { '30': 2, '90': 0, '180': 0, '365': 0 }
				},
				notifications: {
					total_read: 50,
					total_unread: 3,
					older_than: { '7': 20, '30': 10, '90': 4, '180': 1 }
				}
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
			route: { kind: 'organization', sub: { kind: 'general' } },
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC', billing: '/billing' },
			t: (x: string) => x
		}
	});
	const previous = { width: window.innerWidth, height: window.innerHeight };
	// every organization tab in the strip, none under More
	await page.viewport(1200, 900);
	try {
		await expect
			.element(page.getByRole('tab', { name: 'General' }))
			.toHaveAttribute('aria-selected', 'true');
		// the host's billing page renders inline inside the Billing tab
		await page.getByRole('tab', { name: 'Billing' }).click();
		const billing = target.querySelector('iframe[title="Billing"]');
		expect(billing?.getAttribute('src')).toBe('/billing?embed=1');
		// the Teams tab lists each team with the policies its members hold
		await page.getByRole('tab', { name: 'Teams' }).click();
		await expect.element(page.getByText('Sales desk', { exact: true }).first()).toBeVisible();
		await expect.element(page.getByText('quoting', { exact: true }).first()).toBeVisible();
		// the Retention tab uses preset pills and saves directly when lengthening
		await page.getByRole('tab', { name: 'Data retention' }).click();
		await page.getByRole('button', { name: '180 days', exact: true }).first().click();
		await page.getByRole('button', { name: 'Save retention policy', exact: true }).click();
		await expect
			.poll(() => writes)
			.toEqual([{ name: 'set_retention', input: { notifications_days: 30, runs_days: 180 } }]);
		// the Access tab uses preset pills for session duration & invitation expiry
		await page.getByRole('tab', { name: 'Access' }).click();
		await page.getByRole('button', { name: '14 days', exact: true }).first().click();
		await page.getByRole('button', { name: '30 days', exact: true }).nth(1).click();
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect
			.poll(() => writes)
			.toEqual([
				{ name: 'set_retention', input: { notifications_days: 30, runs_days: 180 } },
				{ name: 'set_access', input: { invitation_days: 30, session_days: 14 } }
			]);
		// narrow phone width keeps the Access controls reachable and submittable
		await page.viewport(390, 844);
		await expect.element(page.getByText('Session duration', { exact: true })).toBeVisible();
		await expect.element(page.getByText('Invitation expiry', { exact: true })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
	} finally {
		await page.viewport(previous.width, previous.height);
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it.each([
	['team', 'sys_team', 'sales'],
	['envoy', 'sys_envoy', 'desk']
] as const)(
	'a change to the policies of the %s drops one the workspace no longer declares',
	async (kind, model, id) => {
		Object.defineProperty(window, 'fuselage_live_mode', { value: 'snapshot', configurable: true });
		localStorage.clear();
		const runtime = ManagedRuntime.make(Layer.empty),
			dispose = mount_edge(runtime);
		const scope = Effect.runSync(Scope.make());
		const acts: Json[] = [];
		const fields = {
			id: { kind: 'text' },
			revision: { kind: 'int' },
			name: { kind: 'text' },
			policies: { kind: 'text', many: true }
		} satisfies ShellBoot['catalog'][string]['fields'];
		const levels = {
			[model]: fields,
			sys_integration: { id: fields.id, revision: fields.revision }
		};
		const read_catalog: ReadCatalog = {
			models: Record.map(levels, (level) => ({ fields: level, always: [], heavy: [] })),
			queries: Record.map(levels, (_, name) => ({
				default: { [name]: { model: name, fields: 'all' } }
			}))
		};
		// source has since dropped `retired`
		const stored = { id, revision: 4, name: 'Front desk', policies: ['quoting', 'retired'] };
		const allowed = { allowed: true, proposal: false, reasons: [] },
			writable = { writable: true, proposal: false, reasons: [] };
		const fuselage = await runtime.runPromise(
			shell_fuselage(
				{
					workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
					read_catalog,
					operation_outputs: { automations: {} },
					surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
					catalog: {
						[model]: {
							record_label: 'record.name',
							label: ['name'],
							fields,
							update: { columns: ['name', 'policies'] }
						}
					}
				},
				{
					fetch: async (input, init) => {
						const request = new Request(input, init);
						if (!new URL(request.url).pathname.endsWith('/act'))
							return Response.json({
								answers: [
									(await request.text()).includes('sys_integration')
										? { sys_integration: { rows: [], next: null, total: 0 } }
										: { [model]: { rows: [stored], next: null, total: 1 } }
								],
								permissions: [
									{
										[model]: {
											[id]: {
												model,
												id,
												revision: 4,
												fields: { name: writable, policies: writable },
												update: allowed,
												delete: allowed,
												moves: {},
												proposal_moves: {}
											}
										}
									}
								]
							});
						acts.push(
							Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ acts: Schema.Json })))(
								await request.text()
							).acts
						);
						return Response.json({
							outcome: { kind: 'committed', output: null, records: [] },
							v: 0
						});
					},
					open_stream: () => ({ onmessage: null, onerror: null, close() {} })
				}
			).pipe(Effect.provideService(Scope.Scope, scope))
		);
		const api = {
			...nativeApi,
			settings: () =>
				Effect.succeed({
					...settings,
					policies: ['quoting', 'billing'],
					teams:
						kind === 'team'
							? [{ id, name: stored.name, parent: null, policies: stored.policies }]
							: [],
					envoys:
						kind === 'envoy'
							? [
									{
										id,
										name: stored.name,
										audience: 'private' as const,
										task: '',
										policies: stored.policies,
										group_messages: 'mention_or_reply' as const,
										delegation: 'disabled' as const,
										triage: false,
										dm: 'union' as const,
										active: true
									}
								]
							: [],
					envoy_channels: [
						{
							id: 'line',
							envoy: 'desk',
							integration: 'erp',
							scope: null,
							group_messages: null,
							active: true,
							revision: 1
						}
					]
				}),
			integration_offers: () => Effect.succeed([]),
			integration: (instance: string) => ({
				...nativeApi.integration(instance),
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
				read_catalog,
				route:
					kind === 'team'
						? { kind: 'organization', sub: { kind: 'teams' } }
						: { kind: 'connection', sub: { kind: 'envoys' } },
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
				t: (x: string) => x
			}
		});
		const previous = { width: window.innerWidth, height: window.innerHeight };
		await page.viewport(1200, 900);
		try {
			await page
				.getByRole('tab', { name: kind === 'team' ? 'Teams' : 'Envoys', exact: true })
				.click();
			await page.getByText('Front desk', { exact: true }).first().click();
			await page.getByRole('combobox', { name: kind === 'team' ? /^Policy/ : /^Policies/ }).click();
			await page.getByRole('option', { name: 'billing' }).click();
			if (kind !== 'team') await userEvent.keyboard('{Escape}');
			await page.getByRole('button', { name: 'Save', exact: true }).click();
			await expect
				.poll(() => acts)
				.toEqual([
					{
						[`${model}.update`]: [
							{
								target: { id, revision: 4 },
								set: { policies: kind === 'team' ? ['billing'] : ['quoting', 'billing'] }
							}
						]
					}
				]);
		} finally {
			Reflect.deleteProperty(window, 'fuselage_live_mode');
			await page.viewport(previous.width, previous.height);
			await unmount(view);
			await runtime.runPromise(Scope.close(scope, Exit.void));
			await dispose();
			target.remove();
			localStorage.clear();
		}
	}
);

it('the Assistant tab sets what system agents may read and spend, and saves it with the other limits', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await runtime.runPromise(
		shell_fuselage(
			{
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
				surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
				catalog: {
					sys_integration: {
						record_label: 'record.id',
						label: ['id'],
						fields: { id: { kind: 'text' }, revision: { kind: 'int' } }
					}
				}
			},
			{
				fetch: async () =>
					Response.json({ answers: [{ sys_integration: { rows: [], next: null, total: 0 } }] }),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);
	const writes: { name: string; input: Readonly<Record<string, Json>> }[] = [];
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(settings),
		alerts: () =>
			Effect.succeed({
				settings: {
					automation_failed: true,
					integration_failed: true,
					ai_spend_threshold_pct: 80
				},
				ai_monthly_cap: null,
				ai_monthly_spent: 0
			}),
		save_alerts: (next: {
			readonly automation_failed: boolean;
			readonly integration_failed: boolean;
			readonly ai_spend_threshold_pct: number | null;
		}) => Effect.succeed(next),
		agent: {
			...nativeApi.agent,
			models: () =>
				Effect.succeed({
					models: [],
					default: 'default',
					mcp: [],
					admin: {
						catalog: [],
						deciders: { models: [], default: '' },
						settings: {
							monthly: null,
							member: null,
							translation: 5,
							policies: {},
							models: [],
							system1: null,
							system2: null,
							system: { automations: true, monthly: 5, task: null },
							triage: true,
							personal_mcp: true
						},
						spent: 0,
						translation_spent: 0.42,
						policies: ['reader', 'rep']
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
			route: { kind: 'organization', sub: { kind: 'assistant' } },
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC', billing: '/billing', feedback: true },
			t: (x: string) => x
		}
	});
	try {
		await expect.element(page.getByText('System agents & capabilities')).toBeInTheDocument();
		await expect
			.element(
				page.getByText(/one an automation starts cannot do what needs a person's confirmation\./)
			)
			.toBeInTheDocument();
		// what the administrator set is shown, and a change is saved with the other limits in one write
		await expect
			.element(page.getByLabelText('Monthly limit for system agents (USD)'))
			.toHaveValue(5);
		await page
			.getByRole('radiogroup', { name: /Limit for one piece of work/ })
			.getByRole('radio', { name: 'Monthly cap' })
			.click();
		await page.getByLabelText('Limit for one piece of work (USD)').fill('0.5');
		const translation = page.getByLabelText('Monthly limit for translating records (USD)');
		await expect.element(translation).toHaveValue(5);
		await expect.element(page.getByText(/Spent this month: .*0\.42/)).toBeInTheDocument();
		await translation.fill('3');
		await page.getByLabelText(/Let automations start agents/).click();
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect
			.poll(() => writes)
			.toEqual([
				{
					name: 'set_agent',
					input: {
						monthly: null,
						member: null,
						translation: 3,
						policies: {},
						models: [],
						system1: null,
						system2: null,
						system: { automations: false, monthly: 5, task: 0.5 },
						triage: true,
						personal_mcp: true
					}
				}
			]);
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('an invitation request opens the native invitation dialog without sending an invitation', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await runtime.runPromise(
		shell_fuselage({
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
			catalog: {},
			surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false }
		}).pipe(Effect.provideService(Scope.Scope, scope))
	);
	let writes = 0;
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(settings),
		settings_op: () =>
			Effect.sync(() => {
				writes++;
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
			people: true,
			route: { kind: 'organization', sub: { kind: 'general' } },
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
			t: (x: string) => x,
			configuration: { key: 'invite', request: { capability: 'member.invite' } }
		}
	});
	try {
		await expect.element(page.getByRole('dialog')).toBeVisible();
		expect(writes).toBe(0);
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it("the members table names each member's team by its label, and a member is signed out everywhere only once confirmed", async () => {
	// the table's read answers once from the fixture's fetch, with no live stream
	Object.defineProperty(window, 'fuselage_live_mode', { value: 'snapshot', configurable: true });
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fields = {
		id: { kind: 'text' },
		name: { kind: 'text' },
		revision: { kind: 'int' },
		email: { kind: 'text', optional: true },
		phone: { kind: 'text', optional: true },
		team: { kind: 'text', optional: true },
		kind: { kind: 'text' },
		admin: { kind: 'bool' },
		active: { kind: 'bool' },
		last_seen: { kind: 'instant', optional: true }
	} satisfies ShellBoot['catalog'][string]['fields'];
	const catalog: ShellBoot['catalog'] = {
		sys_user: { record_label: 'record.name', label: ['name'], fields }
	};
	const read_catalog: ReadCatalog = {
		models: { sys_user: { fields, always: [], heavy: [] } },
		queries: { sys_user: { default: { sys_user: { model: 'sys_user', fields: 'all' } } } }
	};

	const fuselage = await runtime.runPromise(
		shell_fuselage(
			{
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
				read_catalog,
				operation_outputs: { automations: {} },
				surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
				catalog
			},
			{
				fetch: async () =>
					Response.json({
						answers: [
							{
								sys_user: {
									rows: [
										{
											id: 'u1',
											name: 'Ada',
											team: 'commercial_managers',
											revision: 1,
											email: 'ada@example.test',
											phone: null,
											kind: 'staff',
											admin: false,
											active: true,
											last_seen: null
										}
									],
									next: null,
									total: 1
								}
							}
						]
					}),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);
	const ops: (readonly [string, Readonly<Record<string, Json>>])[] = [];
	const api = {
		...nativeApi,
		settings: () =>
			Effect.succeed({
				...settings,
				members: [
					{
						id: 'u1',
						name: 'Ada',
						team: 'commercial_managers',
						revision: 1,
						email: 'ada@example.test',
						phone: null,
						telegram: null,
						slack: null,
						discord: null,
						kind: 'staff' as const,
						admin: false,
						active: true,
						last_seen: null
					}
				],
				teams: [{ id: 'commercial_managers', name: 'Commercial Managers' }]
			}),
		settings_op: (name: string, input: Readonly<Record<string, Json>>) =>
			Effect.sync(() => {
				ops.push([name, input]);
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
			people: true,
			read_catalog,
			route: { kind: 'organization', sub: { kind: 'general' } },
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
			t: (x: string) => x,
			configuration: { key: 'members', request: { capability: 'member.manage', record: 'nobody' } }
		}
	});
	const previous = { width: window.innerWidth, height: window.innerHeight };
	// the members table, not its phone cards
	await page.viewport(1200, 900);
	try {
		await expect
			.element(page.getByText('Commercial Managers', { exact: true }).first())
			.toBeVisible();
		expect(page.getByText('commercial_managers', { exact: true }).elements()).toHaveLength(0);
		await page.getByText('Ada', { exact: true }).first().click();
		await page.getByRole('button', { name: 'Sign out everywhere' }).click();
		const confirm = page.getByRole('alertdialog');
		await expect.element(confirm).toBeVisible();
		expect(ops).toEqual([]);
		await confirm.getByRole('button', { name: 'Sign out everywhere' }).click();
		await expect.poll(() => ops).toEqual([['endSessions', { id: 'u1' }]]);
	} finally {
		Reflect.deleteProperty(window, 'fuselage_live_mode');
		await page.viewport(previous.width, previous.height);
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it('deleting a connection is guarded by the revision the settings read', async () => {
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const acts: Json[] = [];
	const fuselage = await runtime.runPromise(
		shell_fuselage(
			{
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
				surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
				catalog: {
					sys_integration: {
						record_label: 'record.id',
						label: ['id'],
						fields: { id: { kind: 'text' }, revision: { kind: 'int' } }
					}
				}
			},
			{
				fetch: async (input, init) => {
					const request = new Request(input, init);
					if (!new URL(request.url).pathname.endsWith('/act'))
						return Response.json({
							answers: [{ sys_integration: { rows: [], next: null, total: 0 } }]
						});
					acts.push(
						Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ acts: Schema.Json })))(
							await request.text()
						).acts
					);
					return Response.json({ outcome: { kind: 'committed', output: null, records: [] }, v: 0 });
				},
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(settings),
		integration_offers: () => Effect.succeed([]),
		integration: (instance: string) => ({
			...nativeApi.integration(instance),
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
			route: { kind: 'connection', sub: { kind: 'integrations' } },
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
			configuration: { key: 'delete', request: { capability: 'integration.manage', record: 'erp' } }
		}
	});
	try {
		await page.getByRole('tab', { name: 'Account', exact: true }).click();
		await page.getByRole('button', { name: 'Delete connection', exact: true }).click();
		await page.getByRole('button', { name: 'Delete', exact: true }).click();
		await expect
			.poll(() => acts)
			.toEqual([{ 'sys_integration.delete': [{ target: { id: 'erp', revision: 3 } }] }]);
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it("a connection opens in its own row, with its definition's own tab beside the standard ones", async () => {
	await page.viewport(1024, 768);
	const runtime = ManagedRuntime.make(Layer.empty),
		dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await runtime.runPromise(
		shell_fuselage(
			{
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
				surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
				catalog: {}
			},
			{
				fetch: async () => Response.json({ answers: [] }),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);
	const api = {
		...nativeApi,
		settings: () => Effect.succeed(settings),
		integration_offers: () => Effect.succeed([]),
		integration: (instance: string) => ({
			...nativeApi.integration(instance),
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
			route: { kind: 'connection', sub: { kind: 'integrations' } },
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
			configuration: { key: 'tab', request: { capability: 'integration.manage', record: 'erp' } },
			integration_uis: {
				erp: { views: { commercial: async () => ({ default: ConfigurationTab }) } }
			}
		}
	});
	try {
		// it opens inside a Sheet over the Table list, with its definition's own tab beside the standard ones
		await expect.element(page.getByRole('dialog')).toBeVisible();
		await page.getByRole('tab', { name: 'integrations.erp.views.commercial', exact: true }).click();
		await expect.element(page.getByText('Tab reads of erp', { exact: true })).toBeVisible();
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});

it.each(['manual', 'envoy.create', 'no-policy'] as const)(
	'opens the right channel picker via %s',
	async (entry) => {
		const runtime = ManagedRuntime.make(Layer.empty),
			dispose = mount_edge(runtime);
		const scope = Effect.runSync(Scope.make());
		const fuselage = await runtime.runPromise(
			shell_fuselage(
				{
					workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' },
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
					surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
					catalog: {
						sys_envoy: {
							record_label: 'record.name',
							label: ['name'],
							fields: {
								name: { kind: 'text' },
								audience: { kind: 'enum', values: ['private', 'public'] },
								task: { kind: 'text', optional: true },
								policies: { kind: 'text', many: true },
								group_messages: { kind: 'enum', values: ['disabled', 'mention_or_reply', 'all'] },
								delegation: { kind: 'enum', values: ['enabled', 'disabled'] },
								dm: { kind: 'enum', values: ['union', 'envoy'] },
								triage: { kind: 'bool' },
								active: { kind: 'bool' }
							},
							create: {
								columns: [
									'name',
									'audience',
									'task',
									'policies',
									'group_messages',
									'delegation',
									'dm',
									'triage'
								]
							}
						}
					}
				},
				{
					fetch: async () => Response.json({ answers: [] }),
					open_stream: () => ({ onmessage: null, onerror: null, close() {} })
				}
			).pipe(Effect.provideService(Scope.Scope, scope))
		);
		const api = {
			...nativeApi,
			settings: () =>
				Effect.succeed({
					...settings,
					policies: entry === 'no-policy' ? [] : ['site_intake'],
					envoys: [
						{
							id: 'envoy-1',
							name: 'Site Desk',
							audience: 'private' as const,
							task: 'Triage site updates',
							policies: ['site_intake'],
							group_messages: 'mention_or_reply' as const,
							delegation: 'disabled' as const,
							triage: false,
							dm: 'union' as const,
							active: true
						},
						{
							id: 'envoy-2',
							name: 'Analyst',
							audience: 'private' as const,
							task: 'Answer report questions',
							policies: ['site_intake'],
							group_messages: 'mention_or_reply' as const,
							delegation: 'disabled' as const,
							triage: false,
							dm: 'union' as const,
							active: true
						}
					],
					envoy_channels: [
						{
							id: 'ec-analyst',
							envoy: 'envoy-2',
							integration: 'wa-analyst',
							scope: null,
							group_messages: null,
							active: true,
							revision: 1
						}
					],
					integrations: [
						...settings.integrations,
						{
							name: 'whatsapp',
							driver: 'whatsapp',
							description: 'WhatsApp channel',
							scope: 'workspace' as const,
							custom: false,
							declared: true,
							conversation: true,
							personal: false,
							sends: true,
							syncs: false,
							configuration: {}
						},
						{
							name: 'discord',
							driver: 'discord',
							description: 'Undeclared Discord',
							scope: 'workspace' as const,
							custom: false,
							declared: false,
							conversation: true,
							personal: false,
							sends: true,
							syncs: false,
							configuration: {}
						}
					],
					instances: [
						...settings.instances,
						{
							id: 'wa-shared',
							name: 'Main WhatsApp',
							integration: 'whatsapp',
							owner: null,
							listen: null,
							classifier: null,
							active: true,
							state: 'connected' as const,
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
						},
						{
							id: 'wa-analyst',
							name: 'Analyst Discord',
							integration: 'discord',
							owner: null,
							listen: null,
							classifier: null,
							active: true,
							state: 'connected' as const,
							status: { state: 'connected', account: 'analyst#0001' },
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
					]
				}),
			integration_offers: () =>
				Effect.succeed([
					{
						integration: 'whatsapp',
						driver: 'whatsapp' as const,
						description: 'WhatsApp channel',
						scope: 'workspace' as const,
						custom: false,
						declared: true,
						conversation: true,
						providers: [
							{
								id: 'baileys',
								name: 'WhatsApp',
								label: 'WhatsApp Web',
								icon: 'simple-icons:whatsapp',
								setup: { kind: 'qr' as const, steps: [] }
							}
						]
					}
				]),
			integration: (instance: string) => ({
				...nativeApi.integration(instance),
				status: () =>
					Effect.succeed({
						instance,
						integration: instance === 'wa-analyst' ? 'discord' : 'whatsapp',
						driver: instance === 'wa-analyst' ? 'discord' : 'whatsapp',
						state: 'connected' as const,
						account: instance === 'wa-analyst' ? 'analyst#0001' : '+6590001111',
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
				route: {
					kind: 'connection',
					sub: { kind: entry === 'manual' ? 'channels' : 'envoys' }
				},
				configuration:
					entry === 'manual'
						? null
						: {
								key: entry,
								request: { capability: 'envoy.create' }
							},
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC' }
			}
		});
		try {
			if (entry === 'no-policy') {
				await expect.element(page.getByText(/Define a workspace policy/)).toBeVisible();
				expect(document.querySelector('[data-envoy-create]')).toBeNull();
				return;
			}
			if (entry === 'envoy.create') {
				await expect.element(page.getByText('Connected channel', { exact: true })).toBeVisible();
				await expect.element(page.getByRole('radio', { name: /Main WhatsApp/ })).toBeVisible();
				return;
			}
			await expect
				.element(page.getByRole('tab', { name: 'Channels', exact: true }))
				.toHaveAttribute('aria-selected', 'true');
			await expect.element(page.getByRole('toolbar', { name: 'Channels' })).toBeVisible();
			await expect.element(page.getByText('Main WhatsApp', { exact: true })).toBeVisible();
			// Undeclared built-ins must NOT appear under Available to connect
			await expect.element(page.getByText('Undeclared Discord')).not.toBeInTheDocument();

			await page.getByRole('tab', { name: 'Envoys', exact: true }).click();
			await expect.element(page.getByText('Site Desk', { exact: true })).toBeVisible();
			await expect.element(page.getByText('Analyst', { exact: true })).toBeVisible();
			await page.getByRole('button', { name: 'New', exact: true }).click();
			await expect.element(page.getByText('Connected channel', { exact: true })).toBeVisible();
			// Opening New envoy must NOT eagerly show red policy lint before touch or submit
			await expect
				.element(page.getByText('An envoy with no policy answers nobody.'))
				.not.toBeInTheDocument();
			await expect.element(page.getByRole('radiogroup').first()).toBeVisible();
			await expect.element(page.getByRole('radio', { name: /Main WhatsApp/ })).toBeVisible();
		} finally {
			await unmount(view);
			await runtime.runPromise(Scope.close(scope, Exit.void));
			await dispose();
			target.remove();
		}
	}
);

it('keeps Available to connect descriptions contained inside cards and scrolls Skills table internally within bounded viewport', async () => {
	const runtime = ManagedRuntime.make(Layer.empty);
	const dispose = mount_edge(runtime);
	const scope = Effect.runSync(Scope.make());
	const fuselage = await runtime.runPromise(
		shell_fuselage(
			{
				workspace: { name: 'Fixture', locale: 'en', tz: 'UTC', skills: true },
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
				surfaces: { inbox: false, runs: false, settings: true, agent: false, studio: false },
				catalog: {}
			},
			{
				fetch: async () => Response.json({ answers: [] }),
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			}
		).pipe(Effect.provideService(Scope.Scope, scope))
	);
	const api = {
		...nativeApi,
		settings: () =>
			Effect.succeed({
				...settings,
				instances: [],
				integrations: [
					{
						name: 'sales_whatsapp',
						title: 'Sales WhatsApp',
						description:
							'Syncs shared customer WhatsApp conversations, attachments, and voice notes into CRM records automatically across sales teams.',
						driver: 'whatsapp',
						scope: 'workspace' as const,
						custom: false,
						declared: true,
						conversation: true,
						configuration: {}
					},
					{
						name: 'chat',
						title: 'Chat',
						description: 'Connect Teams, Messenger, LINE, or another chat platform.',
						driver: 'chat',
						scope: 'workspace' as const,
						custom: false,
						declared: true,
						conversation: true,
						configuration: {}
					}
				]
			}),
		integration_offers: () => Effect.succeed([]),
		skills: () =>
			Effect.succeed({
				scope: 'workspace' as const,
				system: Array.from({ length: 30 }, (_, i) => ({
					name: `skill-${String(i + 1).padStart(2, '0')}`,
					description: `Detailed protocol description for system skill number ${i + 1}.`,
					category: i % 2 === 0 ? ('platform' as const) : ('authoring' as const),
					files: ['SKILL.md']
				})),
				external: [],
				custom: []
			})
	};
	const target = document.createElement('div');
	target.style.height = '600px';
	target.style.width = '1100px';
	target.style.display = 'flex';
	target.style.flexDirection = 'column';
	document.body.replaceChildren(target);
	const view = mount(Configuration, {
		target,
		props: {
			api,
			fuselage,
			t: (x: string) => x,
			route: { kind: 'connection', sub: { kind: 'channels' } },
			workspace: { name: 'Fixture', locale: 'en', tz: 'UTC', skills: true }
		}
	});
	try {
		const card = page.getByText('Sales WhatsApp', { exact: true });
		await expect.element(card).toBeVisible();
		const cardEl = target.querySelector<HTMLElement>(
			'[data-available-connection="sales_whatsapp"]'
		);
		expect(cardEl).not.toBeNull();
		if (cardEl !== null) {
			// When no channels are connected yet, Available to connect sits inside the empty table card.
			expect(cardEl.closest('[data-table-card]')).not.toBeNull();
			expect(cardEl.scrollWidth).toBeLessThanOrEqual(cardEl.clientWidth + 1);
			const btn = cardEl.querySelector('button');
			expect(btn).not.toBeNull();
			if (btn !== null) {
				const cardRect = cardEl.getBoundingClientRect();
				const btnRect = btn.getBoundingClientRect();
				expect(btnRect.right).toBeLessThanOrEqual(cardRect.right + 1);
			}
		}

		await page.getByRole('tab', { name: 'Skills', exact: true }).click();
		await expect.element(page.getByText('skill-01', { exact: true })).toBeVisible();
		const outerPanel = target.querySelector<HTMLElement>('[role="tabpanel"][data-state="active"]');
		const tableWide = target.querySelector<HTMLElement>('[data-table-wide]');
		expect(outerPanel).not.toBeNull();
		expect(tableWide).not.toBeNull();
		if (outerPanel !== null && tableWide !== null) {
			expect(outerPanel.scrollHeight).toBeLessThanOrEqual(outerPanel.clientHeight + 2);
			expect(tableWide.scrollHeight).toBeGreaterThan(tableWide.clientHeight);
		}
	} finally {
		await unmount(view);
		await runtime.runPromise(Scope.close(scope, Exit.void));
		await dispose();
		target.remove();
	}
});
