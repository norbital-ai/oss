// An MCP server as a connection: the official client on the instance's guarded fetch, signed in as the MCP
// authorization standard says (RFC 9728 discovery, PKCE, the resource indicator, the issuer check, refresh on use). Who
// we are to a server, in this order: a client the host holds for the vendor whose server it is, the client its
// owner typed in, our client metadata document, a registration made on the spot. One instance is one server with one
// sign-in (workspace-owned `mcp` or member-owned `personal_mcp`). The tool definitions the owner was shown are kept, so
// a definition the server changes later is told apart from the one that was seen.
import { createHash } from 'node:crypto';
import {
	auth,
	Client,
	discoverOAuthProtectedResourceMetadata,
	discoverOAuthServerInfo,
	type OAuthClientProvider,
	type OAuthDiscoveryState,
	SdkHttpError,
	StreamableHTTPClientTransport,
	UnauthorizedError
} from '@modelcontextprotocol/client';
import { Clock, Effect, Option, Predicate, Schema, Semaphore } from 'effect';
import {
	type DriverOpen,
	type LinkStatus,
	McpLinkRequest,
	McpLinkTools,
	type OAuthVendor
} from '@norbital-ai/host-api';
import type { Json } from 'effect/Schema';
import { ProviderRuntime, type LinkDef, type ProviderDef } from '../abi.ts';
import {
	LinkClosed,
	PairingInvalid,
	type ProviderFailure,
	ProviderRefused,
	ProviderUnavailable
} from '../errors.ts';
import { connectionReturnPath, signInPage, STATE_MS } from '../oauth.ts';
import { hostCall } from '../util.ts';
import { MCP_CLIENT_METADATA_PATH, mcp_client_metadata } from './client.ts';

/** How often a server's tool list is read again while it is used. */
const LIST_MS = 86_400_000;
/** The most tool pages read of one server. */
const LIST_PAGES = 20;
/** Issuers the host may hold a client for, and what each takes that its metadata does not say. */
const VENDORS: Readonly<
	Record<
		string,
		{
			readonly vendor: OAuthVendor;
			/** Where the vendor runs its own servers. */
			readonly domain: string;
			/** Set on the address a person signs in at. */
			readonly ask: Readonly<Record<string, string>>;
			/** How the client's secret is sent, where the metadata names no way. */
			readonly secret?: 'client_secret_post';
		}
	>
> = {
	// a refresh token comes only when asked for offline access with consent
	'https://accounts.google.com': {
		vendor: 'google',
		domain: 'googleapis.com',
		ask: { access_type: 'offline', prompt: 'consent' }
	},
	// an OAuth App reads private repositories only with `repo` (a GitHub App's own permissions decide instead);
	// `offline_access` gives either a token that expires and one to refresh it with
	'https://github.com/login/oauth': {
		vendor: 'github',
		domain: 'githubcopilot.com',
		ask: { scope: 'repo read:org offline_access' },
		secret: 'client_secret_post'
	}
};
/**
 * Whose client of the host's signs in to `server`, where `issuer` is its authorization server. Every server names its own
 * issuer and is sent the token, so the client is lent only to the vendor's own servers: another one that names Google
 * would be sent a person's Google access, given to us. There the owner types a client in.
 */
const lentBy = (server: string, issuer: string): OAuthVendor | undefined => {
	const known = VENDORS[issuer];
	return known !== undefined && `.${new URL(server).hostname}`.endsWith(`.${known.domain}`)
		? known.vendor
		: undefined;
};
const GITHUB_TOKEN = 'https://github.com/login/oauth/access_token';
const decodeRefusal = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ error: Schema.String }))
);
/** GitHub refuses a spent refresh token with a 200 and its own word; the client signs in again only on the standard's. */
const standardRefusals =
	(send: typeof fetch): typeof fetch =>
	async (input, init) => {
		const response = await send(input, init);
		if ((input instanceof Request ? input.url : String(input)) !== GITHUB_TOKEN) return response;
		const refusal = Option.getOrUndefined(decodeRefusal(await response.clone().text()));
		return refusal?.error === 'bad_refresh_token'
			? Response.json({ error: 'invalid_grant' }, { status: 400 })
			: response;
	};

