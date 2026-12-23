// The MCP servers: declared at `src/agent/mcp/+<n>.mcp.ts`, reached through the host's `Mcp` port,
// authorized by a bearer token or OAuth client credentials the engine resolves from the workspace's secrets (the host
// holds the client). One session per server per turn; every call is a facility call under the 20 s tool wall. Discovery
// omits missing or unreachable servers with their typed failure logged and lists every allowed tool of the rest;
// secret-provider failures still fail discovery.
import { Array as Arr, Cache, Config, Effect, Equal, Option, Order, Predicate, Redacted, Result, Scope } from 'effect';
import { type McpServer, Port, type PortFailure, Unavailable } from '@norbital-ai/host-api';
import { Mcp, type McpSession } from '../ports.ts';
import type { EngineManifest } from '../manifest.ts';
import type { Json } from '../../decl/values.ts';
import { LIMITS, type Authority } from '../contracts.ts';

/** The workspace's secrets (URL, client ids, tokens, client secrets) by `SecretName`. */
export type McpHost = {
	secret(name: string): Effect.Effect<string | undefined, PortFailure>;
};
export type McpTool = { server: string; name: string; description: string; input: Json };

const granted = (authority: Authority, server: string) =>
	authority.admin || authority.capabilities.mcp.includes(server);

/** The servers a held policy's capabilities name (an administrator holds every declared one). */
export const mcpServers = (
	m: Pick<EngineManifest, 'mcp'>,
	a: Authority
): { name: string; description: string }[] =>
	Object.entries(m.mcp)
		.filter(([n]) => granted(a, n))
		.map(([name, s]) => ({ name, description: s.description }));

/** Sessions and their cache belong to the calling turn's scope. */
export const mcpSessions = Effect.fn('Mcp.sessions')(function* (
	m: Pick<EngineManifest, 'mcp'>,
	host: McpHost | undefined = undefined,
	wallMs: number = LIMITS.callMs.tool
) {
	const client = yield* Mcp;
	// a session acquired after the turn's scope closed is closed at once (a closed scope runs a new finalizer)
	const resources = yield* Scope.fork(yield* Scope.Scope, 'parallel');
	const closed = () => resources.state._tag === 'Closed';
	const unavailable = (server: string, reason: string) =>
		new Unavailable({ facility: `mcp:${server}`, reason });
	const secret = (name: string) =>
		host === undefined
			? Config.option(Config.Redacted(name)).pipe(
					Effect.map((value) => Option.getOrUndefined(Option.map(value, Redacted.value))),
					Effect.mapError(Port.failure('mcp.configuration'))
				)
			: host.secret(name);
	/** A configuration gap is an answer (kept by the cache); a secret provider's failure fails the lookup. */
	const resolve = Effect.fn('Mcp.resolve')(function* (
		server: string
	): Effect.fn.Return<Result.Result<McpServer, Unavailable>, PortFailure> {
		const gap = (reason: string) => Result.fail(unavailable(server, reason));
		const spec = m.mcp[server];
		if (spec === undefined) return gap('no MCP server is configured');
		const url = yield* secret(spec.url);
		if (!url) return gap(`${spec.url} is not set`);
		if (spec.auth === undefined) return Result.succeed({ url, headers: {} });
		if ('bearer' in spec.auth) {
			const bearer = yield* secret(spec.auth.bearer);
			return bearer
				? Result.succeed({ url, headers: {}, auth: { bearer } })
				: gap(`${spec.auth.bearer} is not set`);
		}
		const { client_id, client_secret, scopes } = spec.auth.oauth;
		const id = yield* secret(client_id),
			sec = client_secret === undefined ? undefined : yield* secret(client_secret);
		if (!id || !sec) return gap('the OAuth client credentials are not set');
		return Result.succeed({
			url,
			headers: {},
			auth: { client: { id, secret: sec, ...(scopes === undefined ? {} : { scopes }) } }
		});
	});
	type Connected = { readonly session: McpSession; readonly to: McpServer };
	const cache = yield* Cache.make({
		capacity: Math.max(1, Object.keys(m.mcp).length),
		lookup: Effect.fn('Mcp.connect')(function* (
			server: string
		): Effect.fn.Return<Result.Result<Connected, PortFailure>, PortFailure> {
			const resolved = yield* resolve(server);
			if (Result.isFailure(resolved)) return Result.fail(resolved.failure);
			const to = resolved.success;
			return yield* client.connect(to).pipe(
				Port.call(`mcp:${server}`, wallMs),
				Scope.provide(resources),
				Effect.map((session) => ({ session, to })),
				Effect.result
			);
		})
	});
	const changed = new Set<string>();
	// A grant can still exist when the endpoint or its credential changes. Never silently
	// route an already selected tool to a different connection in the same turn.
	const current = Effect.fn('Mcp.current')(function* (
		server: string
	): Effect.fn.Return<Result.Result<McpSession, PortFailure>, PortFailure> {
		const cached = yield* Cache.get(cache, server);
		if (Result.isFailure(cached)) return Result.fail(cached.failure);
		const now = yield* resolve(server);
		if (Result.isFailure(now) || !Equal.equals(now.success, cached.success.to)) changed.add(server);
		return changed.has(server) || closed()
			? Result.fail(unavailable(server, 'connection changed; start a new turn'))
			: Result.succeed(cached.success.session);
	});
	const allowed = (server: string, tool: string) => {
		const only = m.mcp[server]?.tools;
		return only === undefined || only.includes(tool);
	};
	const call = Effect.fn('Mcp.call')(function* (
		server: string,
		tool: string,
		input: Json,
		authority: Authority
	) {
		if (closed()) return yield* unavailable(server, 'the session scope is closed');
		// The session can outlive the grant that discovered this server.
		if (!granted(authority, server)) return yield* unavailable(server, 'no access to this MCP server');
		if (!allowed(server, tool))
			return yield* unavailable(server, `${tool} is not in the server's allowlist`);
		if (!Predicate.isObject(input))
			return yield* unavailable(server, 'tool arguments must be an object');
		const session = yield* Effect.fromResult(yield* current(server));
		return yield* session.call(tool, input).pipe(Port.call(`mcp:${server}.${tool}`, wallMs));
	});
	const tools = Effect.fn('Mcp.tools')(function* (authority: Authority) {
		const lists = yield* Effect.forEach(
			mcpServers(m, authority),
			Effect.fnUntraced(function* ({ name }: { readonly name: string }) {
				if (closed()) return yield* unavailable(name, 'the session scope is closed');
				const connected = yield* current(name);
				if (Result.isFailure(connected)) {
					yield* Effect.logWarning(connected.failure);
					return [];
				}
				const listed = yield* connected.success.tools.pipe(
					Port.call(`mcp:${name}`, wallMs),
					Effect.tapCause(Effect.logWarning),
					Effect.catch(() => Effect.succeed([]))
				);
				return Arr.sortWith(listed, (tool) => tool.name, Order.String)
					.filter((tool) => allowed(name, tool.name))
					.map((tool): McpTool => ({
						server: name,
						name: tool.name,
						description: tool.description,
						input: tool.input_schema
					}));
			}),
			{ concurrency: 4 }
		);
		// every allowed tool, the servers in declaration order and each one's tools by name: a server's `tools` allowlist
		// is what keeps a large server small
		return lists.flat();
	});
	return { tools, call };
});
export type McpSessions = Effect.Success<ReturnType<typeof mcpSessions>>;
