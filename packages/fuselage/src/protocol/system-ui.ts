import { Option, Schema } from 'effect';

/** Shared by discovery and the native client. Opening a form never submits it. */
export const SYSTEM_UI = {
	'channel.create': {
		label: 'Add channel',
		path: '/settings/integrations',
		tab: 'envoys',
		followUp: 'native channel picker for an envoy'
	},
	'envoy.create': {
		label: 'New envoy',
		path: '/settings/integrations',
		tab: 'envoys',
		followUp: 'native envoy form'
	},
	'integration.create': {
		label: 'Add connection',
		path: '/settings/integrations',
		tab: 'connections',
		followUp: 'native connection form, then provider pairing'
	},
	'integration.manage': {
		label: 'Manage connection',
		path: '/settings/integrations',
		tab: 'envoys',
		followUp: 'native connection setup, pairing or configuration'
	},
	'member.invite': {
		label: 'Invite member',
		path: '/command-center/people',
		tab: 'invitations',
		followUp: 'native invitation form'
	},
	'member.manage': {
		label: 'Member details',
		path: '/command-center/people',
		tab: 'members',
		followUp: 'native member details and access controls'
	},
	'mcp.configure': {
		label: 'MCP server',
		path: '/settings/integrations',
		tab: 'mcp',
		followUp: 'declared MCP settings and linked secret entry'
	},
	'secret.set': {
		label: 'Set secret',
		path: '/settings/secrets',
		tab: 'secrets',
		followUp: 'native write-only secret form'
	},
	'api_key.create': {
		label: 'New API key',
		path: '/settings/integrations',
		tab: 'keys',
		followUp: 'native key form; the issued key is shown only to the person'
	},
	'api_key.manage': {
		label: 'API key',
		path: '/settings/integrations',
		tab: 'keys',
		followUp: 'native key details, rotate or revoke'
	}
} as const;
export const SystemUiRequest = Schema.Union([
	Schema.Struct({
		capability: Schema.Literals([
			'envoy.create',
			'integration.create',
			'member.invite',
			'api_key.create'
		])
	}),
	Schema.Struct({
		capability: Schema.Literals([
			'channel.create',
			'integration.manage',
			'member.manage',
			'mcp.configure',
			'secret.set',
			'api_key.manage'
		]),
		record: Schema.NonEmptyString.check(Schema.isMaxLength(512))
	})
]);
export type SystemUiRequest = typeof SystemUiRequest.Type;
export type SystemUiIntent = { readonly key: string; readonly request: SystemUiRequest };
const decode = Schema.decodeUnknownOption(SystemUiRequest, { onExcessProperty: 'error' });

export function setupRequest(setup: unknown, record: unknown): SystemUiRequest | undefined {
	return Option.getOrUndefined(
		decode({ capability: setup, ...(record === undefined ? {} : { record }) })
	);
}

export function systemUiPath(request: SystemUiRequest): string {
	const params = new URLSearchParams({ setup: request.capability });
	if ('record' in request) params.set('record', request.record);
	return SYSTEM_UI[request.capability].path + '?' + params.toString();
}

export function systemUiIntent(url: URL): SystemUiIntent | null {
	const capability = url.searchParams.get('setup');
	if (capability === null) return null;
	const record = url.searchParams.get('record');
	const request = setupRequest(capability, record ?? undefined);
	if (request === undefined || SYSTEM_UI[request.capability].path !== url.pathname) return null;
	return {
		key: url.searchParams.get('setupRequest') ?? `${capability}:${record ?? ''}`,
		request
	};
}
