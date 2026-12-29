/// <reference types="node" />
// `fuselage dev` untethered: the workspace's `norbital.host.ts` (or `--host=<file>`) default-exports every facility
// (`satisfies Facilities`) and optionally its `serving` parts. Each build is migrated on the host's own database and
// served through `serve_release` on host-api's `node_guests` runner, the calls fuselage-server makes: integration links,
// `activate` (whose needs check is the only gate), deadline wakes and crons. The internal SPA is served from source by a
// Vite dev server, so a page edit is a hot update; a model edit rebuilds the manifest and guest only.
import { Effect, FiberSet, FileSystem, Path, Scope, ScopedRef } from 'effect';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { clientDevServer } from '../compiler/artifact/client.ts';
import { fileURLToPath } from 'node:url';
import {
	artifact_port,
	builtIn,
	builtNames,
	folderScripts,
	folderSources,
	installed,
	lang_tool,
	load_host,
	node_guests,
	typesClient,
	typing_port,
	workspaceFiles
} from '@norbital-ai/host-api/node';
import { DOCS_DIR } from '@norbital-ai/fuselage/docs';
import { call, serve_release, node_ports } from '@norbital-ai/fuselage/tooling';
import { HOST_API } from '@norbital-ai/fuselage/host-api';
import { client_page } from '@norbital-ai/host-api';
import { buildWorkspace, ToolFailure, watchWorkspace, type Built, type Log } from './build.ts';

/**
 * `fuselage dev` tethered (no host file), the process `env start` runs per template: the realm's watcher hands each build to
 * the callback this returns. The internal SPA is served from source by a Vite dev server on loopback under
 * `/__fuselage/dev/<directory>/`, recorded in `.norbital/dev.json` with the build it serves (`artifact`). Local Colony
 * serves that build's document from it and proxies its modules and hot-update socket to it, so a page or component
 * edit is a hot update in the open tab; the bundle's client is kept (`spaServed`), so its digest does not move. Any
 * other edit is a new digest Colony cuts over to. The record is removed when the process ends.
 */
export const tethered = Effect.fn('fuselage.tethered')(function* (root: string, log: Log) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path,
		scope = yield* Effect.scope;
	const base = `/__fuselage/dev/${path.basename(root)}/`,
		record = path.join(root, '.norbital', 'dev.json');
	let client: Effect.Success<ReturnType<typeof clientDevServer>> | undefined;
	const server = createServer((request, response) => {
		if (client === undefined) return response.writeHead(503).end();
		if (request.url === base)
			return response
				.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
				.end(client.document);
		client.middlewares(request, response, () => response.writeHead(404).end());
	});
	yield* Effect.acquireRelease(
		Effect.callback<void, ToolFailure>((resume) => {
			server.once('error', (cause) =>
				resume(
					Effect.fail(new ToolFailure({ message: 'The page dev server could not listen.', cause }))
				)
			);
			server.listen(0, '127.0.0.1', () => resume(Effect.void));
		}),
		() =>
			Effect.callback<void>((resume) => {
				server.closeAllConnections();
				server.close(() => resume(Effect.void));
			})
	);
	const address = server.address();
	const origin = `http://127.0.0.1:${address !== null && typeof address === 'object' ? address.port : 0}`;
	yield* Effect.addFinalizer(() =>
		fs
			.remove(record, { force: true })
			.pipe(
				Effect.catchTag('PlatformError', (error) =>
					error.reason._tag === 'NotFound' ? Effect.void : Effect.logWarning(error)
				)
			)
	);
	return (built: Built) =>
		Effect.gen(function* () {
			const manifest = built.artifact.manifest;
			if (client === undefined)
				client = yield* clientDevServer(
					root,
					built.files,
					manifest,
					path.join(built.artifact.dir, 'client'),
					built.artifact.artifact.name,
					server,
					base
				);
			else yield* client.refresh(built.files, manifest);
			// replaced whole: Colony never reads half a record
			yield* fs.writeFileString(
				`${record}.next`,
				JSON.stringify({ origin, base, artifact: built.artifact.artifact.hash })
			);
			yield* fs.rename(`${record}.next`, record);
		}).pipe(
			Effect.catch((error) => Effect.sync(() => log(String(error)))),
			Effect.provideService(Scope.Scope, scope),
			Effect.provideService(FileSystem.FileSystem, fs),
			Effect.provideService(Path.Path, path)
		);
});

