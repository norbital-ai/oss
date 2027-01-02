// The endpoints of a workspace's connections: who may write to them, and how an OAuth sign-in finds its way back.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Option, Result, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpServerRequest, HttpServerResponse } from 'effect/http';
import {
	HOST_API_VERSION,
	type InstanceStatus,
	type Provider,
	type Release
} from '@norbital-ai/host-api';
import {
	lock_of,
	physical_definitions_of,
	physical_hash,
	sha256_hex,
	snapshot_of
} from '@norbital-ai/store';
import type { Json } from '../src/decl/values.ts';
import { CONTRACT } from '../src/engine/artifact/read.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { integration_links, type LinkManager } from '../src/engine/integrations/links.ts';
import { decode_manifest } from '../src/engine/manifest.ts';
import { WorkspaceNotices } from '../src/engine/notifications/workspace.ts';
import { Logs } from '../src/engine/ports.ts';
import { migration_schema } from '../src/engine/schema/migrations.ts';
import { fingerprint, schema_slice } from '../src/engine/schema/plan.ts';
import {
	Callables,
	Conversations,
	Guest,
	Identity,
	Live,
	Manifest,
	Outbound,
	Reads,
	Wake
} from '../src/engine/services.ts';
import { Syncs } from '../src/engine/sync/index.ts';
import { HOST_API } from '../src/protocol/host-api.ts';
import { SessionAuthority } from '../src/protocol/http.ts';
import { IntegrationManager, integration_routes } from '../src/protocol/integrations.ts';
import { COOKIES } from '../src/shell/nav.ts';
import { admin } from './write-fixture.ts';

const minimalRelease = (): Release => {
	const rawManifest = {
		needs: [],
		workspace: { tz: 'UTC', locale: 'en' },
		models: {},
		relationships: {},
		exposures: {},
		integrations: {},
		policies: {},
		automations: {},
		apps: {},
		custom_fields: {},
		agent: { skills: {} }
	};
	const manifestText = JSON.stringify(rawManifest);
	const manifest = Result.getOrThrow(decode_manifest(rawManifest));
	const guestSource = 'export default {};';
	const guestScript = 'export default {};';
	const snapshotText = snapshot_of(migration_schema(manifest));
	const initial = { name: '0001_initial.sql', sql: 'select 1;\n' };
	const physicalMap = { '': [], '0001_initial.sql': [] };
	const lockText = lock_of(snapshotText, [initial], {
		physical: { '': physical_hash([]), '0001_initial.sql': physical_hash([]) }
	});
	const physicalText = physical_definitions_of(physicalMap);
	const artifact = {
		format: 1,
		contract: CONTRACT,
		host_api: HOST_API_VERSION,
		handle: 'fixture',
		name: 'Fixture',
		schema: fingerprint(schema_slice(manifest)),
		timers: '',
		client: { entry: 'a.js', css: [], immutable: [], public_routes: [], has_embeds: false },
		pages: {},
		hashes: {
			manifest: sha256_hex(manifestText),
			guest: sha256_hex(guestSource),
			guest_script: sha256_hex(guestScript),
			client: '',
			server: ''
		},
		hash: 'fixture'
	};
	const files: Record<string, string> = {
		'artifact.json': JSON.stringify(artifact),
		'manifest.json': manifestText,
		'guest.mjs': guestSource,
		'guest.script.js': guestScript,
		'migrations/0001_initial.sql': initial.sql,
		'migrations/snapshot.json': snapshotText,
		'migrations/migrations.lock.json': lockText,
		'physical.json': physicalText
	};
	const enc = new TextEncoder();
	const clean = (p: string) => p.replace(/^\/+/, '');
	return {
		id: 'fixture',
		artifact: {
			read: async (path) => {
				const key = clean(path);
				const content = Object.hasOwn(files, key) ? files[key] : undefined;
				if (content === undefined) throw new Error(`ENOENT: ${key}`);
				return enc.encode(content);
			},
			list: async (dir) => {
				const prefix = clean(dir);
				const base = prefix === '' ? '' : `${prefix}/`;
				return Object.keys(files)
					.filter((k) => k.startsWith(base))
					.map((k) => k.slice(base.length))
					.sort();
			},
			stat: async (path) => {
				const key = clean(path);
				const content = Object.hasOwn(files, key) ? files[key] : undefined;
				if (content !== undefined) return { kind: 'file', size: enc.encode(content).length };
				if (key === '' || Object.keys(files).some((k) => k.startsWith(`${key}/`)))
					return { kind: 'directory', size: 0 };
				return null;
			}
		}
	};
};

