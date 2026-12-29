// An example untethered host file: copy it beside a workspace's `src/` as `norbital.host.ts`, and `fuselage dev`
// and `fuselage-server` serve that workspace with it. This one reads its settings from `FUSELAGE_*` variables and composes
// fuselage-server's own adapters through `@norbital-ai/fuselage-server/host`.
// The host file is host code: Fuselage reads none of these variables.
//
// - `FUSELAGE_PUBLIC_URL` (required): the origin, `https://` unless its host is loopback.
// - Exactly one of `FUSELAGE_DATABASE_URL` and `FUSELAGE_PGLITE_DIR`; `FUSELAGE_AUDIT_DIR` (required), a separate durable directory.
// - `FUSELAGE_MASTER_KEY` (required): 32 bytes as 64 hex digits or base64; it seals the tenant's secrets.
// - `FUSELAGE_FILES_PROVIDER` `local` (`FUSELAGE_FILES_ENDPOINT` a directory) or `s3` (`FUSELAGE_FILES_ENDPOINT` the bucket URL,
//   `FUSELAGE_FILES_CREDENTIAL` `<access key id>:<secret>`).
// - `FUSELAGE_TRANSACTIONAL_EMAIL` (required) `resend` (`FUSELAGE_RESEND_API_KEY`, optional `FUSELAGE_RESEND_FROM`) or `log`;
//   `FUSELAGE_TRANSACTIONAL_PHONE` `twilio` (`FUSELAGE_TWILIO_ACC_SID`, `FUSELAGE_TWILIO_AUTH_TOKEN`), `log` or `none` (default).
// - `FUSELAGE_<F>_PROVIDER` / `_ENDPOINT` / `_CREDENTIAL` for `AI_SYS_1` (`openai`, `decisions`), `AI_SYS_2`, `AI_EMBED`
//   (`openai`), `GEO` (`nominatim`), `CONVERT` (`norbital`), `WEB` (`public`) and `SEARCH` (`deepseek`, the agent's
//   and `ctx.ai.sys_2.infer`'s `web_search`), with `FUSELAGE_AI_SYS_1_MODEL`,
//   `FUSELAGE_AI_SYS_2_MODELS` and `FUSELAGE_AI_EMBED_MODELS` (JSON maps). Members pick from what the `AI_SYS_2` endpoint lists;
//   each `FUSELAGE_AI_SYS_2_MODELS` model must be listed with a price, which charges a call the endpoint reports no cost for.
//   Transcription is Norbital Convert's (`CONVERT`).
// - Optional pairs: `FUSELAGE_GOOGLE_OAUTH_CLIENT_ID`/`_SECRET`, `FUSELAGE_GITHUB_OAUTH_CLIENT_ID`/`_SECRET` (a GitHub
//   App, to sign in to GitHub's MCP server), `FUSELAGE_VAPID_PUBLIC_KEY`/`_PRIVATE_KEY`,
//   `FUSELAGE_TURNSTILE_SITE_KEY`/`_SECRET`; `FUSELAGE_APNS_KEYS` (JSON by team id); `FUSELAGE_ENVIRONMENT` (the shell's badge).
// - `FUSELAGE_RENDER` (optional): `chromium` launches headless Chromium for `ctx.convert.record`, a `ws://`/`http://` URL
//   connects to a running one over CDP; unset, record printing is off.
import { Effect, Exit, Layer, ManagedRuntime, Option, Schema, Scope } from 'effect';
import { FetchHttpClient } from 'effect/http';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeServices from '@effect/platform-node/NodeServices';
import type { Facilities, Serving } from '@norbital-ai/host-api';
import { BunSqlDb, PgliteDb, Pristine, tenant_db_port } from '@norbital-ai/host-api/node';
import { host, type HostSettings } from '@norbital-ai/fuselage-server/host';

