// How a provider reads for one definition, by `<driver>:<id>`: the ones whose label or setup depends on it. Plain data
// and no driver, so a host whose engine runs apart from its drivers can answer `Provider.describe` beside the engine.
import type { DriverOpen, Provider, SetupDescription, SetupField } from '@norbital-ai/host-api';
import { GITHUB_TOKEN_HINT, github_read_only, http_oauth } from './http.ts';
import { mailbox_description } from './imap-smtp/setup.ts';

type Definition = DriverOpen['definition'];
const credentialFields = (definition: Definition): SetupField[] =>
	Object.entries(definition.credential ?? {}).map(([name, value]) => ({
		name,
		label: value.label ?? name,
		secret: true,
		...(value.optional === true ? { optional: true } : {})
	}));
const httpSetup = (d: Definition): SetupDescription =>
	http_oauth(d) !== undefined
		? {
				kind: 'form',
				steps: [
					{
						text: {
							en: 'Register this redirect URI with the OAuth app, then sign in.',
							zh: '在 OAuth 应用中登记此重定向 URI，然后登录。'
						},
						copy: 'redirect_url'
					}
				]
			}
		: d.credential === undefined
			? { kind: 'none', steps: [], ...(d.webhook === undefined ? {} : { webhook: true }) }
			: {
					kind: 'form',
					steps: [],
					fields: credentialFields(d).map((field) =>
						field.name === github_read_only(d) ? { ...field, hint: GITHUB_TOKEN_HINT } : field
					),
					...(d.webhook === undefined ? {} : { webhook: true })
				};

export const PROVIDER_DESCRIPTIONS = {
	'http:http': ({ definition }) => ({
		label: { en: 'HTTP', zh: 'HTTP' },
		setup: httpSetup(definition)
	}),
	'sqlserver:sqlserver': ({ definition }) => ({
		label: { en: 'SQL Server', zh: 'SQL Server' },
		setup: { kind: 'form', steps: [], fields: credentialFields(definition) }
	}),
	'email:google': mailbox_description('google'),
	'email:imap': mailbox_description('password'),
	'email:microsoft': mailbox_description('microsoft')
} as const satisfies Readonly<Record<string, NonNullable<Provider['describe']>>>;

/** What the provider `id` of `driver` says of a definition; none where its label and setup are the same for each. */
export const provider_description = (driver: string, id: string): Provider['describe'] =>
	new Map<string, NonNullable<Provider['describe']>>(Object.entries(PROVIDER_DESCRIPTIONS)).get(
		`${driver}:${id}`
	);
