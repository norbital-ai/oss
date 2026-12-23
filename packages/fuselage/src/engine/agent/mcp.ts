// The MCP servers a workspace's administrator added: `sys_integration` rows of the `mcp` kind, each one server reached
// through its link (`Drivers.request`). The link's provider holds the sign-ins and the tool definitions the
// administrator has seen. Decided here: who may use a server (administrators, and holders of a policy its row names),
// which of its tools a turn is offered (none the administrator has not seen, none they turned off), and which of those
// ask the person first (every tool that may change something, unless the administrator allowed it). A task nobody
// attends has no person to ask or to sign in: it uses the workspace's account only, and no tool that asks.
import { Effect, Option, Schema } from 'effect';
import {
	type Fenced,
	McpLinkAnswer,
	type McpLinkRequest,
	McpLinkTools,
	Port,
	type PortFailure,
	Unavailable
} from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { Authority } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import { Drivers } from '../ports.ts';
import { McpRule, ruleOf } from './mcp-rule.ts';

const Configuration = Schema.Struct({
	account: Schema.Literals(['workspace', 'personal']),
	policies: Schema.Array(Schema.String),
	tools: Schema.Record(Schema.String, McpRule)
});
type Configuration = typeof Configuration.Type;
const Row = Schema.Struct({ id: Schema.String, name: Schema.String, configuration: Schema.Json });

/** A server a caller may use: its row, and the name its tools carry (`tools.<server>__<tool>`). */
export type McpServer = {
	readonly instance: string;
	readonly server: string;
	/** The connection's own name, as its administrator wrote it. */
	readonly label: string;
};
/** One tool a turn is offered. */
export type McpTool = McpServer & {
	readonly name: string;
	readonly description: string;
	readonly input: Json;
	/** The person confirms each call. */
	readonly ask: boolean;
};

/** A row's name as a tool prefix: lower-case words joined by hyphens. */
const serverName = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '') || 'server';

/** A task nobody attends: an automation's agent, with no person to confirm a call. An administrator's task has them. */
const unattended = (authority: Authority): boolean =>
	authority.actor.kind === 'system' && !authority.admin;

/**
 * A member's own turn reaches a server they administer or hold a named policy for. A system agent reaches one on the
 * workspace's account, where no person's own sign-in is needed. An envoy's sender reaches none.
 */
const granted = (authority: Authority, configuration: Configuration): boolean =>
	(authority.actor.kind === 'member' ||
		(authority.actor.kind === 'system' && configuration.account === 'workspace')) &&
	(authority.admin || configuration.policies.some((policy) => authority.policies.includes(policy)));

const unavailable = (server: string, reason: string) =>
	new Unavailable({ facility: `mcp:${server}`, reason });

/** The connected MCP servers with their decoded configuration; a row whose configuration does not decode is skipped. */
const connected = (db: TenantDbShape) =>
	db
		.rows(Row, {
			text: `SELECT id::text AS id, name, configuration FROM sys_integration
				WHERE integration = 'mcp' AND owner IS NULL AND active AND status->>'state' = 'connected'
				ORDER BY name, id`,
			params: []
		})
		.pipe(
			Effect.map((rows) =>
				rows.flatMap((row) => {
					const configuration = Schema.decodeUnknownOption(Configuration)(row.configuration);
					return Option.isNone(configuration)
						? []
						: [
								{
									instance: row.id,
									server: serverName(row.name),
									label: row.name,
									configuration: configuration.value
								}
							];
				})
			)
		);

/** The servers `authority` may use. */
export const mcpServers = (
	db: TenantDbShape,
	authority: Authority
): Effect.Effect<readonly McpServer[], EngineError> =>
	connected(db).pipe(
		Effect.map((servers) =>
			servers
				.filter(({ configuration }) => granted(authority, configuration))
				.map(({ instance, server, label }) => ({ instance, server, label }))
		)
	);

/** The MCP servers of one turn or confirmed call. */
export const mcpConnections = Effect.fn('Mcp.connections')(function* (
	db: TenantDbShape,
	wallMs: number
) {
	const drivers = yield* Drivers;
	const ask = (instance: string, server: string, op: McpLinkRequest) =>
		drivers.request(instance, op).pipe(Port.call(`mcp:${server}.${op.op}`, wallMs));
	const tools = Effect.fn('Mcp.tools')(function* (authority: Authority) {
		const servers = (yield* connected(db)).filter(({ configuration }) =>
			granted(authority, configuration)
		);
		const lists = yield* Effect.forEach(
			servers,
			Effect.fnUntraced(function* ({ instance, server, label, configuration }) {
				// a server that does not answer is left out of this turn, with its failure logged
				const listed = yield* ask(instance, server, { op: 'tools' }).pipe(
					Effect.flatMap(Schema.decodeUnknownEffect(McpLinkTools)),
					Effect.tapCause(Effect.logWarning),
					Effect.option
				);
				if (Option.isNone(listed)) return [];
				return listed.value.tools.flatMap((tool): McpTool[] => {
					const rule = ruleOf(configuration.tools[tool.name], tool);
					return rule === 'off' || (rule === 'ask' && unattended(authority))
						? []
						: [
								{
									instance,
									server,
									label,
									name: tool.name,
									description: tool.description,
									input: tool.input,
									ask: rule === 'ask'
								}
							];
				});
			}),
			{ concurrency: 4 }
		);
		return lists.flat();
	});
	/**
	 * Calls a tool for `authority`. The row is read again: a grant, a choice or the connection itself may have changed
	 * since the tool was offered. A personal account's call that finds no sign-in answers where to make it.
	 */
	const call = Effect.fn('Mcp.call')(function* (
		tool: McpTool,
		input: { readonly [key: string]: Json },
		authority: Authority
	): Effect.fn.Return<typeof McpLinkAnswer.Type, PortFailure | Fenced | EngineError> {
		const now = (yield* connected(db)).find(({ instance }) => instance === tool.instance);
		if (now === undefined)
			return yield* unavailable(tool.server, 'the connection is not connected');
		if (!granted(authority, now.configuration))
			return yield* unavailable(tool.server, 'no access to this MCP server');
		const chosen = now.configuration.tools[tool.name];
		if (chosen === 'off') return yield* unavailable(tool.server, `${tool.name} is turned off`);
		if (unattended(authority) && (tool.ask || chosen === 'ask'))
			return yield* unavailable(tool.server, `${tool.name} asks a person first`);
		const answer = yield* ask(tool.instance, tool.server, {
			op: 'call',
			tool: tool.name,
			arguments: input,
			member: authority.actor.kind === 'member' ? authority.actor.id : null
		});
		return yield* Schema.decodeUnknownEffect(McpLinkAnswer)(answer).pipe(
			Effect.mapError(() => unavailable(tool.server, `${tool.name} answered something unreadable`))
		);
	});
	return { tools, call };
});
export type McpConnections = Effect.Success<ReturnType<typeof mcpConnections>>;
