// One workspace's built release served from this process, as Colony serves one: the release's own Fuselage
// (`build/host-api.js`) driven only through HOST_API — verify, branch and migrate, links, activate — over the facilities
// of its host file (`norbital.host.ts`). This process owns admission, the deadline and cron clocks, the static pages and
// the HTTP listener around the `ActiveWorkspace` the release answers.
import { BlockList, isIP } from 'node:net';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	ByteSize,
	Clock,
	Context,
	Deferred,
	Effect,
	FiberSet,
	FileSystem,
	Layer,
	Option,
	Result,
	Schema
} from 'effect';
import {
	Etag,
	HttpIncomingMessage,
	HttpMiddleware,
	HttpPlatform,
	HttpServer,
	type HttpServerError,
	HttpServerRequest,
	HttpServerResponse
} from 'effect/http';
import * as NodeServices from '@effect/platform-node/NodeServices';
import {
	type ActiveWorkspace,
	ArtifactHeader,
	client_page,
	type HostApi,
	OAUTH_CALLBACK,
	HOST_LIMITS,
	HostApiFailure,
	type HostProtocolRegistry,
	is_off,
	off,
	type Release,
	scope_deadlines,
	SUPPORTED_HOST_API_VERSIONS,
	supports,
	Unavailable
} from '@norbital-ai/host-api';
import {
	artifact_port,
	builtIn,
	builtNames,
	cron_clock,
	folderScripts,
	folderSources,
	installed,
	host_api_v7,
	host_api_version,
	host_file_of,
	images_port,
	lang_tool,
	load_host,
	local_bundler,
	node_guests,
	public_fetch,
	typesClient,
	typing_port,
	workspaceFiles
} from '@norbital-ai/host-api/node';
import { MCP_CLIENT_METADATA_PATH, mcp_client_document } from '@norbital-ai/providers';
import { envelope } from './envelope.ts';

const isBlockedDraftPath = (rel: string): boolean => {
	if (rel.length === 0 || rel.includes('\0') || rel.includes('\\')) return true;
	const parts = rel.split('/');
	return (
		parts.some(
			(part) =>
				part === '' ||
				part === '.' ||
				part === '..' ||
				part.startsWith('.') ||
				part === 'node_modules'
		) || parts.at(-1) === 'norbital.host.ts'
	);
};

/** Draft workspace reader with canonical root containment and dotfile / host-config exclusion. Exported for its test. */
export const draft_port = (draftDir: string): import('@norbital-ai/host-api').WorkspacePort => {
	const root = resolve(draftDir);
	const walk = async (
		dir: string,
		realRoot: string,
		acc: string[],
		seenDirs: Set<string>
	): Promise<void> => {
		const realDir = await realpath(dir).catch(() => null);
		if (
			realDir === null ||
			(realDir !== realRoot && !realDir.startsWith(`${realRoot}${sep}`)) ||
			seenDirs.has(realDir)
		)
			return;
		seenDirs.add(realDir);
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (
				entry.name.startsWith('.') ||
				entry.name === 'node_modules' ||
				entry.name === 'norbital.host.ts'
			)
				continue;
			const full = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				const actual = await realpath(full).catch(() => null);
				if (actual === null || !actual.startsWith(`${realRoot}${sep}`)) continue;
				const canonicalRel = actual.slice(realRoot.length + sep.length).replaceAll(sep, '/');
				if (isBlockedDraftPath(canonicalRel)) continue;
				const info = await stat(actual).catch(() => null);
				if (info === null) continue;
				if (info.isDirectory()) await walk(full, realRoot, acc, seenDirs);
				else if (info.isFile()) acc.push(relative(root, full).replaceAll(sep, '/'));
			} else if (entry.isDirectory()) {
				await walk(full, realRoot, acc, seenDirs);
			} else if (entry.isFile()) {
				acc.push(relative(root, full).replaceAll(sep, '/'));
			}
		}
	};
	return {
		files: async () => {
			const realRoot = await realpath(root).catch(() => null);
			if (realRoot === null) return [];
			const acc: string[] = [];
			await walk(root, realRoot, acc, new Set());
			return acc.sort();
		},
		read: async (rel: string) => {
			const clean = rel.replace(/^\/+/, '');
			if (isBlockedDraftPath(clean)) return null;
			const realRoot = await realpath(root).catch(() => null);
			if (realRoot === null) return null;
			const target = resolve(realRoot, clean);
			if (!target.startsWith(`${realRoot}${sep}`)) return null;
			const actual = await realpath(target).catch(() => null);
			if (actual === null || !actual.startsWith(`${realRoot}${sep}`)) return null;
			const canonicalRel = actual.slice(realRoot.length + sep.length).replaceAll(sep, '/');
			if (isBlockedDraftPath(canonicalRel)) return null;
			const info = await stat(actual).catch(() => null);
			if (info === null || !info.isFile()) return null;
			return readFile(actual, 'utf8').catch(() => null);
		}
	};
};

