// `@norbital-ai/providers`: Fuselage's built-in integration drivers. Fuselage and workspaces name only drivers; a host
// (providers' `drivers()`, which every host uses) registers these. Facility adapters belong to the host that writes them.
import type { ProviderDef } from './abi.ts';
export { to_drivers } from './abi.ts';
import { baileys, baileysCode } from './baileys/index.ts';
import { twilioWhatsapp } from './twilio/whatsapp.ts';
import { telegram } from './telegram/index.ts';
import { slack } from './slack/index.ts';
import { discord } from './discord/index.ts';
import { wechat } from './wechat/index.ts';
import { mailbox } from './imap-smtp/index.ts';
import { googleCalendar } from './google-calendar/index.ts';
import { chatProviders } from './chat/index.ts';
import { mcp } from './mcp/index.ts';

/** Every conversation, calendar and MCP provider; each instance still pairs with its own account. OAuth apps come from the workspace's secrets. */
export function default_providers(): readonly ProviderDef[] {
	return [
		baileys(),
		baileysCode(),
		twilioWhatsapp(),
		telegram(),
		slack(),
		discord(),
		wechat(),
		...mailbox(),
		googleCalendar(),
		mcp(),
		...chatProviders()
	];
}
export { ProviderRefused, ProviderUnavailable } from './errors.ts';
// a host's own HTTP adapters answer and fail as these drivers do
export { decodeMessage, Email, invalid, providerJson, strings, Text } from './transport.ts';
export { twilio, type TwilioAccount } from './twilio/client.ts';
// the shared OAuth grant (PKCE S256, a `state` that lives `STATE_MS`) a host's own oauth driver signs in with (the shared `http` driver)
export {
	attempt,
	authorizeUrl,
	connectionReturnPath,
	grant,
	signInPage,
	STATE_MS,
	type OAuthApp,
	type SignInReturnPath
} from './oauth.ts';
export { same, field, hostCall, withFetch } from './util.ts';
// what a host serves of our MCP client
export { MCP_CLIENT_METADATA_PATH, mcp_client_document } from './mcp/client.ts';
