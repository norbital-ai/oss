// @vitest-environment happy-dom
// An integration instance's setup renderer: every provider drawn from the setup description its host
// publishes — the provider choice, a form whose refusal is shown verbatim, a QR and a code — and a definition drawn by
// the workspace's own `+integration.svelte` when it has one. Connect and disconnect in a real browser:
// integration-setup.browser.test.ts.
import { addIcon, getIcon } from '@iconify/svelte/dist/functions';
import { connectionLabel, driverIcon, workspaceChoice, workspaceConnection } from '../src/shell/integration/setup.ts';
import { required } from './support/required.ts';
import '../../fuselage-cli/src/test/dom.ts';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { mount_edge, run } from '@norbital-ai/ui/effect';
import { flushSync, mount, tick, unmount } from 'svelte';
import { beforeEach, afterEach, expect, it, vi } from '@effect/vitest';
import type { Json } from '../src/decl/values.ts';
import type { ImportStartInput, InstanceStatus, LinkStatus, ProviderChoice } from '@norbital-ai/host-api';
import Setup from '../src/shell/integration/Setup.svelte';
import type { IntegrationUi } from '../src/shell/integration/setup.ts';
import { reactive } from './support/reactive.svelte.ts';

// The brand is irrelevant to setup. Supply a local chat glyph before the first render.
addIcon(driverIcon('whatsapp'), required(getIcon('lucide:message-square')));
it('falls back to a bundled glyph for an unfamiliar driver', () => {
	expect(getIcon(driverIcon('fixture-driver'))).toBeTruthy();
});

const views: (() => Promise<void>)[] = [];
let dispose: (() => Promise<void>) | undefined;
beforeEach(() => {
	dispose = mount_edge(ManagedRuntime.make(Layer.empty));
});
afterEach(async () => {
	for (const close of views.splice(0)) await close();
	await dispose?.();
	vi.restoreAllMocks();
});
const settle = async () => {
	await tick();
	flushSync();
};

const OFFICIAL: ProviderChoice = {
	id: 'official',
	label: 'Official',
	setup: {
		kind: 'form',
		webhook: true,
		steps: [
			{ text: 'Create an account', href: 'https://provider.example/console' },
			{ text: 'Paste this webhook URL', copy: 'webhook_url' }
		],
		fields: [
			{ name: 'accountSid', label: 'Account' },
			{ name: 'authToken', label: 'Token', secret: true },
			{ name: 'from', label: 'Sender', hint: 'In E.164' }
		]
	}
};
const LINKED: ProviderChoice = {
	id: 'linked',
	label: 'QR code',
	name: 'Linked device (QR)',
	setup: {
		kind: 'qr',
		steps: []
	}
};
const LINKED_CODE: ProviderChoice = {
	id: 'linked-code',
	label: 'Pairing code',
	name: 'Linked device (Phone)',
	setup: {
		kind: 'code',
		steps: [],
		fields: [{ name: 'phone', label: 'Phone number' }]
	}
};
const HOOK = 'https://host.example/acme/hooks/integration/support';
type StatusMetaOverride = Partial<
	Pick<InstanceStatus, 'stored' | 'provider' | 'providers' | 'pairing' | 'import_start' | 'about'>
>;
const base = (more?: (LinkStatus & StatusMetaOverride) | StatusMetaOverride): InstanceStatus => ({
	instance: 'support',
	integration: 'whatsapp',
	driver: 'whatsapp',
	stored: false,
	providers: [OFFICIAL, LINKED, LINKED_CODE],
	about: { webhook_url: HOOK },
	...(more !== undefined && 'state' in more ? more : { state: 'unpaired' as const, ...more })
});

function show(props: {
	connection: InstanceStatus | null;
	error?: string | null;
	ui?: IntegrationUi;
}) {
	const paired: Json[] = [];
	const boundaries: ImportStartInput[] = [];
	const pairedReady = Deferred.makeUnsafe<void>();
	const state = reactive<{ connection: InstanceStatus | null; error: string | null }>({
		connection: props.connection,
		error: props.error ?? null
	});
	const target = document.body.appendChild(document.createElement('div'));
	const v = mount(Setup, {
		target,
		props: {
			instance: 'support',
			busy: false,
			t: (k: string) => k,
			ui: props.ui,
			get status() {
				return state.connection;
			},
			get error() {
				return state.error;
			},
			pair: (input?: Json) =>
				Effect.sync(() => {
					paired.push(input ?? {});
					Deferred.doneUnsafe(pairedReady, Effect.void);
				}),
			unpair: () => Effect.void,
			test: () => Effect.void,
			import_start: (input: ImportStartInput) =>
				Effect.sync(() => {
					boundaries.push(input);
					return true;
				})
		}
	});
	views.push(async () => {
		await unmount(v);
		target.remove();
	});
	return {
		el: target,
		paired,
		boundaries,
		waitPair: () => run(Deferred.await(pairedReady)),
		state
	};
}
const button = (el: HTMLElement, label: string) =>
	[...el.querySelectorAll<HTMLButtonElement | HTMLAnchorElement>('button, a')].find(
		(b) => b.textContent?.trim() === label
	);
