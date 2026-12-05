import { Option, Schema } from 'effect';

/** Shared by discovery and the native client. Opening a form never submits it. */
export const SYSTEM_UI = {
	'envoy.create': { path: '/settings/integrations', tab: 'envoys', followUp: 'native envoy form' },
	'integration.create': { path: '/settings/integrations', tab: 'connections', followUp: 'native connection form, then provider pairing' },
	'integration.manage': {
		path: '/settings/integrations',
		tab: 'envoys',
		followUp: 'native connection setup, pairing or configuration'
	},
	'member.invite': {
		path: '/command-center/people',
		tab: 'invitations',
		followUp: 'native invitation form'
	},
	'member.manage': {
		path: '/command-center/people',
		tab: 'members',
		followUp: 'native member details and access controls'
	},
	'mcp.configure': {
		path: '/settings/integrations',
		tab: 'mcp',
		followUp: 'declared MCP settings and linked secret entry'
	},
	'secret.set': {
		path: '/settings/secrets',
		tab: 'secrets',
		followUp: 'native write-only secret form'
	},
	'api_key.create': {
		path: '/settings/integrations',
		tab: 'keys',
		followUp: 'native key form; the issued key is shown only to the person'
	},
	'api_key.manage': {
		path: '/settings/integrations',
		tab: 'keys',
		followUp: 'native key details, rotate or revoke'
	}
} as const;
export const SystemUiRequest = Schema.Union([
	Schema.Struct({
		capability: Schema.Literals(['envoy.create', 'integration.create', 'member.invite', 'api_key.create'])
	}),
	Schema.Struct({
		capability: Schema.Literals([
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

export function systemUiIntent(url: URL): SystemUiIntent | null {
	const capability = url.searchParams.get('setup');
	if (capability === null) return null;
	const record = url.searchParams.get('record');
	const request = decode({ capability, ...(record === null ? {} : { record }) });
	if (Option.isNone(request) || SYSTEM_UI[request.value.capability].path !== url.pathname)
		return null;
	return {
		key: url.searchParams.get('setupRequest') ?? `${capability}:${record ?? ''}`,
		request: request.value
	};
}
