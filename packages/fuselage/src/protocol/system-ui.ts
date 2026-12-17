import { Option, Schema, Struct } from 'effect';

/** Keep the tab and its creation picker in sync. Undeclared channels belong to envoys. */
export const workspaceChoice = (definition: {
	readonly scope?: 'workspace' | 'personal';
	readonly personal?: boolean;
	readonly conversation: boolean;
	readonly declared: boolean;
}) =>
	!definition.personal && definition.scope !== 'personal' &&
	(definition.declared || !definition.conversation);

export const envoyPolicyHint = 'No workspace policies exist. Define a workspace policy to limit what the envoy can access.';

/** Shared by discovery and the native client. Opening a form never submits it. */
const standalone = {
	'envoy.create': {
		label: 'New envoy',
		path: '/settings/integrations',
		tab: 'envoys'
	},
	'member.invite': {
		label: 'Invite member',
		path: '/command-center/people',
		tab: 'invitations'
	},
	'api_key.create': {
		label: 'New API key',
		path: '/settings/integrations',
		tab: 'keys'
	}
} as const;
const provider = {
	'integration.create': {
		label: 'Add connection',
		path: '/settings/integrations',
		tab: 'connections'
	}
} as const;
const targeted = {
	'channel.create': {
		label: 'Add channel',
		path: '/settings/integrations',
		tab: 'envoys',
		record: '<envoy id>'
	},
	'integration.manage': {
		label: 'Manage connection',
		path: '/settings/integrations',
		tab: 'envoys',
		record: '<connection id>'
	},
	'member.manage': {
		label: 'Member details',
		path: '/command-center/people',
		tab: 'members',
		record: '<member id>'
	},
	'mcp.configure': {
		label: 'MCP server',
		path: '/settings/integrations',
		tab: 'mcp',
		record: '<MCP name>'
	},
	'secret.set': {
		label: 'Set secret',
		path: '/settings/secrets',
		tab: 'secrets',
		record: '<secret name>'
	},
	'api_key.manage': {
		label: 'API key',
		path: '/settings/integrations',
		tab: 'keys',
		record: '<key id>'
	}
} as const;
export const SYSTEM_UI = { ...standalone, ...provider, ...targeted };
const identifier = Schema.NonEmptyString.check(Schema.isMaxLength(512));
export const SystemUiRequest = Schema.Union([
	Schema.Struct({
		capability: Schema.Literals(Struct.keys(provider)),
		integration: Schema.optionalKey(identifier)
	}),
	Schema.Struct({ capability: Schema.Literals(Struct.keys(standalone)) }),
	Schema.Struct({
		capability: Schema.Literals(Struct.keys(targeted)),
		record: identifier
	})
]);
export type SystemUiRequest = typeof SystemUiRequest.Type;
export type SystemUiIntent = { readonly key: string; readonly request: SystemUiRequest };
const decode = Schema.decodeUnknownOption(SystemUiRequest, { onExcessProperty: 'error' });

export function setupRequest(setup: unknown, record: unknown, integration?: unknown): SystemUiRequest | undefined {
	return Option.getOrUndefined(
		decode({
			capability: setup,
			...(record === undefined ? {} : { record }),
			...(integration === undefined ? {} : { integration })
		})
	);
}

export function systemUiPath(request: SystemUiRequest): string {
	const params = new URLSearchParams({ setup: request.capability });
	if ('record' in request) params.set('record', request.record);
	if ('integration' in request) params.set('integration', request.integration);
	return SYSTEM_UI[request.capability].path + '?' + params.toString();
}

export function systemUiIntent(url: URL): SystemUiIntent | null {
	const capability = url.searchParams.get('setup');
	if (capability === null) return null;
	const record = url.searchParams.get('record');
	const integration = url.searchParams.get('integration');
	const request = setupRequest(capability, record ?? undefined, integration ?? undefined);
	if (request === undefined || SYSTEM_UI[request.capability].path !== url.pathname) return null;
	return {
		key: url.searchParams.get('setupRequest') ?? `${capability}:${record ?? integration ?? ''}`,
		request
	};
}
