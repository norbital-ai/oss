// An integration instance's setup UI. Its holder reads the host, holds the stream and sends the verbs; every
// provider is drawn from the data the host publishes: the provider's `SetupDescription` while it is being set up, its
// `about` facts once it is connected. Fuselage names no provider, so there is no provider's component here; a
// definition's own files (`IntegrationUi`) draw in their place when the workspace has them.
import { Effect, Schema } from 'effect';
import { humanise_word } from '../i18n.ts';
import { ActRefused } from '../../decl/errors.ts';
import type { ActOutcome } from '../../engine/contracts.ts';
import type { Component } from 'svelte';
import type { UiContext } from '@norbital-ai/ui';
import type { ShellFuselage } from '../runtime.ts';
import type { Json } from '../../decl/values.ts';
import type {
	ImportStartInput,
	InstanceStatus,
	LocalText,
	ProviderChoice
} from '@norbital-ai/host-api';
import type { ConnectionState } from '../../decl/runtime/connection.ts';
import { local_text } from '../../protocol/instance-status.ts';

/** What an instance's setup view is given (a definition's `+integration.svelte` too): the host is reached through the verbs. */
export type IntegrationSetupProps = {
	instance: string;
	/** The last status the host published; `null` while the first read is in flight. */
	status: InstanceStatus | null;
	/** Pairs with whatever the provider's setup collects; the host refuses a malformed body. */
	pair: (input?: Json) => Effect.Effect<void>;
	/** Changes the import boundary without replacing the account's credentials. */
	import_start: (input: ImportStartInput) => Effect.Effect<boolean>;
	/** Unpairs: the credentials are destroyed and the provider forgets this host. */
	unpair: () => Effect.Effect<void>;
	/** Tests the connected instance (`status.test` says whether a message goes out, and where to). */
	test: (to?: string) => Effect.Effect<void>;
	/** A pairing this page is waiting on: the provider may not take two, so its own button disables on this. */
	busy: boolean;
	/** The host's refusal, verbatim — a provider names what is wrong, and replacing that throws it away. */
	error: string | null;
	/** The page's translator. */
	t: (key: string) => string;
	/** The viewer's locale: a provider's own text (`LocalText`) is picked by it. */
	locale?: string | undefined;
};

/** What a connection's card hands its details: the live setup, and the acts that end the connection where the viewer may. */
export type ConnectionDetailsProps = {
	readonly source: IntegrationSetupProps;
	readonly disconnect?: () => void;
	readonly uninstall?: () => void;
};

/** A provider's text in the viewer's locale; a plain string goes through the page's translator like any shell key. */
export const sayOf =
	(t: (key: string) => string, locale: string | undefined) =>
	(x: LocalText): string =>
		typeof x === 'string' ? t(x) : local_text(x, locale ?? 'en');

/**
 * What a definition's `create` export is given under New connection, in place of the generic name and configuration
 * form: it names the account, collects its configuration and makes the `sys_integration` row; the connection's sheet
 * then opens on it and `default` pairs it.
 */
type IntegrationCreateProps = {
	integration: string;
	/** Makes the connection; a refusal arrives as `error`, so it never fails. */
	create: (input: { name: string; configuration?: Json }) => Effect.Effect<void>;
	busy: boolean;
	error: string | null;
	t: (key: string) => string;
	locale?: string | undefined;
};

/** A page's `ctx`, as far as connections read it; a definition's own component receives the whole of it. */
export type ConnectionContext = UiContext &
	Pick<
		ShellFuselage,
		| 'actor'
		| 'locale'
		| 'catalog'
		| 't'
		| 'integration'
		| 'integration_offers'
		| 'integration_ui'
		| 'integration_sync_health'
		| 'logs'
		| 'personal_connections'
	>;