const env = (name: string): string | undefined => {
	const value = process.env[name]?.trim();
	return value === undefined || value === '' ? undefined : value;
};
const required = (name: string): string => {
	const value = env(name);
	if (value === undefined) throw new Error(`${name} is required`);
	return value;
};
const both = (a: string, b: string): [string, string] | null => {
	const x = env(a),
		y = env(b);
	if ((x === undefined) !== (y === undefined))
		throw new Error(`set both ${a} and ${b}, or neither`);
	return x === undefined || y === undefined ? null : [x, y];
};
const json = <A>(name: string, schema: Schema.Decoder<A>, empty: string): A => {
	const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(env(name) ?? empty);
	if (Option.isNone(decoded)) throw new Error(`${name} does not match its JSON schema`);
	return decoded.value;
};

const master_key = (() => {
	const v = required('FUSELAGE_MASTER_KEY');
	const b = /^[0-9a-f]{64}$/i.test(v) ? Buffer.from(v, 'hex') : Buffer.from(v, 'base64');
	if (b.length !== 32)
		throw new Error('FUSELAGE_MASTER_KEY is not a 32-byte key (64 hex digits or base64)');
	return b;
})();
const public_url = new URL(required('FUSELAGE_PUBLIC_URL'));
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(public_url.hostname);
if (public_url.protocol !== 'https:' && !(public_url.protocol === 'http:' && loopback))
	throw new Error('FUSELAGE_PUBLIC_URL must be https:// unless its host is loopback');

const aiSys1 = (() => {
	const provider = env('FUSELAGE_AI_SYS_1_PROVIDER');
	if (provider === undefined) return undefined;
	if (provider === 'decisions' || provider === 'openai-decisions')
		return {
			provider,
			endpoint: required('FUSELAGE_AI_SYS_1_ENDPOINT'),
			credential: required('FUSELAGE_AI_SYS_1_CREDENTIAL')
		} as const;
	if (provider === 'openai') {
		const credential = env('FUSELAGE_AI_SYS_1_CREDENTIAL');
		return {
			provider,
			endpoint: required('FUSELAGE_AI_SYS_1_ENDPOINT'),
			...(credential === undefined ? {} : { credential })
		} as const;
	}
	throw new Error(
		`FUSELAGE_AI_SYS_1_PROVIDER is openai, decisions or openai-decisions, not '${provider}'`
	);
})();
const openAiProvider = (facility: 'AI_SYS_2' | 'AI_EMBED') => {
	const provider = env(`FUSELAGE_${facility}_PROVIDER`);
	if (provider === undefined) return undefined;
	if (provider !== 'openai')
		throw new Error(`FUSELAGE_${facility}_PROVIDER is openai, not '${provider}'`);
	const credential = env(`FUSELAGE_${facility}_CREDENTIAL`);
	return {
		provider,
		endpoint: required(`FUSELAGE_${facility}_ENDPOINT`),
		...(credential === undefined ? {} : { credential })
	} as const;
};
const aiSys2 = openAiProvider('AI_SYS_2');
const aiEmbed = openAiProvider('AI_EMBED');
if ((aiSys1 === undefined) !== (aiSys2 === undefined))
	throw new Error('set both FUSELAGE_AI_SYS_1_PROVIDER and FUSELAGE_AI_SYS_2_PROVIDER, or neither');