export type ServeOptions = {
	/** The workspace directory: its `norbital.host.ts` serves it unless `hostFile` names another; its installed
	 * `@norbital-ai/fuselage` is the release's runtime. */
	readonly workspace: string;
	/** The built release directory (`<workspace>/.norbital/bundle`). */
	readonly artifact: string;
	/** The host file: default-exports the Facilities, optionally exports `serving`. */
	readonly hostFile?: string;
	readonly host: string;
	readonly port: number;
	/** CIDRs whose `x-forwarded-for` is believed. */
	readonly trustProxy: readonly string[];
	/** An address made the workspace's founder at start. */
	readonly founder?: string;
	/** A seed pack of the release by name (`base`), loaded into an empty database. */
	readonly seed?: string;
	/** Optional draft workspace directory exposed through `WorkspacePort`. */
	readonly draftDir?: string;
	readonly maxConcurrent?: number;
	/** Optional HTTP server layer (`HttpServer`, `HttpPlatform`, `Etag.Generator`).
	 * Defaults once at boot to `BunHttpServer` on Bun and `NodeHttpServer` (`node:http`) on Node/Deno. */
	readonly httpServer?: Layer.Layer<
		HttpServer.HttpServer | HttpPlatform.HttpPlatform | Etag.Generator,
		HttpServerError.ServeError
	>;
	readonly log?: (line: string) => void;
};

/** What this server refuses or answers: its own refusal, or a release's rejection by its code. */
export class ServerError extends Schema.TaggedError<ServerError>()('ServerError', {
	code: Schema.String,
	message: Schema.String
}) {}
const refuse = (message: string) => new ServerError({ code: 'invalid_spec', message });

/** Exhaustive compile-time-checked protocol dispatch across all supported HOST_API major versions. */
const HOST_PROTOCOLS = {
	7: { decode: host_api_v7, adapt: (api) => api }
} as const satisfies HostProtocolRegistry;
/** The versions a refusal names. */
const SERVED = SUPPORTED_HOST_API_VERSIONS.join(', ');

const dispatchProtocol = (raw: unknown): HostApi => {
	const version = host_api_version(raw);
	if (version === undefined)
		throw refuse(
			`The release did not declare a HOST_API version; this server serves HOST_API ${SERVED}`
		);
	if (!supports(version))
		throw refuse(`The release speaks HOST_API ${version}; this server serves HOST_API ${SERVED}`);
	switch (version) {
		case 7:
			return HOST_PROTOCOLS[7].adapt(HOST_PROTOCOLS[7].decode(raw));
	}
};

/** One HOST_API call; a rejection is the release's encoded `HostApiFailure`, anything else an internal failure. */
const call = <A>(work: (signal: AbortSignal) => Promise<A>) =>
	Effect.tryPromise({
		try: work,
		catch: (cause) =>
			Option.match(Schema.decodeUnknownOption(HostApiFailure)(cause), {
				onNone: () => new ServerError({ code: 'internal', message: String(cause) }),
				onSome: (failure) =>
					new ServerError({
						code: failure._tag === 'HostFailure' ? failure.code : 'internal',
						message: failure.message
					})
			})
	});