/** What a definition's `+settings.svelte` is given: the connection's configuration, edited in place of the generated fields. */
export type IntegrationSettingsProps = {
	ctx: ConnectionContext;
	/** The connection; `null` while it is being made. */
	connection: string | null;
	value: { readonly [field: string]: Json };
	/** Takes the whole next configuration; the page's own Save writes it. */
	on_change: (next: { readonly [field: string]: Json }) => void;
	disabled: boolean;
};
/** What a definition's `+<name>.view.svelte` is given: a tab of its own on each of its connections, titled by the message `integrations.<integration>.views.<name>`. */
export type IntegrationViewProps = { ctx: ConnectionContext; connection: string };
/**
 * What a definition draws of its own, each part loaded when it first shows: its pairing (`+integration.svelte`, with an
 * optional `create` step), its settings (`+settings.svelte`) and its tabs (`+<name>.view.svelte`). Whatever it leaves
 * out is Fuselage's.
 */
export type IntegrationUi = {
	readonly setup?: () => Promise<{
		default: Component<IntegrationSetupProps>;
		create?: Component<IntegrationCreateProps>;
	}>;
	readonly settings?: () => Promise<{ default: Component<IntegrationSettingsProps> }>;
	readonly views?: {
		readonly [name: string]: () => Promise<{ default: Component<IntegrationViewProps> }>;
	};
};

export { workspaceChoice } from '../../protocol/system-ui.ts';

/**
 * What a workspace's connection carries, and so which tab of Settings → Connections holds it: a channel carries
 * messages, an integration is another system the workspace's own source declares, an MCP server gives Norbius tools.
 */
export const CONNECTION_KINDS = ['channel', 'integration', 'mcp'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
export const connectionKind = (
	definition: { readonly driver: string; readonly conversation: boolean } | undefined
): ConnectionKind =>
	definition?.driver === 'mcp'
		? 'mcp'
		: definition?.conversation === true
			? 'channel'
			: 'integration';

/** Every workspace-owned account (`owner === null`) appears in `/workspace/connection/*`. */
export const workspaceConnection = (instance: { readonly owner: string | null }): boolean =>
	instance.owner === null;

/** Strict prerequisite for binding an envoy: workspace-owned conversation channel that is active and connected. */
export const isHealthyChannel = (
	instance: {
		readonly owner: string | null;
		readonly active: boolean;
		readonly state: ConnectionState;
	},
	definition: { readonly conversation: boolean } | undefined
): boolean =>
	instance.owner === null &&
	definition?.conversation === true &&
	instance.active === true &&
	instance.state === 'connected';

/**
 * The OAuth sign-in window, opened by the click that starts a pairing (a popup opened later, once the provider has
 * published its URL, is blocked) and sent to the provider's sign-in when it arrives.
 */
let signInWindow: Window | null = null;
export const reserveSignIn = (): void => {
	signInWindow = window.open('', 'fuselage-oauth', 'popup,width=520,height=720');
};
/** Only HTTPS URLs (or loopback HTTP for local development) may be opened for OAuth sign-in. */
export const isSafeOAuthUrl = (raw: string): boolean => {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol === 'https:') return true;
		if (parsed.protocol !== 'http:') return false;
		const host = parsed.hostname.toLowerCase();
		return (
			host === 'localhost' ||
			host === '127.0.0.1' ||
			host === '::1' ||
			host === '[::1]' ||
			host.endsWith('.localhost')
		);
	} catch {
		return false;
	}
};
/** Sends the reserved window to `url`; `false` when none is open (the page offers its own sign-in button). */
export const signInTo = (url: string): boolean => {
	const w = signInWindow;
	signInWindow = null;
	if (!isSafeOAuthUrl(url)) {
		if (w !== null && !w.closed) w.close();
		return false;
	}
	if (w === null || w.closed) return false;
	w.location.href = url;
	return true;
};
/** A pairing that failed before its sign-in: the reserved window closes. */
export const releaseSignIn = (): void => {
	signInWindow?.close();
	signInWindow = null;
};