const type = (input: HTMLInputElement, value: string) => {
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
};

it('omits prose instruction walls and Import start from the pairing view, keeping actionable webhook facts and OAuth sign-in', async () => {
	vi.spyOn(window, 'open').mockReturnValue(null);
	const { el, paired, waitPair } = show({
		connection: base({
			providers: [
				{
					id: 'google',
					label: 'Gmail',
					import_start: { kind: 'timestamp' },
					setup: { kind: 'oauth', steps: [{ text: 'Do not dump prose steps here.' }] }
				}
			],
			import_start: null
		})
	});
	await settle();
	expect(paired).toEqual([]);
	expect(el.querySelector('[data-import-start]')).toBeNull();
	expect(el.querySelector('[data-setup-steps]')).toBeNull();
	required(button(el, 'Gmail')).click();
	await waitPair();
	expect(paired).toEqual([{}]);
});

it('closes the window a click kept for a sign-in when the provider asks for something typed instead', async () => {
	const kept: (Window | null)[] = [];
	const open = window.open.bind(window);
	vi.spyOn(window, 'open').mockImplementation((...args) => {
		const made = open(...args);
		kept.push(made);
		return made;
	});
	const signIn: ProviderChoice = { id: 'mcp', label: 'MCP server', setup: { kind: 'oauth', steps: [] } };
	const { el, state, waitPair } = show({ connection: base({ providers: [signIn] }) });
	await settle();
	required(button(el, 'MCP server')).click();
	await waitPair();
	const popup = required(kept[0]);
	expect(popup.closed).toBe(false);
	// the server takes a key, not a sign-in: the provider publishes a form
	state.connection = base({
		state: 'pairing',
		providers: [signIn],
		pairing: { kind: 'form', fields: [{ name: 'value', label: 'Header value', secret: true }] }
	});
	await settle();
	expect(popup.closed).toBe(true);
});

it('sends the form’s fields with the chosen provider, and shows the host’s refusal verbatim', async () => {
	const { el, paired, state, waitPair } = show({ connection: base() });
	await settle();
	required(button(el, 'Official')).click();
	await settle();
	const inputs = [...el.querySelectorAll<HTMLInputElement>('[data-setup-form] input')];
	expect(inputs.map((i) => [i.name, i.type, i.required])).toEqual([
		['accountSid', 'text', true],
		['authToken', 'password', true],
		['from', 'text', true]
	]);
	type(required(inputs[0]), ' AC1 ');
	type(required(inputs[1]), 'secret');
	type(required(inputs[2]), '+6500000000');
	required(el.querySelector<HTMLFormElement>('[data-setup-form]')).requestSubmit();
	await waitPair();
	await settle();
	expect(paired).toEqual([
		{ provider: 'official', accountSid: 'AC1', authToken: 'secret', from: '+6500000000' }
	]);
	expect(required(inputs[1]).value).toBe(''); // a secret is not left in the page
	state.error = 'The auth token does not match the account (20003).';
	await settle();
	expect(required(el.querySelector('[data-connection-error]')).textContent).toBe(
		'The auth token does not match the account (20003).'
	);
	// the instance holds the same refusal: it is said once
	state.connection = base({
		provider: 'official',
		state: 'error',
		error: 'The auth token does not match the account (20003).'
	});
	await settle();
	expect(
		[...el.querySelectorAll('[role=alert]')].map((alert) => required(alert.textContent).trim())
	).toEqual(['The auth token does not match the account (20003).']);
});

it('sends a single provider’s fields alone, with no provider key', async () => {
	const bot: ProviderChoice = {
		id: 'bot',
		label: 'Bot',
		setup: {
			kind: 'form',
			steps: [],
			fields: [{ name: 'token', label: 'Bot token', secret: true }]
		}
	};
	const { el, paired, waitPair } = show({ connection: base({ providers: [bot] }) });
	await settle();
	expect(el.querySelector('[data-provider-choice]')).toBeNull();
	type(required(el.querySelector<HTMLInputElement>('[data-setup-form] input')), '123:AA');
	required(el.querySelector<HTMLFormElement>('[data-setup-form]')).requestSubmit();
	await waitPair();
	await settle();
	expect(paired).toEqual([{ token: '123:AA' }]);
});

