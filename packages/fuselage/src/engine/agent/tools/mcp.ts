// `mcp`: a call of a tool of the MCP servers the workspace's administrator added. One tool of the model's own for all of
// them, whatever they hold: the catalogue names each server on one line, and `describe_workspace` answers what a server
// or a tool of it takes.
import { Predicate } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { isList, isObj } from '../json.ts';
import type { McpTool } from '../mcp.ts';
import type { McpServerLine } from './catalogue.ts';
import type { Consent } from './consent.ts';
import { mcpTool } from './definitions.ts';
import { before, err, ok, validatorFor } from './helpers.ts';
import type { AddTool, ToolContext } from './types.ts';

/** Each server with the names of its tools, in one order whatever order it lists them in: its line reads the same every turn. */
export const mcpServersOf = (tools: readonly McpTool[]): readonly McpServerLine[] =>
	[...Map.groupBy(tools, ({ server }) => server)].flatMap(([server, held]) => {
		const [first] = held;
		return first === undefined
			? []
			: [{ server, label: first.label, tools: held.map(({ name }) => name).sort() }];
	});

/** The one tool a server's name and its own mean, or why there is none: connections that share a name are never picked between. */
const named = (tools: readonly McpTool[], server: string, name: string): McpTool | string => {
	const held = tools.filter((tool) => tool.server === server);
	const [tool, other] = held.filter((one) => one.name === name);
	if (other !== undefined)
		return `Two connections are named '${server}': an administrator renames one of them in Settings.`;
	if (tool !== undefined) return tool;
	return held.length === 0
		? `No MCP server '${server}'. Yours: ${mcpServersOf(tools).map((one) => one.server).join(', ') || 'none'}.`
		: `${server} has no tool '${name}': describe_workspace 'mcp:${server}' lists its tools.`;
};
/** A tool whole, as its server describes it and its input. */
const toolCard = ({ server, name, description, input }: McpTool): string =>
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
	const tools = all
		.filter((tool) => tool.server === server)
		.toSorted((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
	const [first] = tools;
	if (first === undefined) return `No MCP server named '${server}' that you can use.`;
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
			? [`${more} more: put words after the server's name to narrow them ('mcp:${server} <words>').`]
			: [])
	].join('\n');
}

const textOf = (part: Json): string =>
	isObj(part) && part['type'] === 'text' && typeof part['text'] === 'string' ? part['text'] : '';
/** What a server said failed inside a successful transport response. */
const failureIn = ({ content = [] }: { readonly [key: string]: Json }): string => {
	const reasons = isList(content) ? content.map((part) => textOf(part).slice(0, 512).trim()) : [];
	return (
		reasons.find((reason) => reason !== '') ??
		'The MCP tool reported failure. Check its effects before retrying.'
	);
};

export function bindMcp(x: ToolContext, add: AddTool, consent: Consent): void {
	if (x.mode !== 'agent' || x.child || x.mcpTools.length === 0) return;
	add(mcpTool, function* (asked) {
		const tool = named(x.mcpTools, asked.server, asked.tool);
		if (typeof tool === 'string') return err(tool);
		if (!Predicate.isObject(tool.input)) return err(`${tool.name} of ${tool.label} declares no input.`);
		const input = validatorFor(x.validators, tool.input)(asked.input);
		if (typeof input === 'string') return err(`${input}\n${toolCard(tool)}`);
		if (!isObj(input)) return err('input is an object.');
		const held = tool.ask
			? consent.hold(mcpTool.name, { ...asked, input }, 'call an MCP tool that asks first')
			: undefined;
		if (held) return held;
		const reply = yield* x.mcp.call(tool, input, x.authority);
		if ('sign_in' in reply)
			return err(
				`${tool.label} takes each person's own sign-in. Give the person this link to sign in, then call it again: ${reply.sign_in}`
			);
		const { result } = reply;
		return isObj(result) && result['isError'] === true ? err(failureIn(result)) : ok(result);
	});
}