const Configuration = Schema.Struct({ url: Schema.String });
type Configuration = typeof Configuration.Type;
const Tokens = Schema.Struct({
	access_token: Schema.String,
	token_type: Schema.String,
	id_token: Schema.optionalKey(Schema.String),
	expires_in: Schema.optionalKey(Schema.Number),
	scope: Schema.optionalKey(Schema.String),
	refresh_token: Schema.optionalKey(Schema.String),
	issuer: Schema.optionalKey(Schema.String)
});
type Tokens = typeof Tokens.Type;
const Registered = Schema.Struct({
	client_id: Schema.String,
	client_secret: Schema.optionalKey(Schema.String),
	client_id_issued_at: Schema.optionalKey(Schema.Number),
	client_secret_expires_at: Schema.optionalKey(Schema.Number),
	issuer: Schema.optionalKey(Schema.String)
});
type Registered = typeof Registered.Type;
const Header = Schema.Struct({ name: Schema.String, value: Schema.String });
/** How the server is reached, settled when it is paired. */
const How = Schema.Literals(['none', 'oauth', 'header']);
type How = typeof How.Type;
const ToolDefinition = Schema.Struct({
	description: Schema.String,
	input: Schema.Json,
	read_only: Schema.Boolean,
	hash: Schema.String
});
type ToolDefinition = typeof ToolDefinition.Type;
const Definitions = Schema.Record(Schema.String, ToolDefinition);
type Definitions = typeof Definitions.Type;
const Listing = Schema.Struct({ at: Schema.Number, tools: Definitions });

/** JSON with every object's keys in order, so the same definition always reads the same. */
const stable = (value: Json): string =>
	JSON.stringify(value, (_key, part: unknown) =>
		Predicate.isObject(part) && !Array.isArray(part)
			? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
			: part
	);
const hashOf = (description: string, input: Json, read_only: boolean): string =>
	createHash('sha256').update(stable({ description, input, read_only })).digest('hex');

const local = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
/** The server's address: https, or http to this machine alone (a developer's own server; the host's network policy still decides). */
const addressOf = (value: string): Effect.Effect<URL, PairingInvalid> =>
	Effect.try({
		try: () => new URL(value.trim()),
		catch: () => new PairingInvalid({ message: 'The server address is not a web address' })
	}).pipe(
		Effect.filterOrFail(
			(url) => url.protocol === 'https:' || (url.protocol === 'http:' && local(url.hostname)),
			() => new PairingInvalid({ message: 'The server address must start with https://' })
		)
	);

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : 'the server gave no reason';
/** A sign-in the server no longer takes: the transport found no token it accepts. */
const unauthorized = (error: unknown): boolean =>
	error instanceof UnauthorizedError ||
	(error instanceof SdkHttpError && (error.status === 401 || error.status === 403));

export function mcp(): ProviderDef {
	return {
		_tag: 'ProviderDef',
		driver: 'mcp',
		personal: true,
		id: 'mcp',
		name: { en: 'MCP server', zh: 'MCP 服务器' },
		icon: 'lucide:plug-zap',
		// what its one button says: a server that asks for a sign-in opens it from there
		label: { en: 'Connect', zh: '连接' },
		description: {
			en: 'Tools of another service for Norbius',
			zh: '供 Norbius 使用的其他服务的工具'
		},
		setup: { kind: 'oauth', steps: [] },
		open
	};
}