describe('a write to a connection', () => {
	it.live('refuses cross-site POSTs and duplicate credentials before entering the workspace', () =>
		Effect.gen(function* () {
			let entered = 0;
			const none = async () => {
				throw new Error('unused');
			};
			const links = yield* Effect.acquireRelease(
				Effect.promise(() =>
					HOST_API.links(
						{
							release: minimalRelease(),
							database: { read: none, write: none, transaction: none },
							keys: { seal: none, open: none },
							public_url: 'https://ws.example',
							providers: [],
							enter: async () => {
								entered++;
								throw new Error('should not enter');
							},
							admit: async () => {
								throw new Error('should not admit');
							},
							fetch: async () => {
								throw new Error('no network');
							},
							tcp: {
								connect: async () => {
									throw new Error('no network');
								}
							},
							log: () => {}
						},
						{ signal: new AbortController().signal }
					)
				),
				(opened) => Effect.promise(() => opened.close())
			);

			// Unrelated path returns null.
			expect(
				yield* Effect.promise(() => links.admin(new Request('https://ws.example/app/sales')))
			).toBeNull();

			// Cross-site POSTs must be rejected with 403 before entering workspace.
			for (const headers of [
				{ 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
				{ origin: 'https://evil.example', 'content-type': 'application/json' },
				{ cookie: `${COOKIES.session}=tok`, 'content-type': 'application/json' }
			]) {
				const res = yield* Effect.promise(() =>
					links.admin(
						new Request('https://ws.example/__fuselage/integrations/mail/pair', {
							method: 'POST',
							headers,
							body: '{}'
						})
					)
				);
				expect(res?.status).toBe(403);
			}

			// Duplicate session cookies must be rejected with 400.
			const dup = yield* Effect.promise(() =>
				links.admin(
					new Request('https://ws.example/__fuselage/integrations', {
						method: 'GET',
						headers: { cookie: `${COOKIES.session}=a; ${COOKIES.session}=b` }
					})
				)
			);
			expect(dup?.status).toBe(400);
			expect(entered).toBe(0);
		}).pipe(Effect.scoped)
	);

	it.effect('is JSON, and says so', () =>
		Effect.gen(function* () {
			const status: InstanceStatus = {
				instance: 'mail',
				integration: 'email',
				driver: 'email',
				state: 'connected',
				stored: true,
				pairing: null
			};
			const manager: LinkManager = {
				port: {
					available: true,
					send: () => Effect.die('unused'),
					typing: () => Effect.void,
					request: () => Effect.succeed(null),
					read: () => Effect.die('unused'),
					changed: () => Effect.void
				},
				close: Effect.void,
				resume: Effect.void,
				offers: Effect.succeed([]),
				watch: () => Stream.empty,
				may: () => Effect.succeed(true),
				state: () => Effect.succeed(status),
				pair: () => Effect.void,
				unpair: () => Effect.void,
				test: () => Effect.void,
				import_start: () => Effect.void,
				discover: () => Effect.succeed([]),
				threads: () => Effect.succeed({ groups: [], dms: [] }),
				messages: () => Effect.succeed([]),
				webhook: () => Effect.succeed(new Response(null, { status: 204 })),
				callback: () => Effect.succeed(new Response(null, { status: 200 }))
			};
			const layer = Layer.mergeAll(
				Layer.succeed(IntegrationManager, manager),
				Layer.succeed(SessionAuthority, { of: () => Effect.succeed(Option.some(admin)) })
			);

			const send = (verb: string, headers: Record<string, string>, body = '{}') =>
				integration_routes(
					HttpServerRequest.fromWeb(
						new Request(`https://ws.example/__fuselage/integrations/mail/${verb}`, {
							method: 'POST',
							headers,
							body
						})
					)
				).pipe(Effect.provide(layer));

			for (const verb of ['pair', 'unpair', 'test']) {
				const missing = yield* send(verb, {});
				expect(Option.isSome(missing) && missing.value.status, `${verb} missing`).toBe(400);
				const wrong = yield* send(verb, { 'content-type': 'text/plain' });
				expect(Option.isSome(wrong) && wrong.value.status, `${verb} text/plain`).toBe(400);
				const ok = yield* send(verb, { 'content-type': 'application/json; charset=utf-8' });
				expect(Option.isSome(ok) && ok.value.status, `${verb} json`).toBe(200);
				if (Option.isSome(ok)) {
					const web = HttpServerResponse.toWeb(ok.value);
					expect(yield* Effect.promise(() => web.json())).toEqual({ value: status });
				}
			}
		})
	);
});

describe('an OAuth sign-in', () => {
	const rawManifest = Result.getOrThrow(
		decode_manifest({
			needs: [],
			workspace: { tz: 'UTC', locale: 'en' },
			models: {},
			relationships: {},
			exposures: {},
			integrations: {
				mcp: { description: 'MCP server', driver: 'mcp' }
			},
			policies: {},
			automations: {},
			apps: {},
			custom_fields: {},
			agent: { skills: {} }
		})
	);

	/** What the browser is answered: where to sign in. */
	const Started = Schema.Struct({
		value: Schema.Struct({
			pairing: Schema.Struct({ kind: Schema.Literal('oauth'), value: Schema.String })
		})
	});

	const fakeOAuthProvider = (): Provider => ({
		driver: 'mcp',
		id: 'mcp',
		personal: true,
		label: 'MCP',
		setup: { kind: 'oauth', steps: [] },
		open: async (ctx) => {
			let lastState = '';
			return {
				pair: async () => {
					lastState = await ctx.state();
					ctx.pairing({
						kind: 'oauth',
						value: `https://idp.example/authorize?state=${encodeURIComponent(lastState)}`,
						label: 'Sign in'
					});
					await ctx.status({ state: 'pairing' });
				},
				webhook: async (req) => {
					const got = new URL(req.url).searchParams.get('state');
					return got === lastState
						? new Response('Signed in', { status: 200 })
						: new Response('Bad state', { status: 400 });
				},
				close: async () => {}
			};
		}
	});

	const openLinks = (opts: {
		public_url: string;
		oauth_callback?: { readonly url: string; readonly tenant: string };
	}) => {
		const row = {
			id: 'inst-1',
			integration: 'mcp',
			owner: null,
			active: true,
			configuration: { url: 'https://mcp.example' },
			import_start: null,
			status: null,
			stored: false
		};
		const db = TenantDb.typed({
			read: (stmts) =>
				Effect.succeed(
					stmts.map((s) =>
						s.text.includes('sys_integration')
							? { rows: [row], affected: 1 }
							: { rows: [], affected: 0 }
					)
				),
			write: () => Effect.succeed({ rows: [], affected: 0 }),
			transaction: () => Effect.succeed([])
		});
		const store = new Map<string, Json>();
		return integration_links({
			providers: [fakeOAuthProvider()],
			public_url: opts.public_url,
			...(opts.oauth_callback === undefined ? {} : { oauth_callback: opts.oauth_callback }),
			tcp: {
				connect: async () => {
					throw new Error('unused');
				}
			},
			credentials: {
				open: () => Effect.succeed({ epoch: 'e1', row, values: new Map(store) }),
				read: () => Effect.succeed({ epoch: 'e1', row, values: new Map(store) }),
				write: (_id, _epoch, changes) =>
					Effect.sync(() => {
						for (const [k, v] of changes) {
							if (v === null) store.delete(k);
							else store.set(k, v);
						}
						return 'e2';
					})
			},
			enter: (eff) =>
				eff.pipe(
					Effect.provide(
						Layer.mergeAll(
							Layer.succeed(Manifest, rawManifest),
							Layer.succeed(TenantDb, db),
							Layer.mock(Conversations, {}),
							Layer.mock(Outbound, {}),
							Layer.mock(Syncs, {}),
							Layer.mock(Live, { publish: () => 0, identityEpoch: () => 0, written: () => 0 }),
							Layer.mock(Wake, {}),
							Layer.mock(Reads, {}),
							Layer.mock(Callables, {}),
							Layer.mock(Guest, {}),
							Layer.mock(Identity, {}),
							Layer.mock(WorkspaceNotices, {}),
							Layer.mock(Logs, {})
						)
					)
				),
			admit: () => Effect.die('unused')
		}).pipe(Effect.provide(SecureRandom.layerWebCrypto));
	};

	it.effect('comes back only to the browser that started it', () =>
		Effect.gen(function* () {
			const manager = yield* openLinks({ public_url: 'https://ws.example' });
			const routeLayer = Layer.mergeAll(
				Layer.succeed(IntegrationManager, { ...manager, may: () => Effect.succeed(true) }),
				Layer.succeed(SessionAuthority, { of: () => Effect.succeed(Option.some(admin)) })
			);
			const pairRes = yield* integration_routes(
				HttpServerRequest.fromWeb(
					new Request('https://ws.example/__fuselage/integrations/inst-1/pair', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: '{}'
					})
				)
			).pipe(Effect.provide(routeLayer));
			expect(Option.isSome(pairRes) && pairRes.value.status).toBe(200);
			const webPair = HttpServerResponse.toWeb(Option.getOrThrow(pairRes));
			const setCookie = webPair.headers.get('set-cookie') ?? '';
			expect(setCookie).toContain('__Secure-fuselage-oauth=');
			expect(setCookie).toContain('Path=/hooks/oauth/callback');
			expect(setCookie).toContain('HttpOnly');
			expect(setCookie).toContain('SameSite=Lax');
			expect(setCookie).toContain('Secure');

			const { value } = Schema.decodeUnknownSync(Started)(
				yield* Effect.promise(() => webPair.json())
			);
			const state = new URL(value.pairing.value).searchParams.get('state') ?? '';
			expect(state).not.toBe('');

			// Missing cookie -> 400
			const noCookie = yield* manager.callback(
				new Request(
					`https://ws.example/hooks/oauth/callback?code=c1&state=${encodeURIComponent(state)}`
				)
			);
			expect(noCookie.status).toBe(400);

			// Wrong cookie -> 400
			const wrongCookie = yield* manager.callback(
				new Request(
					`https://ws.example/hooks/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
					{ headers: { cookie: '__Secure-fuselage-oauth=other.inst-1' } }
				)
			);
			expect(wrongCookie.status).toBe(400);

			// Duplicate cookie -> 400
			const cookiePair = setCookie.split(';', 1)[0] ?? '';
			const dupCookie = yield* manager.callback(
				new Request(
					`https://ws.example/hooks/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
					{ headers: { cookie: `${cookiePair}; ${cookiePair}` } }
				)
			);
			expect(dupCookie.status).toBe(400);

			// Matching cookie -> 200 and clears cookie with Max-Age=0
			const ok = yield* manager.callback(
				new Request(
					`https://ws.example/hooks/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
					{ headers: { cookie: cookiePair } }
				)
			);
			expect(ok.status).toBe(200);
			expect(ok.headers.get('set-cookie')).toContain('Max-Age=0');
		}).pipe(Effect.scoped)
	);

	it.effect('comes back through the host’s shared address without a cookie of the workspace', () =>
		Effect.gen(function* () {
			const manager = yield* openLinks({
				public_url: 'https://acme.norbital.ai',
				oauth_callback: { url: 'https://core.norbital.ai/hooks/oauth/callback', tenant: 't1' }
			});
			yield* manager.pair('inst-1', {});
			const status = yield* manager.state('inst-1');
			expect(manager.oauth_cookie?.(status?.pairing ?? null)).toBeNull();
			const state =
				status?.pairing?.kind === 'oauth'
					? (new URL(status.pairing.value).searchParams.get('state') ?? '')
					: '';
			expect(state.endsWith('.t1')).toBe(true);
			const ok = yield* manager.callback(
				new Request(
					`https://core.norbital.ai/hooks/oauth/callback?code=c1&state=${encodeURIComponent(state)}`
				)
			);
			expect(ok.status).toBe(200);
		}).pipe(Effect.scoped)
	);
});