/** The instance a `sys_integration.create` made, or its refusal (`otherwise` when it did not commit for another reason). */
export const instanceMade = (
	outcome: ActOutcome,
	otherwise: string
): Effect.Effect<string, ActRefused> => {
	const row =
		outcome.kind === 'committed'
			? outcome.records.find((r) => r.model === 'sys_integration')
			: undefined;
	return row === undefined
		? Effect.fail(
				new ActRefused({
					code: 'refused',
					message: outcome.kind === 'refused' ? outcome.message : otherwise
				})
			)
		: Effect.succeed(row.id);
};

/** The host's `about` as an object; anything else publishes no facts. */
export const aboutOf = (c: InstanceStatus | null): { readonly [k: string]: Json } => {
	const about = c?.about;
	return Schema.is(Schema.Record(Schema.String, Schema.Json))(about) ? about : {};
};
/** The provider the instance runs on: the host's active one, else the only one it offers. */
export const providerOf = (c: InstanceStatus | null): ProviderChoice | undefined =>
	c?.providers?.find((p) => p.id === c.provider) ??
	(c?.providers?.length === 1 ? c.providers[0] : undefined);

/** Drivers in their brands' own casing. */
const BRANDS: { readonly [driver: string]: string } = {
	whatsapp: 'WhatsApp',
	wechat: 'WeChat',
	chat: 'Chat',
	telegram: 'Telegram',
	slack: 'Slack',
	discord: 'Discord',
	email: 'Email',
	http: 'HTTP',
	sqlserver: 'SQL Server',
	calendar: 'Calendar',
	mcp: 'MCP server'
};
const DRIVER_ICONS: { readonly [driver: string]: string } = {
	whatsapp: 'simple-icons:whatsapp',
	wechat: 'simple-icons:wechat',
	chat: 'lucide:message-square',
	telegram: 'simple-icons:telegram',
	slack: 'simple-icons:slack',
	discord: 'simple-icons:discord',
	email: 'lucide:mail',
	calendar: 'lucide:calendar',
	http: 'lucide:globe',
	sqlserver: 'lucide:database',
	mcp: 'lucide:plug-zap'
};
/** A driver as its brand's name (`whatsapp` → `WhatsApp`), localized when `t` is given. */
export const driverLabel = (driver: string, t: (key: string) => string = (key) => key): string =>
	t(BRANDS[driver] ?? driver.replace(/^\w/, (x) => x.toUpperCase()));
/** Show an account's service name even when several services share a transport. */
export const connectionLabel = (
	name: string,
	offer?: {
		readonly driver: string;
		readonly custom?: boolean;
		readonly scope?: 'personal' | 'workspace';
	},
	t: (key: string) => string = (key) => key
) => {
	if (offer?.custom) return t(humanise_word(name));
	return offer?.scope === 'personal'
		? driverLabel(offer.driver, t)
		: t(BRANDS[name] ?? humanise_word(name));
};
/** A sensible default Iconify mark for a driver when no provider icon is supplied. */
export const driverIcon = (driver: string): string => DRIVER_ICONS[driver] ?? 'lucide:plug';

/** The state line every instance shows, so two providers never word the same state differently. */
export const statusLabel = (c: InstanceStatus | null, t: (key: string) => string): string => {
	if (c === null) return t('Asking the host…');
	switch (c.state) {
		case 'connected':
			return c.account === undefined || c.account === null || c.account === ''
				? t('Connected')
				: t('Connected as {as}').replace('{as}', c.account);
		case 'pairing':
			return t('Pairing');
		// a retry is progress. Reading one as a failure is what sends an operator hunting a fault that is not there.
		case 'reconnecting':
			return t('Reconnecting');
		case 'connecting':
			return t('Connecting');
		case 'error':
			return t('Needs attention');
		case 'unpaired':
			return c.stored ? t('Paired, not connected') : t('Not paired');
	}
};