const geo = (() => {
	const provider = env('FUSELAGE_GEO_PROVIDER');
	if (provider === undefined) return undefined;
	if (provider !== 'nominatim')
		throw new Error(`FUSELAGE_GEO_PROVIDER is nominatim, not '${provider}'`);
	return { provider, endpoint: required('FUSELAGE_GEO_ENDPOINT') } as const;
})();
const convert = (() => {
	const provider = env('FUSELAGE_CONVERT_PROVIDER');
	if (provider === undefined) return undefined;
	if (provider !== 'norbital')
		throw new Error(`FUSELAGE_CONVERT_PROVIDER is norbital, not '${provider}'`);
	return {
		provider,
		endpoint: required('FUSELAGE_CONVERT_ENDPOINT'),
		credential: required('FUSELAGE_CONVERT_CREDENTIAL')
	} as const;
})();
const web = (() => {
	const provider = env('FUSELAGE_WEB_PROVIDER');
	if (provider === undefined) return undefined;
	if (provider !== 'public') throw new Error(`FUSELAGE_WEB_PROVIDER is public, not '${provider}'`);
	return { provider } as const;
})();
const search = (() => {
	const provider = env('FUSELAGE_SEARCH_PROVIDER');
	if (provider === undefined) return undefined;
	if (provider !== 'deepseek')
		throw new Error(`FUSELAGE_SEARCH_PROVIDER is deepseek, not '${provider}'`);
	return {
		provider,
		endpoint: required('FUSELAGE_SEARCH_ENDPOINT'),
		credential: required('FUSELAGE_SEARCH_CREDENTIAL')
	} as const;
})();
const providers: HostSettings['providers'] = {
	...(aiSys1 === undefined ? {} : { AI_SYS_1: aiSys1 }),
	...(aiSys2 === undefined ? {} : { AI_SYS_2: aiSys2 }),
	...(aiEmbed === undefined ? {} : { AI_EMBED: aiEmbed }),
	...(geo === undefined ? {} : { GEO: geo }),
	...(convert === undefined ? {} : { CONVERT: convert }),
	...(web === undefined ? {} : { WEB: web }),
	...(search === undefined ? {} : { SEARCH: search })
};

const filesProvider = required('FUSELAGE_FILES_PROVIDER');
const files: HostSettings['files'] =
	filesProvider === 'local'
		? { provider: 'local', root: required('FUSELAGE_FILES_ENDPOINT') }
		: filesProvider === 's3'
			? {
					provider: 's3',
					endpoint: required('FUSELAGE_FILES_ENDPOINT'),
					credential: required('FUSELAGE_FILES_CREDENTIAL')
				}
			: (() => {
					throw new Error(`FUSELAGE_FILES_PROVIDER is local or s3, not '${filesProvider}'`);
				})();

const email = required('FUSELAGE_TRANSACTIONAL_EMAIL'),
	phone = env('FUSELAGE_TRANSACTIONAL_PHONE') ?? 'none';
const transactional: HostSettings['transactional'] = {
	email:
		email === 'log'
			? { provider: 'log' }
			: email === 'resend'
				? {
						provider: 'resend',
						key: required('FUSELAGE_RESEND_API_KEY'),
						from: env('FUSELAGE_RESEND_FROM') ?? `noreply@${public_url.hostname}`
					}
				: (() => {
						throw new Error(`FUSELAGE_TRANSACTIONAL_EMAIL is resend or log, not '${email}'`);
					})(),
	phone:
		phone === 'none'
			? null
			: phone === 'log'
				? { provider: 'log' }
				: phone === 'twilio'
					? {
							provider: 'twilio',
							account_sid: required('FUSELAGE_TWILIO_ACC_SID'),
							auth_token: required('FUSELAGE_TWILIO_AUTH_TOKEN')
						}
					: (() => {
							throw new Error(
								`FUSELAGE_TRANSACTIONAL_PHONE is twilio, log or none, not '${phone}'`
							);
						})()
};

