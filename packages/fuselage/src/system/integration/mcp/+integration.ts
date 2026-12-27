import { integration } from '../../../decl/runtime/integration.ts';

/**
 * A workspace MCP server an administrator adds by its address. Uses the workspace's shared sign-in.
 * `policies` names whose holders Norbius may use it for (administrators always may). `tools` holds
 * the administrator's choice per tool (`ask`, `allow` or `off`); a tool it does not name asks unless the server marks
 * it as reading only. `plugin` is the plugin it was installed with, kept so that both are found together.
 */
export default integration('mcp', {
	description: 'A workspace MCP server: external tools shared with permitted members in Norbius.',
	driver: 'mcp',
	configuration: {
		url: { kind: 'text' },
		policies: { kind: 'text', many: true, default: [] },
		tools: { kind: 'json', default: {} },
		plugin: { kind: 'text', optional: true }
	}
});
