import { Option, Schema, Struct } from 'effect';

/** Every workspace-scoped integration, channel, or MCP server may be added directly under `/workspace/connection/*`. */
export const workspaceChoice = (definition: {
	readonly scope?: 'workspace' | 'personal';
	readonly personal?: boolean;
}) => !definition.personal && definition.scope !== 'personal';

export const envoyPolicyHint =
	'No workspace policies exist. Define a workspace policy to limit what the envoy can access.';

/** Shared by discovery and the native client. Opening a form never submits it. */
const standalone = {
	'envoy.create': {
		label: 'New envoy',
		path: '/workspace/connection/envoys'
	},
	'member.invite': {
		label: 'Invite member',
		path: '/workspace/command-center/people/invitations'
	},
	'api_key.create': {
		label: 'New API key',
		path: '/workspace/connection/api-keys'
	}
} as const;
const provider = {
	'integration.create': {
		label: 'Add connection',
		path: '/workspace/connection/integrations'
	}
} as const;
const targeted = {
	'integration.manage': {
		label: 'Manage connection',
		path: '/workspace/connection/integrations',
		record: '<connection id>'
	},
	'member.manage': {
		label: 'Member details',
		path: '/workspace/command-center/people/members',
		record: '<member id>'
	},
	'secret.set': {
		label: 'Set secret',
		path: '/workspace/secrets',
		record: '<secret name>'
	},
	'api_key.manage': {
		label: 'API key',
		path: '/workspace/connection/api-keys',
		record: '<key id>'
	}
} as const;
export const SYSTEM_UI = { ...standalone, ...provider, ...targeted };

const CONNECTION_PATHS = new Set([
	'/workspace/connection/integrations',
	'/workspace/connection/channels',
	'/workspace/connection/mcp'
]);

const matchesCapabilityPath = (capability: keyof typeof SYSTEM_UI, pathname: string): boolean => {
	if (capability === 'integration.create' || capability === 'integration.manage') {
		return CONNECTION_PATHS.has(pathname);
	}
	return SYSTEM_UI[capability].path === pathname;
};

const identifier = Schema.NonEmptyString.check(Schema.isMaxLength(512));
/**
 * What the person already said of a new connection, so its form opens holding it: a name and its plain settings (an
 * address). Never a credential: the person types those into the form themselves.
 */
const Filled = Schema.Struct({
	name: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(120))),
	configuration: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
});
/** A link carries them, so together they stay small. */
const FILLED_MAX = 2000;
const filledJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(Filled.fields.configuration.schema)
);
export const SystemUiRequest = Schema.Union([
	Schema.Struct({
		capability: Schema.Literals(Struct.keys(provider)),
		integration: Schema.optionalKey(identifier),
		...Filled.fields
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

export function setupRequest(
	setup: unknown,
	record: unknown,
	integration?: unknown,
	filled: { readonly name?: unknown; readonly configuration?: unknown } = {}
): SystemUiRequest | undefined {
	const { name, configuration } = filled;
	if (configuration !== undefined && JSON.stringify(configuration).length > FILLED_MAX)
		return undefined;
	return Option.getOrUndefined(
		decode({
			capability: setup,
			...(record === undefined ? {} : { record }),
			...(integration === undefined ? {} : { integration }),
			...(name === undefined ? {} : { name }),
			...(configuration === undefined ? {} : { configuration })
		})
	);
}

const CHANNEL_INTEGRATIONS = new Set([
	'email',
	'whatsapp',
	'telegram',
	'slack',
	'discord',
	'wechat',
	'chat'
]);

export function systemUiPath(request: SystemUiRequest): string {
	const params = new URLSearchParams({ setup: request.capability });
	if ('record' in request) params.set('record', request.record);
	if ('integration' in request) params.set('integration', request.integration);
	if ('name' in request && request.name !== undefined) params.set('name', request.name);
	if ('configuration' in request && request.configuration !== undefined)
		params.set('configuration', JSON.stringify(request.configuration));
	const base =
		request.capability === 'integration.create' && request.integration !== undefined
			? request.integration === 'mcp'
				? '/workspace/connection/mcp'
				: CHANNEL_INTEGRATIONS.has(request.integration)
					? '/workspace/connection/channels'
					: SYSTEM_UI[request.capability].path
			: SYSTEM_UI[request.capability].path;
	return base + '?' + params.toString();
}

export function systemUiIntent(url: URL): SystemUiIntent | null {
	const capability = url.searchParams.get('setup');
	if (capability === null) return null;
	const record = url.searchParams.get('record');
	const integration = url.searchParams.get('integration');
	const name = url.searchParams.get('name');
	const configuration = url.searchParams.get('configuration');
	const request = setupRequest(capability, record ?? undefined, integration ?? undefined, {
		...(name === null ? {} : { name }),
		...(configuration === null
			? {}
			: // what does not read as settings fits no form: the link then opens nothing
				{ configuration: Option.getOrNull(filledJson(configuration)) })
	});
	if (request === undefined || !matchesCapabilityPath(request.capability, url.pathname))
		return null;
	return {
		key: url.searchParams.get('setupRequest') ?? `${capability}:${record ?? integration ?? ''}`,
		request
	};
}
