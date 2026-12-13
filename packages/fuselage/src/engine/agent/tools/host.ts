import { Effect, Predicate } from 'effect';
import { type Downloaded, type HostTool, type HostToolContext, Port } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { isList, isObj } from '../json.ts';
import { viaConnection } from './connection.ts';
import { FIXED_NAMES } from './definitions.ts';
import { conversationFiles, namedFiles, recordFile, storeFile } from './files.ts';
import { attach, err, mcpName, ok, validatorFor } from './helpers.ts';
import { jobId, JOBS } from './jobs.ts';
import {
	REJECTED,
	TOOL_NAME,
	ToolRejected,
	type AddTool,
	type AgentTool,
	type BoundTool,
	type HoldTool,
	type ToolContext
} from './types.ts';

export const isStudioAuthoringTool = (tool: HostTool): boolean =>
	tool.studio !== undefined || tool.behavior.source_edit === true;

export const bindContributedTools = Effect.fn('AgentTool.bindContributed')(function* (
	x: ToolContext,
	add: AddTool,
	hold: HoldTool,
	mcpEntries: Map<string, BoundTool>,
	agent: boolean,
	staff: boolean
) {
	const e = x.engine,
		a = x.authority;
	const activeBrowserTools = a.preview === undefined ? x.browser_tools : [];
	const task = x.audience === 'system';
	const authoringSession = task
		? x.draft !== undefined
		: x.inApp && staff && (x.draft !== undefined || (x.workspace !== undefined && a.admin));
	const isApprovalHostTool = (host: HostTool): boolean =>
		host.confirm !== undefined || host.studio === 'merge' || host.studio === 'rollback';
	const activeHostTools =
		task || (x.inApp && staff)
			? x.host_tools.filter(
					(host) =>
						(authoringSession || !isStudioAuthoringTool(host)) &&
						(!(x.child || task) || !isApprovalHostTool(host))
				)
			: [];

	const discovered = x.child
		? []
		: x.mcpTools.map((tool) => ({ tool, name: mcpName(tool.server, tool.name) }));
	const taken = new Map<string, number>();
	for (const name of [...activeBrowserTools, ...activeHostTools, ...discovered].map(
		(tool) => tool.name
	))
		taken.set(name, (taken.get(name) ?? 0) + 1);

	const rejected = (name: string, what: string) => {
		const reason = !TOOL_NAME.test(name)
			? 'unsupported'
			: FIXED_NAMES.has(name)
				? 'native'
				: (taken.get(name) ?? 0) > 1
					? 'shared'
					: undefined;
		return reason === undefined
			? Effect.succeed(false)
			: Effect.as(
					Effect.logWarning(
						new ToolRejected({
							tool: name,
							reason,
							message: `${what} is not offered as '${name}': ${REJECTED[reason]}`
						})
					),
					true
				);
	};

	for (const { tool, name } of discovered) {
		if (
			(yield* rejected(name, `MCP tool '${tool.name}' of ${tool.server}`)) ||
			!Predicate.isObject(tool.input)
		)
			continue;
		const definition: AgentTool = {
			name,
			description: tool.description,
			input: tool.input,
			caller: 'script',
			behavior: {}
		};
		if (!agent) continue;
		const schema = tool.input;
		add(
			{ ...definition, decode: Effect.succeed },
			function* (given) {
				const input = validatorFor(x.validators, schema)(given);
				if (typeof input === 'string') return err(input);
				const held = hold(definition.name, input, 'call an MCP tool');
				if (held) return held;
				const reply = yield* x.mcp.call(tool.server, tool.name, input, a);
				if (!isObj(reply) || reply['isError'] !== true) return ok(reply);
				// MCP may report a tool failure inside a successful transport response.
				const content = reply['content'];
				if (isList(content))
					for (const part of content)
						if (isObj(part) && part['type'] === 'text' && typeof part['text'] === 'string') {
							const reason = part['text'].slice(0, 512).trim();
							if (reason) return err(reason);
						}
				return err('The MCP tool reported failure. Check its effects before retrying.');
			},
			{},
			mcpEntries
		);
	}

	for (const host of [...activeBrowserTools, ...activeHostTools]) {
		const { name, description, input: schema, output, caller, behavior } = host;
		if (
			(yield* rejected(name, `host tool '${name}'`)) ||
			!Predicate.isObject(schema) ||
			// a system agent's task holds what its host offered it; a person holds what their policies name
			!(
				task ||
				a.admin ||
				host.everyone === true ||
				a.capabilities.tools.includes(name) ||
				(host.source === true && host.read_only === true)
			)
		)
			continue;
		const declared = output === undefined ? {} : { output };
		if (!(agent || host.read_only === true)) continue;
		add(
			{ name, description, input: schema, caller, behavior, ...declared, decode: Effect.succeed },
			function* (given, id) {
				const input = validatorFor(x.validators, schema)(given);
				if (typeof input === 'string') return err(input);
				const held =
					host.confirm?.(input) === true ? hold(name, input, `use ${name} this way`) : undefined;
				if (held !== undefined) return held;
				const files = host.files === true ? yield* conversationFiles(x, namedFiles(input)) : [];
				if (typeof files === 'string') return err(files);
				const shown: { name: string; mime: string; bytes: Uint8Array }[] = [],
					kept: Downloaded[] = [];
				const job = jobId();
				const context: HostToolContext = {
					actor: a.actor,
					conversation: x.conv.id,
					...(a.agent === undefined ? {} : { agent: a.agent }),
					turn: x.turn,
					call_id: id,
					job,
					...(x.question === undefined ? {} : { question: x.question }),
					attach: (file) => {
						attach(x.files, file);
						if (host.studio === 'view')
							shown.push({
								name: `${name}-${shown.length + 1}.${file.mime.split('/')[1] ?? 'png'}`,
								...file
							});
					},
					keep: (file) => kept.push(file),
					files: files.map((file) => [file.name, file.bytes] as const),
					scoped_requests: true,
					request: (integration, request, signal) =>
						Effect.runPromise(viaConnection(x, integration, request), { signal })
				};
				const offered = Effect.fnUntraced(function* (result: Json) {
					if (
						!Predicate.isObject(result) ||
						(kept.length === 0 && (shown.length === 0 || e.files === undefined))
					)
						return result;
					const storedFiles: Json[] = [];
					if (e.files !== undefined)
						for (const f of shown) storedFiles.push(yield* storeFile(x, e.files, f));
					for (const f of kept) storedFiles.push(yield* recordFile(x, f));
					return { ...result, files: storedFiles };
				});
				yield* x.jobs.add(
					name,
					Port.attempt(name, (signal) => host.call(input, context, signal)).pipe(
						Port.call(name, host.wall_ms ?? JOBS.hostMs),
						Effect.flatMap(offered)
					),
					{
						id: job,
						...(host.reports_end === true ? { reported: true } : {}),
						behavior,
						...(host.studio === undefined ? {} : { studio: host.studio }),
						alert: (jobIdStr: string, result: Json) =>
							`[job ${jobIdStr} finished] ${name}: ${JSON.stringify(result)}`
					}
				);
				const inline = yield* x.jobs.wait([job], x.inlineMs ?? JOBS.inlineMs);
				return ok(
					inline?.result ?? {
						job,
						note: 'Still running; keep working. Its result arrives by itself, or wait returns it.'
					}
				);
			},
			{
				...(host.studio === undefined ? {} : { studio: host.studio }),
				...(host.view === undefined ? {} : { view: (input: Json) => host.view?.(input) })
			}
		);
	}
});
