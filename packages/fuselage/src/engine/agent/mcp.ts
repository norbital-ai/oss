// MCP servers available to a turn: workspace-owned `mcp` rows (`owner IS NULL`, policy-checked,
// shared workspace sign-in) plus, on interactive internal-staff turns when `AgentSettings.personal_mcp`
// is enabled, that member's own connected `personal_mcp` rows (`owner = actor.id`).
// System agents and Envoys never load `personal_mcp`; Envoys never load MCP servers.
// Slug collisions between workspace and personal servers qualify the personal server as `personal_<slug>`.
import { Effect, Option, Predicate, Schema } from 'effect';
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
import type { Authority, CrossAnswer } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import { Drivers } from '../ports.ts';
import { McpRule, ruleOf } from './mcp-rule.ts';
import { agentSettings } from './settings.ts';

const WorkspaceConfiguration = Schema.Struct({
	policies: Schema.Array(Schema.String),
	tools: Schema.Record(Schema.String, McpRule)
});
const PersonalConfiguration = Schema.Struct({
	tools: Schema.Record(Schema.String, McpRule)
});
const Row = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	integration: Schema.Literals(['mcp', 'personal_mcp']),
	owner: Schema.NullOr(Schema.String),
	configuration: Schema.Json
});

/** A server a caller may use: its row, scope, and the slug a call of its tools gives (`mcp { server }`). */
export type McpServer = {
	readonly instance: string;
	readonly server: string;
	/** The connection's own name. */
	readonly label: string;
	readonly scope: 'workspace' | 'personal';
};
/** One tool a turn is offered. */
export type McpTool = McpServer & {
	readonly name: string;
	readonly description: string;
	readonly input: Json;
	/** The person confirms each call. */
	readonly ask: boolean;
};

type LoadedServer = McpServer & {
	readonly owner: string | null;
	readonly policies: readonly string[];
	readonly tools: Readonly<Record<string, McpRule>>;
};

/** A row's name as a call gives it: lower-case words joined by `_`. */
const serverName = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_|_$/g, '') || 'server';

/** A task nobody attends: an automation's agent, with no person to confirm a call. An administrator's task has them. */
const unattended = (authority: Authority): boolean =>
	authority.actor.kind === 'system' && !authority.admin;

/** Interactive internal staff member: the only actor eligible for `personal_mcp`. */
const personalOwnerOf = (authority: Authority): string | null =>
	authority.actor.kind === 'member' && !authority.actor.external ? authority.actor.id : null;

const granted = (authority: Authority, server: LoadedServer): boolean => {
	if (server.scope === 'personal') {
		const owner = personalOwnerOf(authority);
		return owner !== null && server.owner === owner;
	}
	return (
		(authority.actor.kind === 'member' || authority.actor.kind === 'system') &&
		(authority.admin || server.policies.some((policy) => authority.policies.includes(policy)))
	);
};

const unavailable = (server: string, reason: string) =>
	new Unavailable({ facility: `mcp:${server}`, reason });

/**
 * Connected MCP servers visible to `authority`: workspace `mcp` servers plus, for interactive internal
 * staff when `AgentSettings.personal_mcp === true`, that member's connected `personal_mcp` servers.
 * Personal slugs that collide with a workspace slug are qualified as `personal_<slug>`.
 */
const connectedFor = Effect.fnUntraced(function* (
	db: TenantDbShape,
	authority: Authority,
	only?: string
) {
	const personalOwner = personalOwnerOf(authority);
	const allowPersonal = personalOwner !== null && (yield* agentSettings(db)).personal_mcp === true;
	const rows = yield* db.rows(Row, {
		text: `SELECT id::text AS id, name, integration, owner::text AS owner, configuration FROM sys_integration
			WHERE state = 'connected'
			  AND ((integration = 'mcp' AND owner IS NULL)
			    OR ($1::boolean AND integration = 'personal_mcp' AND owner = $2::text))
			  AND ($3::text IS NULL OR id = $3::text)
			ORDER BY (owner IS NOT NULL), name, id`,
		params: [allowPersonal, personalOwner, only ?? null]
	});
	const workspace: LoadedServer[] = [];
	const personal: LoadedServer[] = [];
	for (const row of rows) {
		if (row.integration === 'mcp' && row.owner === null) {
			const config = Schema.decodeUnknownOption(WorkspaceConfiguration)(row.configuration);
			if (Option.isNone(config)) continue;
			const server: LoadedServer = {
				instance: row.id,
				server: serverName(row.name),
				label: row.name,
				scope: 'workspace',
				owner: null,
				policies: config.value.policies,
				tools: config.value.tools
			};
			if (granted(authority, server)) workspace.push(server);
		} else if (row.integration === 'personal_mcp' && row.owner !== null && allowPersonal) {
			const config = Schema.decodeUnknownOption(PersonalConfiguration)(row.configuration);
			if (Option.isNone(config)) continue;
			const server: LoadedServer = {
				instance: row.id,
				server: serverName(row.name),
				label: row.name,
				scope: 'personal',
				owner: row.owner,
				policies: [],
				tools: config.value.tools
			};
			if (granted(authority, server)) personal.push(server);
		}
	}
	const workspaceSlugs = new Set(workspace.map((s) => s.server));
	const qualifiedPersonal = personal.map((s) =>
		workspaceSlugs.has(s.server) ? { ...s, server: `personal_${s.server}` } : s
	);
	return [...workspace, ...qualifiedPersonal];
});

