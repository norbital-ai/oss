// `mcp`: a call of a tool of the MCP servers the workspace's administrator added. One tool of the model's own for all of
// them, whatever they hold: the catalogue names each server on one line, and `describe_workspace` answers what a server
// or a tool of it takes.
import { isJsonObject } from '@norbital-ai/store';
import { Effect, Predicate } from 'effect';
import type { Json } from '../../../decl/values.ts';
import type { ToolAnswer } from '../ai.ts';
import {
	approver,
	awaiting,
	isListed,
	type ListedTool,
	type McpTool,
	silence,
	toolAnswer
} from '../mcp.ts';
import type { McpServerLine } from './catalogue.ts';
import type { Consent } from './consent.ts';
import { mcpTool } from './definitions.ts';
import { before, err, ok, validatorFor } from './helpers.ts';
import type { AddTool, ToolContext } from './types.ts';

/** A server's tools that wait for their approval: how many are new and how many changed, their names, and who approves. */
const waitingOf = (held: readonly McpTool[]): McpServerLine['waiting'] => {
	const waiting = held.filter((one) => one._tag === 'Waiting'),
		[first] = waiting;
	if (first === undefined) return undefined;
	const counted = (['new', 'changed'] as const).flatMap((state) => {
		const count = waiting.filter((one) => one.state === state).length;
		return count === 0 ? [] : [`${count} ${state}`];
	});
	return {
		said: counted.join(', '),
		names: waiting.map(({ name }) => name).sort(),
		once: approver(first)
	};
};
/** Each server that answered with the names of its tools, in one order whatever order it lists them in: its line reads the same every turn. */
export const mcpServersOf = (tools: readonly McpTool[]): readonly McpServerLine[] =>
	[
		...Map.groupBy(
			tools.filter((tool) => tool._tag !== 'Silent'),
			({ server }) => server
		)
	].flatMap(([server, held]) => {
		const [first] = held;
		if (first === undefined) return [];
		const names = held.filter(isListed).map(({ name }) => name);
		return [{ server, label: first.label, tools: names.sort(), waiting: waitingOf(held) }];
	});
/** The lines of the servers that did not answer, by catalogue key, for a conversation told no other line of them yet. */
export const silentLines = (tools: readonly McpTool[]): Readonly<Record<string, string>> =>
	Object.fromEntries(
		tools.flatMap((one) =>
			one._tag === 'Silent'
				? [[`mcp:${one.server}`, `${one.server} (${one.label}) — does not answer now`] as const]
				: []
		)
	);

const noServer = (tools: readonly McpTool[], server: string): string =>
	`No MCP server '${server}'. Yours: ${[...new Set(tools.map((one) => one.server))].join(', ') || 'none'}.`;
/** The one tool a server's name and its own mean, or why there is none: connections that share a name are never picked between. */
const named = (tools: readonly McpTool[], server: string, name: string): ListedTool | string => {
	const held = tools.filter((tool) => tool.server === server);
	const [tool, other] = held.filter(isListed).filter((one) => one.name === name);
	if (other !== undefined)
		return `Two connections are named '${server}': an administrator renames one of them in Settings.`;
	if (tool !== undefined) return tool;
	if (held.some((one) => one._tag === 'Silent')) return silence(server);
	const waiting = held.filter((one) => one._tag === 'Waiting').find((one) => one.name === name);
	if (waiting !== undefined) return awaiting(waiting);
	return held.length === 0
		? noServer(tools, server)
		: `${server} has no tool '${name}': describe_workspace 'mcp:${server}' lists its tools.`;
};
/** A tool whole, as its server describes it and its input. */
const toolCard = ({ server, name, description, input }: ListedTool): string =>
	`mcp { server: ${JSON.stringify(server)}, tool: ${JSON.stringify(name)}, input } — ${description.trim()}\ninput: ${JSON.stringify(input)}`;

/** As many of a server's tools as one answer lists: words after the server's name narrow the rest. */
const LISTED = 40;
const SUMMARY_CHARS = 160;
const summary = (text: string): string =>
	text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 1)}…` : text;
/**
 * `mcp:<server>`: its tools, a line each with what it does, those that hold every word after the name
 * (`mcp:github pull request`): a server with hundreds is read a few at a time. `mcp:<server>.<tool>`: that tool whole.
 */
export function mcpReport(all: readonly McpTool[], asked: string): string {
	const [subject = '', ...words] = asked.slice('mcp:'.length).trim().split(/\s+/),
		dot = subject.indexOf('.'),
		server = dot === -1 ? subject : subject.slice(0, dot);
	if (dot !== -1) {
		const tool = named(all, server, subject.slice(dot + 1));
		return typeof tool === 'string' ? tool : toolCard(tool);
	}
	const held = all.filter((tool) => tool.server === server),
		waiting = waitingOf(held),
		tools = held
			.filter(isListed)
			.toSorted((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
	const [first] = held;
	if (first === undefined) return noServer(all, server);
	if (held.every((one) => one._tag === 'Silent')) return silence(server);
	const wanted = words.map((word) => word.toLowerCase());
	const matched = tools.filter(({ name, description }) => {
		const text = `${name} ${description}`.toLowerCase();
		return wanted.every((word) => text.includes(word));
	});
	const lines = matched
		.slice(0, LISTED)
		.map(({ name, description }) => `- ${name} — ${summary(before(description, '\n').trim())}`);
	const more = matched.length - lines.length;
	return [
		`${first.label}: ${matched.length} of ${tools.length} tools${wanted.length === 0 ? '' : ` hold '${words.join(' ')}'`}. describe_workspace 'mcp:${server}.<tool>' gives one's input.`,
		...lines,
		...(more > 0
			? [
					`${more} more: put words after the server's name to narrow them ('mcp:${server} <words>').`
				]
			: []),
		...(waiting === undefined
			? []
			: [
					`${waiting.said}, waiting for approval: ${waiting.names.join(', ')}. Each runs once ${waiting.once}.`
				])
	].join('\n');
}

/** Calls a tool with input its server's own schema admits; `hold` is the person's yes, where the tool asks for one. */
export const useTool = Effect.fnUntraced(function* (
	x: ToolContext,
	tool: ListedTool,
	given: Json | undefined,
	hold: (input: Json) => ToolAnswer | undefined
) {
	if (!Predicate.isObject(tool.input))
		return err(`${tool.name} of ${tool.label} declares no input.`);
	const input = validatorFor(x.validators, tool.input)(given);
	if (typeof input === 'string') return err(`${input}\n${toolCard(tool)}`);
	if (!isJsonObject(input)) return err('input is an object.');
	const held = tool.ask ? hold(input) : undefined;
	if (held) return held;
	const answer = toolAnswer(tool, yield* x.mcp.call(tool, input, x.authority));
	if (answer.ok) return ok(answer.value);
	return err(answer.error.kind === 'unavailable' ? answer.error.reason : answer.error.message);
});

export function bindMcp(x: ToolContext, add: AddTool, consent: Consent): void {
	if (x.child || x.mcpTools.length === 0) return;
	add(mcpTool, function* (asked) {
		const tool = named(x.mcpTools, asked.server, asked.tool);
		if (typeof tool === 'string') return err(tool);
		return yield* useTool(x, tool, asked.input, (input) =>
			consent.hold(mcpTool.name, { ...asked, input }, 'call an MCP tool that asks first')
		);
	});
}