it('pairs QR without any phone field, and pairs code with a required phone field polymorphically', async () => {
	const { el, paired, state, waitPair } = show({ connection: base({ provider: 'linked' }) });
	await settle();
	expect(el.querySelector('input[name=phone]')).toBeNull();
	required(
		[...el.querySelectorAll<HTMLButtonElement>('button')].find(
			(button) => button.textContent?.trim() === 'Connect'
		)
	).click();
	await waitPair();
	await settle();
	expect(paired).toEqual([{ provider: 'linked' }]);
	state.connection = base({
		provider: 'linked',
		state: 'pairing',
		pairing: { kind: 'qr', value: '2@abc' }
	});
	await settle();
	expect(el.querySelector('[data-pairing=qr]')).not.toBeNull();
	expect(el.querySelector('[data-pairing-alternative]')).toBeNull();

	const codeView = show({ connection: base({ provider: 'linked-code' }) });
	await settle();
	const phoneInput = required(codeView.el.querySelector<HTMLInputElement>('[data-setup-form] input[name=phone]'));
	expect(phoneInput.required).toBe(true);
	type(phoneInput, '6591234567');
	required(codeView.el.querySelector<HTMLFormElement>('[data-setup-form]')).requestSubmit();
	await codeView.waitPair();
	expect(codeView.paired).toEqual([{ provider: 'linked-code', phone: '6591234567' }]);
	codeView.state.connection = base({
		provider: 'linked-code',
		state: 'pairing',
		pairing: { kind: 'code', value: 'ABCD-1234' }
	});
	await settle();
	expect(required(codeView.el.querySelector('[data-pairing=code] code')).textContent).toBe('ABCD-1234');
});

it('draws a definition with the workspace’s own file in place of the generic views, loading it once', async () => {
	const Own = (await import('./support/own-setup.svelte')).default;
	const load = vi.fn<NonNullable<IntegrationUi['setup']>>(async () => ({ default: Own }));
	const withFile = show({ connection: base(), ui: { setup: load } });
	await vi.waitFor(() =>
		expect(withFile.el.querySelector('[data-own-connect]')?.textContent).toBe('support')
	);
	expect(withFile.el.querySelector('[data-setup-view]')).toBeNull();
	withFile.state.connection = base({ state: 'connected', stored: true });
	await settle();
	expect(load).toHaveBeenCalledTimes(1);
	const generic = show({ connection: base() });
	await settle();
	expect(generic.el.querySelector('[data-setup-view=pair]')).not.toBeNull();
});

it('masks secret inputs with data-agent-secret, visibility toggle, and CapsLock warning', async () => {
	const { el } = show({ connection: base() });
	await settle();
	required(button(el, 'Official')).click();
	await settle();
	const token = required(el.querySelector<HTMLInputElement>('input[name="authToken"]'));
	expect(token.type).toBe('password');
	expect(token.hasAttribute('data-agent-secret')).toBe(true);
	const toggle = required(
		el.querySelector<HTMLButtonElement>('button[aria-label="Show password"]')
	);
	expect(toggle.getAttribute('aria-pressed')).toBe('false');
	toggle.click();
	await settle();
	expect(token.type).toBe('text');
	expect(token.hasAttribute('data-agent-secret')).toBe(true);
	expect(toggle.getAttribute('aria-pressed')).toBe('true');
	expect(toggle.getAttribute('aria-label')).toBe('Hide password');
	toggle.click();
	await settle();
	expect(token.type).toBe('password');
	expect(el.querySelector('[data-caps-lock]')).toBeNull();
	const capsOn = new KeyboardEvent('keydown', { key: 'A', bubbles: true });
	Object.defineProperty(capsOn, 'getModifierState', {
		value: (mod: string) => mod === 'CapsLock'
	});
	token.dispatchEvent(capsOn);
	await settle();
	expect(required(el.querySelector('[data-caps-lock]')).textContent?.trim()).toBe('Caps Lock is on');
});

it('offers shared services on an empty workspace and reserves undeclared channels for envoys', () => {
	for (const scope of ['workspace', 'personal'] as const) {
		for (const declared of [false, true]) {
			for (const conversation of [false, true]) {
				const offer = { scope, declared, conversation, personal: scope === 'personal' };
				const choices = [offer].filter(workspaceChoice);
				if (scope === 'personal') expect(choices).toHaveLength(0);
				else if (conversation && !declared) expect(choices).toHaveLength(0);
				else expect(choices).toEqual([offer]);
				const instance = { owner: offer.personal ? 'member' : null, id: 'account', integration: 'service' };
				const channels = conversation ? [{ integration: instance.id }] : [];
				const names = new Set(declared ? [instance.integration] : []);
				expect(workspaceConnection(instance, channels, names)).toBe(choices.length === 1);
			}
		}
	}
});

it('distinguishes services sharing a transport while preserving personal provider names', () => {
	const transport = { driver: 'http' };
	const names = ['mcp', 'inventory', 'dispatch'].map((name) => connectionLabel(name, transport));
	expect(new Set(names).size).toBe(3);
	expect(names[0]).toBe('MCP server');
	expect(connectionLabel('whatsapp')).toBe('WhatsApp');
	expect(connectionLabel('personal_whatsapp', { driver: 'whatsapp', scope: 'personal' })).toBe('WhatsApp');
});
