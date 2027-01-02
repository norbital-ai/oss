// @vitest-environment happy-dom
// Connection card UI: every state (Not yet installed → Not connected → Connecting/Pairing →
// Connected → Disconnected → Error / Paused) renders its status badge and dynamic CTA button; a connected card shows
// its health and its details;
// Install creates the record without dumping raw forms; Connect opens setup in the card (or reserves
// OAuth for a single one-click OAuth provider); Disconnect confirms in-app and transitions to Disconnected;
// Uninstall confirms in-app and returns to Not yet installed.
import { required } from './support/required.ts';
import './setup-happy-dom.js';
import { Effect, Layer, ManagedRuntime, Stream } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { createRawSnippet, flushSync, mount, tick, unmount, type Snippet } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from '@effect/vitest';
import type { Json } from '../src/decl/values.ts';
import type { InstanceStatus, LinkStatus, ProviderChoice } from '@norbital-ai/host-api';
import type { IntegrationClient } from '../src/page/integrations.ts';
import IntegrationCard from '../src/page/IntegrationCard.svelte';
import type { ConnectionDetailsProps } from '../src/shell/integration/setup.ts';
import ConnectionBadge from '../src/page/ConnectionBadge.svelte';
import type { ConnectionRow } from '../src/page/connection-fsm.kernel.ts';
import type { SyncHealth } from '../src/engine/sync/health-schema.ts';
import type { Delivery } from '../src/shell/settings/data.ts';

