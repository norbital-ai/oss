import { integration } from '../../../decl/runtime/integration.ts';

/**
 * A personal MCP server an internal staff member adds by its address (`owner = actor.id`).
 * Strictly private to its owner: uses only that member's sign-in and is never available to other members,
 * Envoys, or system agents.
 */
export default integration('personal_mcp', {
	description: 'Your own MCP server: external tools available only in your Norbius conversations.',
	driver: 'mcp',
	scope: 'personal',
	configuration: {
		url: { kind: 'text' },
		tools: { kind: 'json', default: {} },
		plugin: { kind: 'text', optional: true }
	}
});
