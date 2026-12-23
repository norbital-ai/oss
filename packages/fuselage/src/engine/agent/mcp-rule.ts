// How one tool of an MCP server runs, as the engine decides it and the connection's settings show it.
import { Schema } from 'effect';
import type { McpLinkTool } from '@norbital-ai/host-api';

/** The administrator's choice for one tool. */
export const McpRule = Schema.Literals(['ask', 'allow', 'off']);
export type McpRule = typeof McpRule.Type;

/**
 * A new tool is not offered before the administrator has seen it, and a changed one asks whatever was chosen for it.
 * Otherwise the administrator's choice decides; without one, a tool the server marks as reading only runs and any
 * other asks, since only what may change something needs a person's word.
 */
export const ruleOf = (
	chosen: McpRule | undefined,
	tool: Pick<McpLinkTool, 'state' | 'read_only'>
): McpRule =>
	tool.state === 'new' || chosen === 'off'
		? 'off'
		: tool.state === 'changed'
			? 'ask'
			: (chosen ?? (tool.read_only ? 'allow' : 'ask'));