const google = both('FUSELAGE_GOOGLE_OAUTH_CLIENT_ID', 'FUSELAGE_GOOGLE_OAUTH_CLIENT_SECRET');
const github = both('FUSELAGE_GITHUB_OAUTH_CLIENT_ID', 'FUSELAGE_GITHUB_OAUTH_CLIENT_SECRET');
const vapid = both('FUSELAGE_VAPID_PUBLIC_KEY', 'FUSELAGE_VAPID_PRIVATE_KEY');
const turnstile = both('FUSELAGE_TURNSTILE_SITE_KEY', 'FUSELAGE_TURNSTILE_SECRET');
const settings: HostSettings = {
	public_url: public_url.origin,
	audit_dir: required('FUSELAGE_AUDIT_DIR'),
	files,
	master_key,
	google_oauth: google === null ? null : { id: google[0], secret: google[1] },
	...(github === null ? {} : { github_oauth: { id: github[0], secret: github[1] } }),
	transactional,
	providers,
	ai: {
		sys1: env('FUSELAGE_AI_SYS_1_MODEL') ?? null,
		sys2: json(
			'FUSELAGE_AI_SYS_2_MODELS',
			Schema.Record(Schema.String, Schema.NonEmptyString),
			'{}'
		),
		embed: json(
			'FUSELAGE_AI_EMBED_MODELS',
			Schema.Record(
				Schema.String,
				Schema.Union([
					Schema.NonEmptyString,
					Schema.Struct({
						model: Schema.NonEmptyString,
						inputs: Schema.optionalKey(Schema.Number),
						tokens: Schema.optionalKey(Schema.Number)
					})
				])
			),
			'{}'
		)
	},
	vapid: vapid === null ? null : { public_key: vapid[0], private_key: vapid[1] },
	apns: json(
		'FUSELAGE_APNS_KEYS',
		Schema.Record(
			Schema.String,
			Schema.Struct({ key_id: Schema.NonEmptyString, key: Schema.NonEmptyString })
		),
		'{}'
	),
	turnstile: turnstile === null ? null : { site_key: turnstile[0], secret: turnstile[1] },
	environment: env('FUSELAGE_ENVIRONMENT') ?? null,
	render: ((value) => (value === undefined ? null : { cdp: value === 'chromium' ? null : value }))(
		env('FUSELAGE_RENDER')
	)
};

const databaseUrl = env('FUSELAGE_DATABASE_URL'),
	pglite = env('FUSELAGE_PGLITE_DIR');
if ((databaseUrl === undefined) === (pglite === undefined))
	throw new Error('set exactly one of FUSELAGE_DATABASE_URL and FUSELAGE_PGLITE_DIR');
if (databaseUrl !== undefined && !('Bun' in globalThis))
	throw new Error(
		'FUSELAGE_DATABASE_URL in the example host uses Bun.SQL, which requires Bun. ' +
			'On Node/Deno, pass any Postgres RawDb adapter (e.g. pg or postgres.js) to tenant_db_port(rawDb), ' +
			'set FUSELAGE_PGLITE_DIR for embedded PGlite, or run under Bun 1.5+.'
	);

const pool = (url: string) =>
	Effect.acquireRelease(
		Effect.sync(
			() =>
				new Bun.SQL({
					url,
					adapter: 'postgres',
					bigint: true,
					...(new URL(url).searchParams.has('sslmode') ? {} : { tls: true }),
					max: 10
				})
		),
		(client) => Effect.promise(() => client.close())
	);

// the host's resources live until fuselage-server or `fuselage dev` stops and calls `serving.close`
const runtime = ManagedRuntime.make(
	Layer.mergeAll(
		NodeServices.layer,
		NodeCrypto.layerSecureRandom,
		FetchHttpClient.layer,
		Pristine.layer
	)
);
const scope = await runtime.runPromise(Scope.make());
const served = await runtime.runPromise(
	Effect.gen(function* () {
		const database =
			pglite === undefined
				? BunSqlDb.make(yield* pool(required('FUSELAGE_DATABASE_URL')))
				: PgliteDb.make(yield* PgliteDb.open(pglite));
		return yield* host(settings, tenant_db_port(database), {
			...(pglite === undefined ? {} : { pglite }),
			log: (line) => console.log(`[host] ${line}`)
		});
	}).pipe(Scope.provide(scope))
);

export default served.facilities satisfies Facilities;
export const serving: Serving = {
	...served.serving,
	close: () => runtime.runPromise(Scope.close(scope, Exit.void)).then(() => runtime.dispose())
};