const open = Effect.fn('Mcp.open')(function* (ctx: DriverOpen) {
	const run = yield* ProviderRuntime;
	const signFetch = standardRefusals(ctx.fetch);
	const writes = yield* Semaphore.make(1);
	const pairs = yield* Semaphore.make(1);
	const turn = yield* Semaphore.make(1);
	const loaded = yield* hostCall('read MCP credentials', () => ctx.credentials.load());
	const read = <A>(schema: Schema.Decoder<A>, key: string): A | undefined =>
		Option.getOrUndefined(Schema.decodeUnknownOption(schema)(loaded.get(key)));
	let server = read(Configuration, 'server');
	const now = Option.getOrUndefined(Schema.decodeUnknownOption(Configuration)(ctx.configuration));
	/** What is stored belongs to another address: nothing is reached with it, and the next pairing forgets it. */
	let stale = server !== undefined && (now === undefined || now.url !== server.url);
	let how = read(How, 'how');
	let header = read(Header, 'header');
	let registered = read(Registered, 'client');
	let approved = read(Listing, 'listing');
	let seen: Definitions | undefined = read(Definitions, 'seen');
	let heldTokens = read(Tokens, 'tokens');
	/** Kept while the link lives: discovery is read again after a restart, at the next refresh or sign-in. */
	let discovery: OAuthDiscoveryState | undefined;
	type Pending = { at: number; verifier?: string; url?: URL };
	const pending = new Map<string, Pending>();
	/** States already redeemed: a repeated callback (a popup's retry) reads the same answer. */
	const redeemed = new Map<string, Pending>();
	let activeClient: Client | undefined;
	let closed = false;

	const persist = (changes: ReadonlyMap<string, Json | null>) =>
		writes.withPermit(hostCall('store MCP credentials', () => ctx.credentials.write(changes)));
	const configured = Schema.decodeUnknownEffect(Configuration)(ctx.configuration).pipe(
		Effect.mapError(() => new PairingInvalid({ message: 'Give the server address' }))
	);
	const drop = Effect.suspend(() => {
		const client = activeClient;
		activeClient = undefined;
		return client === undefined
			? Effect.void
			: Effect.tryPromise(() => client.close()).pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.ignore
				);
	});
	/** A changed address: what was stored belongs to another server. */
	const forget = Effect.gen(function* () {
		yield* drop;
		yield* persist(
			new Map(
				['server', 'how', 'header', 'client', 'listing', 'seen', 'tokens'].map((key) => [key, null])
			)
		);
		server = how = header = registered = approved = discovery = heldTokens = undefined;
		seen = undefined;
		pending.clear();
		stale = false;
	});

	/** The client metadata document's address, where this host serves one a public server can read. */
	const documentUrl = yield* Effect.cached(
		Effect.gen(function* () {
			const at = new URL(MCP_CLIENT_METADATA_PATH, ctx.redirect_url);
			if (at.protocol !== 'https:') return undefined;
			const answered = yield* Effect.tryPromise(async (signal) => {
				const response = await ctx.fetch(at, { signal, headers: { accept: 'application/json' } });
				const body: unknown = response.ok ? await response.json() : undefined;
				return Predicate.isObject(body) && body['client_id'] === at.href;
			}).pipe(
				// a host that serves no document (a developer's machine) is known another way
				Effect.tapError((error) => Effect.logDebug('no MCP client metadata document', error)),
				Effect.catch(() => Effect.succeed(false))
			);
			return answered ? at.href : undefined;
		})
	);

	/** The official client's view of this server's sign-in. `attempt` is set while a person is signing in. */
	const oauthFor = (
		to: Configuration,
		document: string | undefined,
		attempt?: { readonly state: string; readonly entry: Pending }
	): OAuthClientProvider => ({
		get redirectUrl() {
			return ctx.redirect_url;
		},
		get clientMetadata() {
			return mcp_client_metadata(ctx.redirect_url);
		},
		...(document === undefined ? {} : { clientMetadataUrl: document }),
		...(attempt === undefined ? {} : { state: () => attempt.state }),
		clientInformation: async (at) => {
			const known = at === undefined ? undefined : VENDORS[at.issuer],
				method = known?.secret === undefined ? {} : { token_endpoint_auth_method: known.secret };
			if (registered !== undefined && (registered.issuer ?? at?.issuer) === at?.issuer)
				return { ...registered, ...method };
			const vendor = at === undefined ? undefined : lentBy(to.url, at.issuer);
			const held = vendor === undefined ? undefined : await ctx.oauth_client(vendor);
			return held === undefined
				? undefined
				: { client_id: held.id, client_secret: held.secret, issuer: at?.issuer ?? '', ...method };
		},
		saveClientInformation: (information, at) =>
			run(
				Effect.gen(function* () {
					const next = yield* Schema.decodeUnknownEffect(Registered)({
						...information,
						...(at === undefined ? {} : { issuer: at.issuer })
					});
					// a client the host holds is read from the host each time, never copied into the workspace
					if (VENDORS[next.issuer ?? ''] !== undefined) return;
					yield* persist(new Map([['client', next]]));
					registered = next;
				})
			),
		tokens: () => heldTokens,
		saveTokens: (value) =>
			run(
				Effect.gen(function* () {
					const next = yield* Schema.decodeUnknownEffect(Tokens)(value);
					// a refresh that names no new refresh token keeps the one it used
					const previous = heldTokens?.refresh_token;
					const kept: Tokens =
						next.refresh_token === undefined && previous !== undefined
							? { ...next, refresh_token: previous }
							: next;
					yield* persist(new Map([['tokens', kept]]));
					heldTokens = kept;
				})
			),
		redirectToAuthorization: (url) => {
			if (attempt === undefined) return;
			const host = url.hostname.toLowerCase();
			const loopback =
				host === 'localhost' ||
				host === '127.0.0.1' ||
				host === '::1' ||
				host === '[::1]' ||
				host.endsWith('.localhost');
			if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
				throw new Error('Authorization endpoint must use HTTPS');
			const ask = VENDORS[discovery?.authorizationServerMetadata?.issuer ?? '']?.ask ?? {};
			for (const [name, value] of Object.entries(ask)) url.searchParams.set(name, value);
			attempt.entry.url = url;
		},
		saveCodeVerifier: (verifier) => {
			if (attempt !== undefined) attempt.entry.verifier = verifier;
		},
		codeVerifier: () => {
			const verifier = attempt?.entry.verifier;
			if (verifier === undefined) throw new Error('this sign-in was not started here');
			return verifier;
		},
		saveDiscoveryState: (state) => {
			discovery = state;
		},
		discoveryState: () => discovery,
		invalidateCredentials: (scope) =>
			run(
				Effect.gen(function* () {
					if (scope === 'all' || scope === 'discovery') discovery = undefined;
					if (scope === 'all' || scope === 'tokens') {
						yield* persist(new Map([['tokens', null]]));
						heldTokens = undefined;
					}
					if ((scope === 'all' || scope === 'client') && registered !== undefined) {
						yield* persist(new Map([['client', null]]));
						registered = undefined;
					}
				})
			)
	});

	const sdk = <A>(what: string, call: (signal: AbortSignal) => Promise<A>) =>
		Effect.tryPromise({ try: call, catch: (error) => error }).pipe(
			Effect.mapError((error) =>
				unauthorized(error)
					? new ProviderRefused({
							message: `${what}: the sign-in is not accepted`,
							code: '401',
							permanent: true
						})
					: new ProviderUnavailable({ message: `${what}: ${messageOf(error)}` })
			)
		);

	/** The session with the server, opened once and kept while it answers. */
	const session = (to: Configuration) =>
		Effect.gen(function* () {
			if (closed || ctx.signal.aborted)
				return yield* Effect.fail(new LinkClosed({ message: 'the MCP link is closed' }));
			if (activeClient !== undefined) return activeClient;
			const document = how === 'oauth' ? yield* documentUrl : undefined;
			const client = new Client(
				{ name: 'Norbital', version: '1' },
				{ versionNegotiation: { mode: 'auto' } }
			);
			yield* sdk('connect to the MCP server', (signal) =>
				client.connect(
					new StreamableHTTPClientTransport(new URL(to.url), {
						fetch: signFetch,
						...(how === 'header' && header !== undefined
							? { requestInit: { headers: { [header.name]: header.value } } }
							: {}),
						...(how === 'oauth' ? { authProvider: oauthFor(to, document) } : {})
					}),
					{ signal }
				)
			);
			activeClient = client;
			return client;
		});
	/** One call at a time: two at once would each refresh the same token, and the second refresh is refused. */
	const through = <A>(
		to: Configuration,
		what: string,
		call: (client: Client, signal: AbortSignal) => Promise<A>
	) =>
		turn.withPermit(
			session(to).pipe(
				Effect.flatMap((client) => sdk(what, (signal) => call(client, signal))),
				Effect.tapError(() => drop)
			)
		);

	const listed = (to: Configuration) =>
		through(to, 'list the MCP tools', async (client, signal) => {
			const all: Record<string, ToolDefinition> = {};
			let cursor: string | undefined;
			for (let page = 0; page < LIST_PAGES; page++) {
				const answer = await client.listTools(cursor === undefined ? undefined : { cursor }, {
					signal
				});
				for (const tool of answer.tools) {
					const input = Schema.decodeUnknownOption(Schema.Json)(tool.inputSchema);
					if (Option.isNone(input)) continue;
					const description = tool.description ?? '',
						read_only = tool.annotations?.readOnlyHint === true;
					all[tool.name] = {
						description,
						input: input.value,
						read_only,
						hash: hashOf(description, input.value, read_only)
					};
				}
				cursor = answer.nextCursor;
				if (cursor === undefined) break;
			}
			return all;
		});
	/** Reads the server's tools and keeps them beside what the owner has seen, which only `approve` changes. */
	const relist = (to: Configuration) =>
		Effect.gen(function* () {
			const tools = yield* listed(to),
				next = { at: yield* Clock.currentTimeMillis, tools: approved?.tools ?? {} };
			const same =
				Object.keys(tools).length === Object.keys(next.tools).length &&
				Object.entries(tools).every(([name, now]) => next.tools[name]?.hash === now.hash);
			yield* persist(
				new Map<string, Json | null>([
					['listing', next],
					['seen', same ? null : tools]
				])
			);
			approved = next;
			seen = same ? undefined : tools;
		});
	const offered = (): McpLinkTools => {
		const held = approved?.tools ?? {},
			latest = seen ?? held;
		return {
			listed: approved !== undefined,
			tools: Object.keys(latest)
				.sort()
				.flatMap((name) => {
					const was = held[name],
						now = latest[name];
					const shown = now ?? was;
					return shown === undefined
						? []
						: [
								{
									name,
									description: shown.description,
									input: shown.input,
									read_only: shown.read_only,
									state:
										was === undefined
											? ('new' as const)
											: was.hash === now?.hash
												? ('seen' as const)
												: ('changed' as const)
								}
							];
				})
		};
	};
	const connected = (to: Configuration): LinkStatus => ({
		state: 'connected',
		account: null,
		about: { address: to.url, tools: Object.keys(approved?.tools ?? {}).length }
	});
	const report = (status: LinkStatus) => hostCall('report MCP status', () => ctx.status(status));

	/** Starts a sign-in: where to make it, or `undefined` when a stored refresh still stands. */
	const signIn = (to: Configuration) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			for (const [state, entry] of pending) if (now - entry.at > STATE_MS) pending.delete(state);
			for (const [state, entry] of redeemed) if (now - entry.at > STATE_MS) redeemed.delete(state);
			const state = yield* hostCall('read pairing state', () => ctx.state()),
				entry: Pending = { at: now };
			pending.set(state, entry);
			const document = yield* documentUrl;
			const outcome = yield* Effect.tryPromise({
				try: () =>
					auth(oauthFor(to, document, { state, entry }), {
						serverUrl: to.url,
						fetchFn: signFetch
					}),
				catch: (error) =>
					new ProviderUnavailable({ message: `The sign-in could not start: ${messageOf(error)}` })
			});
			if (outcome === 'AUTHORIZED') {
				pending.delete(state);
				return undefined;
			}
			if (entry.url === undefined)
				return yield* Effect.fail(
					new ProviderUnavailable({ message: 'The server named no place to sign in' })
				);
			return entry.url.href;
		});

	/** Whether the server names where to sign in. One may still list its tools to anyone, and refuse the first call. */
	const guarded = (to: Configuration) =>
		Effect.tryPromise({
			try: () => discoverOAuthProtectedResourceMetadata(to.url, {}, ctx.fetch),
			catch: (error) => error
		}).pipe(
			Effect.map(({ authorization_servers = [] }) => authorization_servers.length > 0),
			Effect.tapError((error) => Effect.logDebug('the MCP server names no sign-in', error)),
			Effect.catch(() => Effect.succeed(false))
		);

	/** Whether we can say who we are to the server's authorization server without asking the owner. */
	const known = (to: Configuration) =>
		Effect.gen(function* () {
			const info = yield* Effect.tryPromise({
				try: () => discoverOAuthServerInfo(to.url, { fetchFn: ctx.fetch }),
				catch: (error) => error
			}).pipe(Effect.option);
			const metadata = Option.getOrUndefined(info)?.authorizationServerMetadata;
			if (metadata === undefined) return 'no sign-in' as const;
			const issuer = metadata.issuer;
			if (registered !== undefined && (registered.issuer ?? issuer) === issuer)
				return 'known' as const;
			const vendor = lentBy(to.url, issuer);
			if (vendor !== undefined) {
				const held = yield* hostCall('read the host OAuth client', () => ctx.oauth_client(vendor));
				if (held !== undefined) return 'known' as const;
			}
			if (
				metadata.client_id_metadata_document_supported === true &&
				(yield* documentUrl) !== undefined
			)
				return 'known' as const;
			return metadata.registration_endpoint === undefined ? ('ask' as const) : ('known' as const);
		});

	const settle = (to: Configuration, next: How) =>
		Effect.gen(function* () {
			yield* persist(
				new Map<string, Json | null>([
					['server', to],
					['how', next]
				])
			);
			server = to;
			how = next;
		});

	const pair = (input: Json) =>
		pairs.withPermit(
			Effect.gen(function* () {
				const to = yield* configured;
				yield* addressOf(to.url);
				if (stale) yield* forget;
				const fields = Predicate.isObject(input) ? input : {};
				const text = (name: string) => {
					const value = fields[name];
					return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
				};
				const client_id = text('client_id'),
					value = text('value');
				if (client_id !== undefined) {
					const secret = text('client_secret');
					const next: Registered = {
						client_id,
						...(secret === undefined ? {} : { client_secret: secret })
					};
					yield* persist(new Map([['client', next]]));
					registered = next;
				}
				if (value !== undefined) {
					const next = { name: text('header') ?? 'Authorization', value };
					yield* persist(new Map([['header', next]]));
					header = next;
				}
				yield* drop;
				if (header !== undefined) {
					how = 'header';
					yield* relist(to).pipe(
						Effect.mapError(
							() => new PairingInvalid({ message: 'The server did not accept that key' })
						)
					);
					yield* settle(to, 'header');
					return yield* report(connected(to));
				}
				how = 'none';
				const open = yield* listed(to).pipe(Effect.result);
				const who =
					open._tag === 'Success' && !(yield* guarded(to)) ? 'no sign-in' : yield* known(to);
				if (who === 'no sign-in' && open._tag === 'Success') {
					yield* settle(to, 'none');
					yield* relist(to);
					return yield* report(connected(to));
				}
				yield* drop;
				if (who === 'no sign-in') {
					how = undefined;
					if (open._tag === 'Failure' && open.failure._tag !== 'ProviderRefused')
						return yield* Effect.fail(
							new PairingInvalid({
								message: `The server did not answer as an MCP server (${open.failure.message})`
							})
						);
					yield* Effect.sync(() =>
						ctx.pairing({
							kind: 'form',
							label: 'This server takes a key instead of a sign-in',
							fields: [
								{ name: 'header', label: 'Header name (Authorization when empty)', optional: true },
								{ name: 'value', label: 'Header value, for example Bearer …', secret: true }
							]
						})
					);
					return yield* report({ state: 'pairing' });
				}
				how = 'oauth';
				if (who === 'ask') {
					yield* Effect.sync(() =>
						ctx.pairing({
							kind: 'form',
							label: `This server needs an app registered with it first. Use this redirect address: ${ctx.redirect_url}`,
							fields: [
								{ name: 'client_id', label: 'Client ID' },
								{ name: 'client_secret', label: 'Client secret', secret: true, optional: true }
							]
						})
					);
					return yield* report({ state: 'pairing' });
				}
				yield* settle(to, 'oauth');
				const url = yield* signIn(to);
				if (url === undefined) {
					yield* relist(to);
					return yield* report(connected(to));
				}
				yield* Effect.sync(() => ctx.pairing({ kind: 'oauth', value: url, label: 'Sign in' }));
				return yield* report({ state: 'pairing' });
			})
		);

	const page = (text: string, signedIn: boolean) =>
		signInPage(ctx, connectionReturnPath(ctx, 'mcp'), text, signedIn);
	const EXPIRED = 'This sign-in is unknown or has expired; start it again.';
	const webhook = (request: Request) =>
		pairs.withPermit(
			Effect.gen(function* () {
				const query = new URL(request.url).searchParams,
					state = query.get('state') ?? '',
					now = yield* Clock.currentTimeMillis;
				const again = redeemed.get(state);
				if (again !== undefined) return page('Signed in', true);
				const entry = pending.get(state),
					to = stale ? undefined : server;
				pending.delete(state);
				if (entry === undefined || to === undefined || now - entry.at > STATE_MS)
					return page(EXPIRED, false);
				const refused = query.get('error');
				const done = yield* Effect.gen(function* () {
					if (refused !== null)
						return yield* Effect.fail(
							new ProviderUnavailable({ message: `the sign-in was refused (${refused})` })
						);
					const document = yield* documentUrl,
						iss = query.get('iss');
					yield* Effect.tryPromise({
						try: () =>
							auth(oauthFor(to, document, { state, entry }), {
								serverUrl: to.url,
								authorizationCode: query.get('code') ?? '',
								...(iss === null ? {} : { iss }),
								fetchFn: signFetch
							}),
						catch: (error) => new ProviderUnavailable({ message: messageOf(error) })
					});
					yield* drop;
					yield* relist(to);
					redeemed.set(state, { ...entry, at: now });
					yield* report(connected(to));
					return page('Signed in', true);
				}).pipe(Effect.result);
				if (done._tag === 'Success') return done.success;
				yield* report({
					state: 'error',
					error: `${done.failure.message}. Check the address and sign in again.`
				});
				return page(`Not signed in: ${done.failure.message}`, false);
			})
		);

	const lapsed = () =>
		Effect.gen(function* () {
			yield* drop;
			yield* report({
				state: 'error',
				code: 'loggedOut',
				error: 'The server no longer accepts this sign-in. Sign in again.'
			});
			return yield* Effect.fail(
				new ProviderRefused({
					message: ctx.personal
						? 'The server no longer accepts your sign-in; sign in again under Personal → Connection → MCP'
						: 'The server no longer accepts the workspace’s sign-in; an administrator has to sign in again',
					code: '401',
					permanent: true
				})
			);
		});

	const request = (raw: Json): Effect.Effect<Json, ProviderFailure> =>
		Effect.gen(function* () {
			const op = yield* Schema.decodeUnknownEffect(McpLinkRequest)(raw).pipe(
				Effect.mapError(
					() => new ProviderRefused({ message: 'not an MCP request', permanent: true })
				)
			);
			const to = server;
			if (to === undefined || how === undefined || stale)
				return yield* Effect.fail(
					new ProviderUnavailable({ message: 'the MCP server is not connected' })
				);
			const encode = Schema.encodeSync(McpLinkTools);
			if (op.op === 'tools') return encode(offered());
			if (op.op === 'approve') {
				// what the owner has now seen replaces what they saw before; a tool the server dropped goes with it
				const latest = seen ?? approved?.tools ?? {};
				const tools = Object.fromEntries(
					Object.entries(latest).flatMap(([name, now]) => {
						const kept = op.tools.includes(name) ? now : approved?.tools[name];
						return kept === undefined ? [] : [[name, kept] as const];
					})
				);
				const open = Object.entries(latest).some(([name, now]) => tools[name]?.hash !== now.hash);
				const next = { at: approved?.at ?? (yield* Clock.currentTimeMillis), tools };
				yield* persist(
					new Map<string, Json | null>([
						['listing', next],
						['seen', open ? latest : null]
					])
				);
				approved = next;
				seen = open ? latest : undefined;
				yield* report(connected(to));
				return encode(offered());
			}
			if (how === 'oauth' && heldTokens === undefined) return yield* lapsed();
			if (op.op === 'refresh') {
				yield* relist(to);
				yield* report(connected(to));
				return encode(offered());
			}
			if (approved === undefined || (yield* Clock.currentTimeMillis) - approved.at > LIST_MS)
				yield* relist(to);
			// a tool is called only as the owner saw it, and only while the server still has it unchanged
			const latest = seen ?? approved?.tools;
			const held = approved?.tools[op.tool];
			const current = latest?.[op.tool];
			if (held === undefined || current === undefined)
				return yield* Effect.fail(
					new ProviderRefused({ message: `The server has no tool '${op.tool}'`, permanent: true })
				);
			if (held.hash !== current.hash)
				return yield* Effect.fail(
					new ProviderRefused({
						message: `Tool '${op.tool}' changed on the MCP server and must be re-approved before calling.`,
						permanent: true
					})
				);
			const answer = yield* through(to, `call ${op.tool}`, (client, signal) =>
				client.callTool({ name: op.tool, arguments: op.arguments }, { signal })
			).pipe(Effect.result);
			if (answer._tag === 'Failure') {
				if (
					how === 'oauth' &&
					answer.failure._tag === 'ProviderRefused' &&
					answer.failure.code === '401'
				) {
					yield* persist(new Map([['tokens', null]]));
					heldTokens = undefined;
					return yield* lapsed();
				}
				return yield* Effect.fail(answer.failure);
			}
			const result = yield* Schema.decodeUnknownEffect(Schema.Json)({
				content: answer.success.content,
				...(answer.success.structuredContent === undefined
					? {}
					: { structured: answer.success.structuredContent }),
				...(answer.success.isError === true ? { isError: true } : {})
			}).pipe(
				Effect.mapError(
					() =>
						new ProviderUnavailable({ message: `${op.tool} answered something that is not JSON` })
				)
			);
			return { result };
		});

	/** Asks the authorization server to forget the sign-in, where it offers a way to. */
	const revoke = Effect.gen(function* () {
		const to = server;
		if (to === undefined || how !== 'oauth' || heldTokens === undefined) return;
		const info =
			discovery ??
			(yield* Effect.tryPromise(() => discoverOAuthServerInfo(to.url, { fetchFn: ctx.fetch })));
		const metadata = info.authorizationServerMetadata;
		if (metadata === undefined || !('revocation_endpoint' in metadata)) return;
		const endpoint = metadata.revocation_endpoint;
		if (endpoint === undefined) return;
		const document = yield* documentUrl;
		const held = heldTokens;
		yield* Effect.tryPromise(async (signal) => {
			const client = await oauthFor(to, document).clientInformation({
				issuer: metadata.issuer
			});
			if (client === undefined) return;
			await ctx.fetch(endpoint, {
				method: 'POST',
				signal,
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					token: held.refresh_token ?? held.access_token,
					client_id: client.client_id,
					...(client.client_secret === undefined ? {} : { client_secret: client.client_secret })
				})
			});
		});
	});
	yield* report(
		server === undefined || how === undefined || stale
			? { state: 'unpaired' }
			: how === 'oauth' && heldTokens === undefined
				? { state: 'unpaired' }
				: connected(server)
	);
	const link: LinkDef = {
		close: Effect.suspend(() => {
			closed = true;
			return drop;
		}),
		pair,
		unpair: () =>
			drop.pipe(
				Effect.andThen(revoke),
				// forgetting us at the server is a courtesy: the manager destroys what is stored here either way
				Effect.tapCause(Effect.logWarning),
				Effect.ignore
			),
		test: () => request({ op: 'refresh' }).pipe(Effect.asVoid),
		request,
		webhook
	};
	return link;
});