/** The servers `authority` may use. */
export const mcpServers = (
	db: TenantDbShape,
	authority: Authority
): Effect.Effect<readonly McpServer[], EngineError> =>
	connectedFor(db, authority).pipe(
		Effect.map((servers) =>
			servers.map(({ instance, server, label, scope }) => ({ instance, server, label, scope }))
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
	/** A server's tools that are not turned off, as the server lists them now. */
	const listed = Effect.fnUntraced(function* ({
		instance,
		server,
		label,
		scope,
		tools: configured
	}: LoadedServer) {
		const { tools } = yield* ask(instance, server, { op: 'tools' }).pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(McpLinkTools))
		);
		return tools.flatMap((tool): McpTool[] => {
			const rule = ruleOf(configured[tool.name], tool);
			return rule === 'off'
				? []
				: [
						{
							instance,
							server,
							label,
							scope,
							name: tool.name,
							description: tool.description,
							input: tool.input,
							ask: rule === 'ask'
						}
					];
		});
	});
	const tools = Effect.fn('Mcp.tools')(function* (authority: Authority) {
		const lists = yield* Effect.forEach(
			yield* connectedFor(db, authority),
			(server) =>
				// a server that does not answer is left out of this turn, with its failure logged
				listed(server).pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.orElseSucceed((): McpTool[] => [])
				),
			{ concurrency: 4 }
		);
		return lists.flat().filter((tool) => !tool.ask || !unattended(authority));
	});
	/**
	 * Calls a tool for `authority`. The row is read again: a grant, a choice, `AgentSettings.personal_mcp`,
	 * or the connection itself may have changed since the tool was offered.
	 */
	const call = Effect.fn('Mcp.call')(function* (
		tool: McpTool,
		input: { readonly [key: string]: Json },
		authority: Authority
	): Effect.fn.Return<typeof McpLinkAnswer.Type, PortFailure | Fenced | EngineError> {
		const [now] = yield* connectedFor(db, authority, tool.instance);
		if (now === undefined)
			return yield* unavailable(tool.server, 'the connection is not connected or not permitted');
		const chosen = now.tools[tool.name];
		if (chosen === 'off') return yield* unavailable(tool.server, `${tool.name} is turned off`);
		if (unattended(authority) && (tool.ask || chosen === 'ask'))
			return yield* unavailable(tool.server, `${tool.name} asks a person first`);
		const answer = yield* ask(tool.instance, tool.server, {
			op: 'call',
			tool: tool.name,
			arguments: input
		});
		return yield* Schema.decodeUnknownEffect(McpLinkAnswer)(answer).pipe(
			Effect.mapError(() => unavailable(tool.server, `${tool.name} answered something unreadable`))
		);
	});
	/**
	 * `ctx.request(<a server's id>, { tool, input })` in a run: no person is there to be asked, so a tool that asks one is
	 * refused, whoever's write the run follows.
	 */
	const request = Effect.fn('Mcp.request')(function* (
		instance: string,
		op: Json,
		authority: Authority
	): Effect.fn.Return<CrossAnswer, PortFailure | EngineError> {
		const [server] = yield* connectedFor(db, authority, instance);
		if (server === undefined || server.scope !== 'workspace')
			return yield* unavailable(
				instance,
				'the server is not connected or its settings name none of these policies'
			);
		const offered = yield* listed(server).pipe(
			Effect.catchTag('SchemaError', () =>
				unavailable(server.server, 'its list of tools is unreadable')
			)
		);
		const asked = toolAsked(offered, op);
		// the compiler holds the request's shape, so this is a tool the server no longer offers, or its administrator turned off
		if (typeof asked === 'string') return yield* unavailable(server.server, asked);
		if (asked.tool.ask)
			return yield* unavailable(
				server.server,
				`${asked.tool.name} asks a person first, and none attends this run`
			);
		return toolAnswer(asked.tool, yield* call(asked.tool, asked.input, authority));
	});
	return { tools, call, request };
});
export type McpConnections = Effect.Success<ReturnType<typeof mcpConnections>>;

const ToolRequest = Schema.Struct({
	tool: Schema.String,
	input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
});
/** The one of a server's tools a `ctx.request` names, with its input; why there is none otherwise. */
export const toolAsked = (
	offered: readonly McpTool[],
	op: Json
): { readonly tool: McpTool; readonly input: { readonly [key: string]: Json } } | string => {
	const asked = Schema.decodeUnknownOption(ToolRequest)(op, { onExcessProperty: 'error' }),
		tool = Option.isNone(asked) ? undefined : offered.find(({ name }) => name === asked.value.tool);
	return Option.isNone(asked) || tool === undefined
		? `An MCP server's request is { tool, input? }, the tool one of: ${offered.map(({ name }) => name).join(', ') || 'none it offers'}.`
		: { tool, input: asked.value.input ?? {} };
};
const Failed = Schema.Struct({ isError: Schema.Literal(true) });
const Part = Schema.Struct({ text: Schema.String });
/** What a server said failed inside a successful transport response. */
const failureIn = (result: Json): string => {
	const parts =
		Predicate.isObject(result) && Array.isArray(result['content']) ? result['content'] : [];
	return (
		parts
			.filter(Schema.is(Part))
			.map(({ text }) => text.slice(0, 512).trim())
			.find((reason) => reason !== '') ??
		'The MCP tool reported failure. Check its effects before retrying.'
	);
};
/** A tool's reply as a request answers it: what the tool says failed fails the request. */
export const toolAnswer = (_tool: McpTool, reply: McpLinkAnswer): CrossAnswer =>
	Schema.is(Failed)(reply.result)
		? { ok: false, error: { kind: 'upstream', message: failureIn(reply.result) } }
		: { ok: true, value: reply.result };