/** The one environment this process serves. */
const SCOPE = 'dev';
export const dev = Effect.fn('fuselage.dev')(function* (
	root: string,
	hostFile: string,
	options: { readonly port: number; readonly log: Log }
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const io = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
	const { facilities, serving } = yield* load_host(hostFile);
	const public_url = `http://127.0.0.1:${options.port}`;
	const native = node_ports();
	const guests = node_guests();
	// both are read as they are asked for: an edit changes the source, and a build the names it is typed with
	const types = yield* typesClient(),
		packages = installed(path.join(root, 'node_modules')),
		sources = folderSources();
	const typing = typing_port(types, folderScripts(SCOPE, builtIn(root), packages));
	const source = builtNames(builtIn(root)).pipe(
		Effect.flatMap((names) => workspaceFiles(root, names)),
		Effect.flatMap((files) => Effect.map(packages, (set) => sources(SCOPE, files, set)))
	);
	const watching = {
		log: options.log,
		spaServed: true
	};
	/** One build, migrated on the host's database and served; closed when the next one replaces it. */
	const activated = (built: Built) =>
		Effect.gen(function* () {
			const release = {
				id: built.artifact.artifact.hash,
				artifact: artifact_port(built.artifact.dir, fileURLToPath(DOCS_DIR))
			};
			const branch = yield* call((signal) =>
				HOST_API.branch(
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
			const served = yield* serve_release({
				scope: SCOPE,
				release,
				public_url,
				facilities,
				serving: {
					...serving,
					host_tools: async (authority, subject) => [
						lang_tool(types, source, authority),
						...(typeof serving.host_tools === 'function'
							? await serving.host_tools(authority, subject)
							: (serving.host_tools ?? []))
					]
				},
				// the untethered loop runs guest code as fuselage-server does: `node:vm` contexts in this process
				guests,
				native,
				typing,
				workspace: { name: built.artifact.artifact.name, handle: built.artifact.artifact.handle },
				admit: (work) => work,
				log: options.log
			});
			return { ...served, built, release };
		}).pipe(
			Effect.mapError(
				(cause) => new ToolFailure({ message: 'The build could not be activated.', cause })
			)
		);
	const first = yield* buildWorkspace(root, watching);
	const active = yield* ScopedRef.fromAcquire(activated(first));
	const server = createServer();
	const client = yield* clientDevServer(
		root,
		first.files,
		first.artifact.manifest,
		path.join(first.artifact.dir, 'client'),
		first.artifact.artifact.name,
		server,
		'/'
	);
	// Fuselage's routes first, then the release's own files (brand icons, public page entries); a document is the SPA's
	const handleWeb = (request: Request, address: string): Effect.Effect<Response, never> =>
		Effect.gen(function* () {
			const { workspace, links, built, release } = yield* ScopedRef.get(active);
			const pathname = new URL(request.url).pathname;
			const response = yield* pathname.startsWith('/hooks/integration/') ||
			pathname === '/hooks/oauth/callback'
				? call(() => links.hook(request))
				: pathname === '/__fuselage/integrations' ||
					  pathname.startsWith('/__fuselage/integrations/')
					? call(() => links.admin(request))
					: call(
							async (signal) =>
								(await workspace.handle(request, { address })) ??
								(await workspace.render(request, { address, signal }))
						);
			if (response !== null) return response;
			const page = yield* client_page(built.artifact.dir, pathname);
			if (page === undefined) return new Response(null, { status: 404 });
			if (page.document) {
				const csp = yield* call((signal) => HOST_API.frame_policy(release, pathname, { signal }));
				return new Response(client.document, {
					status: 200,
					headers: { ...page.headers, 'content-security-policy': csp }
				});
			}
			const bytes = yield* fs.readFile(page.file);
			return new Response(new Uint8Array(bytes), { status: 200, headers: page.headers });
		}).pipe(
			Effect.catch((error) =>
				Effect.succeed(
					Response.json(
						{
							error: {
								code: 'internal',
								message: error instanceof Error ? error.message : String(error)
							}
						},
						{ status: 500 }
					)
				)
			),
			Effect.provide(io)
		);
	const runHandler = yield* FiberSet.makeRuntimePromise<never>();
	const toWebRequest = async (incoming: IncomingMessage): Promise<Request> => {
		const url = new URL(incoming.url ?? '/', public_url);
		const headers = new Headers();
		for (const [k, v] of Object.entries(incoming.headers)) {
			if (v === undefined) continue;
			if (Array.isArray(v)) for (const item of v) headers.append(k, item);
			else headers.set(k, v);
		}
		const method = incoming.method ?? 'GET';
		if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers });
		const chunks: Buffer[] = [];
		for await (const chunk of incoming) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		return new Request(url, { method, headers, body: Buffer.concat(chunks) });
	};
	const writeWebResponse = async (web: Response, res: ServerResponse): Promise<void> => {
		const outHeaders: Record<string, string | string[]> = {};
		web.headers.forEach((value, key) => {
			const existing = outHeaders[key];
			if (existing === undefined) outHeaders[key] = value;
			else if (Array.isArray(existing)) existing.push(value);
			else outHeaders[key] = [existing, value];
		});
		res.writeHead(web.status, outHeaders);
		if (web.body === null) {
			res.end();
			return;
		}
		const reader = web.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				res.write(value);
			}
		} finally {
			reader.releaseLock();
			res.end();
		}
	};
	// Vite answers its own module, asset and hot-update requests; everything else is Fuselage's
	server.on('request', (request, response) =>
		client.middlewares(request, response, () => {
			void (async () => {
				const webReq = await toWebRequest(request);
				const webRes = await runHandler(
					handleWeb(webReq, request.socket.remoteAddress ?? '127.0.0.1')
				);
				await writeWebResponse(webRes, response);
			})().catch((cause: unknown) => {
				if (!response.headersSent) response.writeHead(500);
				response.end(cause instanceof Error ? cause.message : String(cause));
			});
		})
	);
	yield* Effect.acquireRelease(
		Effect.callback<void, ToolFailure>((resume) => {
			server.once('error', (cause) =>
				resume(
					Effect.fail(new ToolFailure({ message: `Port ${options.port} is unavailable.`, cause }))
				)
			);
			server.listen(options.port, '127.0.0.1', () => resume(Effect.void));
		}),
		() =>
			Effect.callback<void>((resume) => {
				server.closeAllConnections();
				server.close(() => resume(Effect.void));
			})
	);
	options.log(`dev ready (untethered, ${hostFile}): ${public_url}`);
	yield* watchWorkspace(
		root,
		watching,
		(next) =>
			client.refresh(next.files, next.artifact.manifest).pipe(
				Effect.andThen(ScopedRef.set(active, activated(next))),
				Effect.tap(() => Effect.sync(() => options.log('reloaded'))),
				Effect.catch((error) => Effect.sync(() => options.log(String(error)))),
				Effect.provide(io)
			),
		first
	).pipe(Effect.forkScoped);
});