const views: (() => Promise<void>)[] = [];
let dispose: (() => Promise<void>) | undefined;
beforeEach(() => {
	dispose = mount_edge(ManagedRuntime.make(Layer.empty));
});
afterEach(async () => {
	for (const close of views.splice(0)) await close();
	await dispose?.();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
const settle = async () => {
	await tick();
	flushSync();
};

const GOOGLE: ProviderChoice = {
	id: 'google',
	label: 'Gmail (sign in with Google)',
	name: 'Gmail',
	setup: { kind: 'oauth', steps: [] }
};
const PASSWORD: ProviderChoice = {
	id: 'imap',
	label: 'Mail server',
	setup: { kind: 'form', steps: [], fields: [{ name: 'address', label: 'Address' }] }
};
const LINKED: ProviderChoice = {
	id: 'baileys',
	label: 'WhatsApp Web',
	name: 'WhatsApp',
	setup: { kind: 'qr', steps: [], fields: [{ name: 'phone', label: 'Phone', optional: true }] }
};

function show(props: {
	providers: readonly ProviderChoice[];
	instance?: { id: string; status: Json | null; active?: boolean } | null;
	connection?: LinkStatus & { readonly stored?: boolean };
	withDelete?: boolean;
	withDetails?: boolean;
	delivery?: Delivery;
	sync?: SyncHealth;
}) {
	const calls: string[] = [];
	const paired: Json[] = [];
	let current: LinkStatus & { readonly stored?: boolean } = props.connection ?? {
		state: 'unpaired'
	};
	const status = (instance: string): InstanceStatus => ({
		instance,
		integration: 'email',
		driver: 'email',
		stored: false,
		providers: [...props.providers],
		...current
	});
	const tools = () => Effect.succeed({ listed: false, tools: [] });
	const client = (instance: string): IntegrationClient => ({
		instance,
		status: () => Effect.sync(() => status(instance)),
		pair: (input: Json = {}) =>
			Effect.sync(() => {
				calls.push(`pair ${instance}`);
				paired.push(input);
				return status(instance);
			}),
		unpair: () =>
			Effect.sync(() => {
				calls.push(`unpair ${instance}`);
				current = { state: 'unpaired', stored: false };
				return status(instance);
			}),
		import_start: () => Effect.sync(() => status(instance)),
		test: () => Effect.sync(() => status(instance)),
		discover: () => Effect.succeed([]),
		tools,
		approve_tools: tools,
		refresh_tools: tools,
		threads: () => Effect.succeed({ groups: [], dms: [] }),
		messages: () => Effect.succeed([]),
		watch: () => Stream.never
	});
	const details: Snippet<[ConnectionDetailsProps]> | undefined = props.withDetails
		? createRawSnippet((given) => ({
				render: () =>
					`<div data-test-details>${['disconnect', 'uninstall'].flatMap((act) => (act in given() ? [`<button data-${act}></button>`] : [])).join('')}</div>`,
				setup: (element) => {
					element
						.querySelector<HTMLButtonElement>('[data-disconnect]')
						?.addEventListener('click', () => given().disconnect?.());
					element
						.querySelector<HTMLButtonElement>('[data-uninstall]')
						?.addEventListener('click', () => given().uninstall?.());
				}
			}))
		: undefined;
	const target = document.body.appendChild(document.createElement('div'));
	const v = mount(IntegrationCard, {
		target,
		props: {
			driver: 'email',
			description: 'Your mailbox',
			providers: props.providers,
			instance: props.instance ?? null,
			client,
			...(details === undefined ? {} : { details }),
			...(props.delivery === undefined ? {} : { delivery: props.delivery }),
			...(props.sync === undefined
				? {}
				: {
						sync_health: () =>
							Effect.sync(() => {
								calls.push('sync health');
								return required(props.sync);
							})
					}),
			create: () =>
				Effect.sync(() => {
					calls.push('create');
					return 'mine';
				}),
			...(props.withDelete
				? {
						on_delete: () =>
							Effect.sync(() => {
								calls.push('delete');
							})
					}
				: {}),
			t: (k: string) => k,
			locale: 'en'
		}
	});
	views.push(async () => {
		await unmount(v);
		target.remove();
	});
	return { el: target, calls, paired };
}

const cta = (el: HTMLElement) =>
	required(el.querySelector<HTMLButtonElement>('[data-connector-action]'));
const phase = (el: HTMLElement) =>
	required(el.querySelector<HTMLElement>('[data-connector-phase]')).getAttribute(
		'data-connector-phase'
	);
const dialog = () => document.querySelector<HTMLElement>('[data-confirm-dialog]');
const answerDialog = async (answer: 'accept' | 'cancel') => {
	const button = await vi.waitFor(() =>
		required(
			document.querySelector<HTMLButtonElement>(
				`[data-confirm-dialog][data-state=open] [data-confirm-${answer}]`
			)
		)
	);
	// The confirmation owns a separate Svelte root. Finish its close before happy-dom tears down.
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		button.click();
		await vi.runOnlyPendingTimersAsync();
		await settle();
		expect(dialog()).toBeNull();
	} finally {
		vi.useRealTimers();
	}
};

it('transitions Not yet installed → Not connected on Install and opens the setup sheet directly', async () => {
	const { el, calls } = show({ providers: [GOOGLE, PASSWORD] });
	await settle();
	expect(phase(el)).toBe('not_installed');
	expect(cta(el).textContent?.trim()).toBe('Install');
	cta(el).click();
	await vi.waitFor(() => expect(calls).toEqual(['create']));
	await vi.waitFor(() => expect(phase(el)).toBe('not_connected'));
	expect(cta(el).textContent?.trim()).toBe('Connect');
	await vi.waitFor(() =>
		expect(document.querySelector('[data-connector-panel="pair"]')).not.toBeNull()
	);
});

it('a single one-click OAuth provider reserves the sign-in window and starts pairing on Connect', async () => {
	const reserved: string[] = [];
	vi.spyOn(window, 'open').mockImplementation((url) => {
		reserved.push(String(url));
		return null;
	});
	const { el, calls, paired } = show({
		providers: [GOOGLE],
		instance: { id: 'mine', status: { state: 'unpaired' } },
		connection: { state: 'unpaired' }
	});
	await settle();
	expect(phase(el)).toBe('not_connected');
	cta(el).click();
	await vi.waitFor(() => expect(calls).toEqual(['pair mine']));
	expect(paired).toEqual([{}]);
	expect(reserved).toEqual(['']);
});

it('a provider the host cannot sign in cannot be installed or connected', async () => {
	const { el, calls } = show({ providers: [{ ...GOOGLE, available: false }] });
	await settle();
	expect(cta(el).disabled).toBe(true);
	expect(el.textContent).toContain('Not available on this host');
	expect(calls).toEqual([]);
});

it('Disconnect confirms in-app, unpairs, and transitions Connected → Disconnected with Reconnect CTA', async () => {
	const native = vi.fn(() => false);
	vi.stubGlobal('confirm', native);
	const { el, calls } = show({
		providers: [LINKED],
		instance: { id: 'phone', status: { state: 'connected', account: '6591234567' } },
		connection: { state: 'connected', stored: true, account: '6591234567' }
	});
	await vi.waitFor(() => expect(phase(el)).toBe('connected'));
	expect(cta(el).textContent?.trim()).toBe('Disconnect');
	cta(el).click();
	await answerDialog('cancel');
	expect(calls).toEqual([]);
	expect(phase(el)).toBe('connected');

	cta(el).click();
	await answerDialog('accept');
	await vi.waitFor(() => expect(calls).toEqual(['unpair phone']));
	await vi.waitFor(() => expect(phase(el)).toBe('disconnected'));
	expect(cta(el).textContent?.trim()).toBe('Reconnect');
	expect(native).not.toHaveBeenCalled();
});

it('cancelling while pairing unpairs without confirmation', async () => {
	const { el, calls } = show({
		providers: [LINKED],
		instance: { id: 'phone', status: { state: 'pairing' } },
		connection: { state: 'pairing', stored: true }
	});
	await vi.waitFor(() => expect(phase(el)).toBe('connecting'));
	// Open setup panel first, then Cancel
	cta(el).click();
	await settle();
	expect(cta(el).textContent?.trim()).toBe('Cancel');
	cta(el).click();
	await vi.waitFor(() => expect(calls).toEqual(['unpair phone']));
	expect(dialog()).toBeNull();
});

it('Uninstall confirms in-app and deletes the record, returning to Not yet installed', async () => {
	const { el, calls } = show({
		providers: [LINKED],
		instance: { id: 'phone', status: { state: 'unpaired' } },
		connection: { state: 'unpaired', stored: false },
		withDetails: true,
		withDelete: true
	});
	await vi.waitFor(() => expect(phase(el)).toBe('not_connected'));
	required(el.querySelector<HTMLButtonElement>('[data-manage]')).click();
	await settle();
	required(el.querySelector<HTMLButtonElement>('[data-uninstall]')).click();
	await answerDialog('accept');
	await vi.waitFor(() => expect(calls).toEqual(['delete']));
});

it('opens its setup and its details in place, one at a time, and keeps Disconnect at their foot', async () => {
	const unpaired = show({
		providers: [GOOGLE, PASSWORD],
		instance: { id: 'mine', status: { state: 'unpaired' } },
		connection: { state: 'unpaired', stored: false },
		withDetails: true
	});
	await settle();
	const card = required(unpaired.el.querySelector<HTMLElement>('[data-connector]'));
	const panel = () =>
		card.querySelector('[data-connector-panel]')?.getAttribute('data-connector-panel');
	const manage = required(card.querySelector<HTMLButtonElement>('[data-manage]'));
	expect(panel()).toBeUndefined();
	cta(unpaired.el).click();
	await settle();
	expect(panel()).toBe('pair');
	manage.click();
	await settle();
	expect(panel()).toBe('details');
	expect(manage.getAttribute('aria-expanded')).toBe('true');
	expect(card.querySelector('[data-test-details] [data-disconnect]')).toBeNull();
	manage.click();
	await settle();
	expect(panel()).toBeUndefined();
	expect(document.querySelector('[role=dialog]')).toBeNull();

	const connected = show({
		providers: [PASSWORD],
		instance: { id: 'mine', status: { state: 'connected' } },
		connection: { state: 'connected', stored: true },
		withDetails: true
	});
	await vi.waitFor(() => expect(phase(connected.el)).toBe('connected'));
	expect(connected.el.querySelector('[data-connector-action]')).toBeNull();
	required(connected.el.querySelector<HTMLButtonElement>('[data-manage]')).click();
	await settle();
	expect(connected.el.querySelector('[data-test-details] [data-disconnect]')).not.toBeNull();
});

const DELIVERY: Delivery = {
	sent: 0,
	pending: 0,
	retrying: 0,
	failed: 0,
	skipped: 0,
	nextRetry: null,
	lastError: null
};
const SYNC: SyncHealth = {
	pending: 0,
	dead: 0,
	failed: 0,
	initialization: null,
	last_read_at: null,
	last_change_at: null,
	last_hint_at: null,
	lag_seconds: null,
	webhooks_quiet: false
};

it('a connected card shows its health line and reads its sync health when the details open', async () => {
	const { el, calls } = show({
		providers: [LINKED],
		instance: { id: 'phone', status: { state: 'connected', account: '6591234567' } },
		connection: { state: 'connected', stored: true, account: '6591234567' },
		delivery: { ...DELIVERY, sent: 12, failed: 2, lastError: 'The number is not on WhatsApp.' },
		sync: { ...SYNC, last_read_at: '2026-12-08T09:00:00.000Z' }
	});
	await vi.waitFor(() => expect(phase(el)).toBe('connected'));
	const line = required(el.querySelector<HTMLButtonElement>('[data-connection-health]'));
	expect(line.getAttribute('data-connection-health')).toBe('destructive');
	expect(line.textContent?.trim()).toBe('2 failed to send in the last day');
	expect(calls).toEqual([]);
	line.click();
	await vi.waitFor(() => expect(calls).toEqual(['sync health']));
	await vi.waitFor(() => {
		const details = required(
			document.querySelector<HTMLElement>('[data-connection-health-details]')
		);
		expect(details.textContent).toContain('Last read');
		expect(details.textContent).toContain('The number is not on WhatsApp.');
	});
});

it('a card shows no health until it is connected', async () => {
	const { el } = show({
		providers: [LINKED],
		instance: { id: 'phone', status: { state: 'unpaired' } },
		delivery: { ...DELIVERY, failed: 2 }
	});
	await vi.waitFor(() => expect(phase(el)).toBe('not_connected'));
	expect(el.querySelector('[data-connection-health]')).toBeNull();
});

const connection = (id: string, more: Partial<ConnectionRow> = {}): ConnectionRow => ({
	id,
	name: id,
	state: 'connected',
	status: { state: 'connected', since: '2026-12-01T00:00:00.000Z' },
	...more
});
const broken = connection('broken', {
	state: 'error',
	status: { state: 'error', error: 'Host not found' }
});

it('a page’s badge reads its integration’s connections, opens their details, and is not there for who may not read them', async () => {
	const asked: unknown[] = [];
	const badge = async (rows: readonly ConnectionRow[] | undefined, grant = true) => {
		const target = document.createElement('div');
		document.body.append(target);
		const ctx = {
			locale: 'en',
			catalog: grant ? { sys_integration: {} } : {},
			query: {
				sys_integration: (request: unknown) => {
					asked.push(request);
					return {
						current: rows === undefined ? undefined : { rows },
						loading: rows === undefined,
						error: undefined
					};
				}
			}
		};
		const view = mount(ConnectionBadge, {
			target,
			props: { ctx, of: 'whatsapp', name: 'ERP', note: 'Last night’s figures' }
		});
		views.push(() => unmount(view));
		await settle();
		return target;
	};
	const well = await badge([connection('Head office')]);
	expect(well.textContent).toContain('ERP · Connected');
	expect(asked).toEqual([
		{ name: 'default', where: { integration: { eq: 'whatsapp' }, owner: { is_null: true } } }
	]);
	const ill = await badge([broken]);
	required(ill.querySelector<HTMLButtonElement>('[data-connection-badge="whatsapp"]')).click();
	await settle();
	const details = required(document.querySelector('[data-connection-health-details]')).textContent;
	expect(details).toContain('Host not found');
	expect(details).toContain('Last night’s figures');
	expect((await badge([connection('a')], false)).textContent?.trim()).toBe('');
	expect((await badge(undefined)).querySelector('.animate-pulse')).not.toBeNull();
});