/** The client address: the TCP peer, stepping right to left through X-Forwarded-For while the hop is trusted. */
const client_address = (
	peer: string,
	forwardedFor: string | undefined,
	trusted: readonly string[]
): string => {
	const subnets = new BlockList();
	// a malformed entry trusts nothing
	for (const cidr of trusted) {
		const [net = '', bits] = cidr.split('/');
		const version = isIP(net),
			max = version === 6 ? 128 : 32,
			prefix = bits === undefined ? max : Number(bits);
		if (version !== 0 && Number.isInteger(prefix) && prefix >= 0 && prefix <= max)
			subnets.addSubnet(net, prefix, version === 6 ? 'ipv6' : 'ipv4');
	}
	const isTrusted = (address: string) => {
		const version = isIP(address);
		return version !== 0 && subnets.check(address, version === 6 ? 'ipv6' : 'ipv4');
	};
	const hops = (forwardedFor ?? '')
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s !== '');
	let address = peer;
	while (isTrusted(address)) {
		const next = hops.pop();
		if (next === undefined) break;
		address = next;
	}
	return address;
};

const STATUS: { readonly [code: string]: number } = {
	invalid_input: 400,
	forbidden: 403,
	not_found: 404,
	rate_limited: 429,
	busy: 503,
	unavailable: 503,
	timeout: 504
};
const json = (code: string, message: string, status: number) =>
	HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });
const missing = () => new Response(null, { status: 404 });
/** The one environment this process serves. */
const SCOPE = 'start';

// Static client bytes only: workspace responses can contain secrets or stream live data.
const compressAssets = HttpMiddleware.compression({
	algorithms: ['br', 'gzip'],
	levels: { br: 4 },
	compressible: (type) => /^(?:text\/(?:javascript|css)|application\/javascript)(?:;|$)/.test(type)
});

/** Resolves the runtime's native HTTP server layer once at boot (0 ns per-request overhead). */
const defaultHttpServer = (
	host: string,
	port: number
): Effect.Effect<
	Layer.Layer<
		HttpServer.HttpServer | HttpPlatform.HttpPlatform | Etag.Generator,
		HttpServerError.ServeError
	>,
	ServerError
> =>
	'Bun' in globalThis
		? Effect.tryPromise({
				try: () => import('@effect/platform-bun/BunHttpServer'),
				catch: (cause) =>
					new ServerError({
						code: 'internal',
						message: `Failed to load @effect/platform-bun/BunHttpServer: ${String(cause)}`
					})
			}).pipe(
				Effect.map((BunHttpServer) =>
					BunHttpServer.layer({
						hostname: host,
						port,
						gracefulShutdownTimeout: '10 seconds'
					})
				)
			)
		: Effect.tryPromise({
				try: () =>
					Promise.all([import('@effect/platform-node/NodeHttpServer'), import('node:http')]),
				catch: (cause) =>
					new ServerError({
						code: 'internal',
						message: `Failed to load @effect/platform-node/NodeHttpServer: ${String(cause)}`
					})
			}).pipe(
				Effect.map(([NodeHttpServer, { createServer }]) =>
					NodeHttpServer.layer(createServer, {
						host,
						port,
						gracefulShutdownTimeout: '10 seconds'
					})
				)
			);

/** The process scope owns the host file's resources, admission, the served release and the HTTP listener. */
export const ServerLive = (options: ServeOptions) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const log = options.log ?? ((line: string) => console.log(`[fuselage] ${line}`));
			const fs = yield* FileSystem.FileSystem;
			const listening = `http://${options.host.includes(':') ? `[${options.host}]` : options.host}:${options.port}`;
			const hostFile = yield* host_file_of(options.workspace, options.hostFile);
			if (Option.isNone(hostFile))
				return yield* refuse(
					`${options.workspace} has no norbital.host.ts: write one (or pass --host=<file>), or let Colony serve it`
				);
			const { facilities, serving } = yield* load_host(hostFile.value).pipe(
				Effect.mapError((failure) => refuse(failure.message))
			);
			const header = yield* fs.readFileString(join(options.artifact, 'artifact.json')).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ArtifactHeader))),
				Effect.mapError(() =>
					refuse(`${options.artifact} holds no built release; run fuselage build`)
				)
			);
			if (!supports(header.host_api))
				return yield* refuse(
					`The release speaks HOST_API ${header.host_api}; this server serves HOST_API ${SERVED}`
				);
			// the release's own Fuselage, as the workspace installed its pin
			const fuselage = join(options.workspace, 'node_modules', '@norbital-ai', 'fuselage', 'build');
			const mod: unknown = yield* Effect.tryPromise({
				try: () => import(pathToFileURL(join(fuselage, 'host-api.js')).href),
				catch: (cause) => refuse(`The release's host-api module did not load: ${String(cause)}`)
			});
			const api = yield* Effect.try({
				try: () =>
					dispatchProtocol(
						typeof mod === 'object' && mod !== null && 'HOST_API' in mod ? mod.HOST_API : mod
					),
				catch: (cause) =>
					cause instanceof ServerError
						? cause
						: refuse(`The release's host-api export is invalid: ${String(cause)}`)
			});
			if (api.contract !== header.contract)
				return yield* refuse(
					'The release was not built by its pinned Fuselage; rebuild it with that release'
				);
			const public_url = is_off(facilities.ports.webhooks)
				? listening
				: facilities.ports.webhooks.public_url;
			const release: Release = {
				id: header.hash,
				artifact: artifact_port(options.artifact, join(fuselage, 'docs'))
			};
			yield* call((signal) => api.verify(release, { signal }));
			const branch = yield* call((signal) =>
				api.branch(
					{
						release,
						database: facilities.storage.database,
						scope: SCOPE,
						audit: facilities.logs.audit
					},
					{ signal }
				)
			);
			yield* call((signal) => branch.schema.migrate({ signal }));
			const at = new Date(yield* Clock.currentTimeMillis).toISOString();
			const seed = options.seed;
			if (seed !== undefined) {
				const load = yield* call((signal) =>
					branch.packs.load(seed, { signal, at, files: facilities.storage.files })
				);
				let step = yield* call((signal) => load.step({ signal }));
				while (step === 'more') step = yield* call((signal) => load.step({ signal }));
				log(
					step === 'loaded'
						? `--seed: loaded pack ${seed}`
						: '--seed: the database has rows; nothing seeded'
				);
			}
			const founder = options.founder;
			if (founder !== undefined)
				yield* call((signal) => branch.identity.founder(founder, { signal, at }));

			// the generation every link, deadline and cron enters once it is active
			const generation = yield* Deferred.make<{
				readonly workspace: ActiveWorkspace;
				readonly admitted: Effect.Success<ReturnType<typeof envelope>>;
			}>();
			const runtime = yield* FiberSet.makeRuntimePromise<never>();
			const run = <A, E>(effect: Effect.Effect<A, E>) =>
				runtime(Effect.result(effect)).then(Result.getOrThrow);
			const outbound = facilities.ports.outbound;
			const links = yield* Effect.acquireRelease(
				call((signal) =>
					api.links(
						{
							release,
							database: facilities.storage.database,
							keys: facilities.keys,
							public_url,
							providers: serving.providers ?? [],
							...(serving.oauth === undefined ? {} : { oauth: serving.oauth }),
							enter: (work) =>
								run(Deferred.await(generation)).then(({ workspace }) => work(workspace)),
							admit: (work) =>
								run(
									Deferred.await(generation).pipe(
										Effect.flatMap(({ workspace, admitted }) =>
											admitted.admit(
												1,
												Effect.promise(() => work(workspace))
											)
										)
									)
								),
							fetch: is_off(outbound)
								? Object.assign(
										(): Promise<Response> =>
											Promise.reject(
												new Unavailable({
													facility: 'http',
													reason: 'This host serves no outbound network.'
												})
											),
										{ preconnect: () => {} }
									)
								: public_fetch((effect, opts) => Effect.runPromise(effect, opts), {
										max_bytes: 32 * 1024 * 1024 + 64
									}),
							tcp: is_off(outbound)
								? {
										connect: () =>
											Promise.reject(
												new Unavailable({
													facility: 'tcp',
													reason: 'This host serves no outbound network.'
												})
											)
									}
								: outbound.tcp,
							log
						},
						{ signal }
					)
				),
				(links) =>
					Effect.tryPromise(() => links.close()).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore
					)
			);
			const deadlines = yield* scope_deadlines({
				wake: () =>
					Effect.gen(function* () {
						const { workspace, admitted } = yield* Deferred.await(generation);
						yield* admitted.admit(
							1,
							call((signal) => workspace.wake({ signal }))
						);
					}),
				// the active wake owns admission; a pulse only hands a due notification to it
				pulse: () =>
					Deferred.await(generation).pipe(
						Effect.flatMap(({ workspace }) => call((signal) => workspace.pulse({ signal })))
					)
			});
			const bundler = yield* local_bundler();
			const types = yield* typesClient(),
				id = header.handle || SCOPE,
				built = join(options.artifact, 'workspace'),
				packages = installed(join(options.workspace, 'node_modules')),
				sources = folderSources();
			const typing = typing_port(types, folderScripts(id, built, packages), run);
			const draftDir = options.draftDir?.trim() || undefined;
			// the source being edited, with the names of its last build; without one, the release's own
			const source = Effect.gen(function* () {
				const drafted = draftDir === undefined ? undefined : yield* builtNames(builtIn(draftDir));
				const names = drafted ?? (yield* builtNames(built));
				return sources(id, yield* workspaceFiles(draftDir ?? built, names), yield* packages);
			});
			const draftPort = draftDir !== undefined ? draft_port(draftDir) : undefined;
			const workspace = yield* Effect.acquireRelease(
				call((signal) =>
					api.activate(
						{
							facilities,
							scope: SCOPE,
							// the host file's one database, which nothing here forks or restores
							epoch: '',
							release,
							public_url,
							// operator-trusted guest code, in `node:vm` contexts of this process
							guests: node_guests(),
							deadlines: {
								announce: (scope, at) => run(deadlines.announce(scope, at)),
								settle: (scope, at) => run(deadlines.settle(scope, at)),
								teardown: (scope) => run(deadlines.teardown(scope))
							},
							images: images_port,
							bundler,
							typing,
							convert: serving.convert ?? off,
							render: serving.render ?? off,
							geocoder: serving.geocoder ?? off,
							web: serving.web ?? off,
							browser: serving.browser ?? off,
							links: links.port,
							shell: {
								workspace: () => ({ name: header.name, handle: header.handle }),
								...serving.shell
							},
							agent: {
								host_tools: async (authority, subject) => [
									lang_tool(types, source, authority, run),
									...(typeof serving.host_tools === 'function'
										? await serving.host_tools(authority, subject)
										: (serving.host_tools ?? []))
								],
								...(draftPort === undefined ? {} : { draft: async () => draftPort })
							}
						},
						{ signal }
					)
				),
				(workspace) =>
					Effect.tryPromise(() => workspace.close()).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore
					)
			);
			const admitted = yield* envelope(options.maxConcurrent ?? 8);
			yield* Deferred.succeed(generation, { workspace, admitted });
			yield* call((signal) => links.resume({ signal }));
			// Kick one startup wake so lazy `runs.boot` recovers crashed runs, fires overdue `fus_timer`/`sys_run` rows,
			// and settles in-memory `scope_deadlines` with the next future timer without waiting for an HTTP request.
			yield* Effect.forkScoped(
				admitted
					.admit(
						1,
						call((signal) => workspace.wake({ signal }))
					)
					.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
			);
			const crons = yield* call(() => workspace.crons());
			yield* cron_clock({
				crons: Effect.succeed(crons),
				fire: (id, slot) =>
					admitted.admit(
						1,
						call((signal) => workspace.fire(id, slot, { signal }))
					)
			});

			/** Integration hooks, the integrations admin, then the workspace: guest work in the interactive lane. */
			const route = (request: Request, path: string, address: string) =>
				Effect.gen(function* () {
					if (path.startsWith('/hooks/integration/') || path === OAUTH_CALLBACK)
						return (yield* call(() => links.hook(request))) ?? missing();
					// who this server is to an MCP server's authorization server that takes a client by its address
					if (request.method === 'GET' && path === MCP_CLIENT_METADATA_PATH)
						return Response.json(mcp_client_document(new URL(OAUTH_CALLBACK, public_url).href), {
							headers: { 'cache-control': 'public, max-age=3600' }
						});
					if (path === '/__fuselage/integrations' || path.startsWith('/__fuselage/integrations/'))
						return (yield* call(() => links.admin(request))) ?? missing();
					const guest = yield* call(() => api.needs_guest(request.clone())).pipe(
						Effect.catch((error) =>
							Effect.logWarning(`needs_guest failed: ${error.message}`).pipe(Effect.as(true))
						)
					);
					const handle = call(() => workspace.handle(request, { address }));
					const handled = yield* guest ? admitted.admit(0, handle) : handle;
					return (
						handled ??
						(yield* admitted.admit(
							0,
							call((signal) => workspace.render(request, { address, signal }))
						))
					);
				});
			const handle = Effect.gen(function* () {
				const incoming = yield* HttpServerRequest.HttpServerRequest;
				const address = client_address(
					Option.getOrElse(incoming.remoteAddress, () => '0.0.0.0'),
					incoming.headers['x-forwarded-for'],
					options.trustProxy
				);
				const path = new URL(incoming.url, public_url).pathname;
				const rawRequest = yield* HttpServerRequest.toWeb(incoming);
				let request = rawRequest;
				if (rawRequest.headers.has('fuselage-stored')) {
					const stripped = new Headers(rawRequest.headers);
					stripped.delete('fuselage-stored');
					request = new Request(rawRequest, { headers: stripped });
				}
				const response = yield* route(request, path, address);
				if (response !== null) return HttpServerResponse.fromWeb(response);
				if (path.startsWith('/__fuselage/')) return json('not_found', 'No such route.', 404);
				const page = yield* client_page(options.artifact, path);
				if (page === undefined) return HttpServerResponse.empty({ status: 404 });
				if (!page.document)
					return yield* compressAssets(
						HttpServerResponse.file(page.file, { headers: page.headers })
					);
				const policy = yield* call((signal) => api.frame_policy(release, path, { signal }));
				return yield* HttpServerResponse.file(page.file, {
					headers: { ...page.headers, 'content-security-policy': policy }
				});
			}).pipe(
				Effect.catchTags({
					ServerError: (error) =>
						error.code === 'internal'
							? Effect.logWarning(error.message).pipe(
									Effect.as(json('internal', 'The request failed.', 500))
								)
							: Effect.succeed(json(error.code, error.message, STATUS[error.code] ?? 500)),
					Unavailable: (error) => Effect.succeed(json('unavailable', error.reason, 503))
				}),
				Effect.catchCause((cause) =>
					Effect.logWarning(cause).pipe(Effect.as(json('internal', 'The request failed.', 500)))
				)
			);
			const httpLayer =
				options.httpServer ?? (yield* defaultHttpServer(options.host, options.port));
			const httpServices = yield* Layer.build(httpLayer);
			const http = Context.get(httpServices, HttpServer.HttpServer);
			const httpPlatform = Context.get(httpServices, HttpPlatform.HttpPlatform);
			const etag = Context.get(httpServices, Etag.Generator);
			yield* http
				.serve(
					Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
						handle.pipe(
							Effect.provideService(
								HttpIncomingMessage.MaxBodySize,
								ByteSize.bytes(
									new URL(request.url, public_url).pathname.startsWith('/__fuselage/files/')
										? HOST_LIMITS.storedFileBytes
										: HOST_LIMITS.argsBytes + 1024 * 1024
								)
							)
						)
					)
				)
				.pipe(
					Effect.provideService(HttpPlatform.HttpPlatform, httpPlatform),
					Effect.provideService(Etag.Generator, etag)
				);
		})
	).pipe(Layer.provideMerge(NodeServices.layer));
