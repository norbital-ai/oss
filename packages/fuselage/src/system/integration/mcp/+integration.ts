import { integration } from '../../../decl/runtime/integration.ts';

/**
 * An MCP server an administrator adds by its address. `account` says whose sign-in it uses: the workspace's one, or
 * each person's own. `policies` names whose holders Norbius may use it for (administrators always may). `tools` holds
 * the administrator's choice per tool (`ask`, `allow` or `off`); a tool it does not name asks unless the server marks
 * it as reading only. `plugin` is the plugin it was installed with, kept so that both are found together.
 */
export default integration('mcp', {
	description: 'An MCP server: the tools of another service, for Norbius.',
	driver: 'mcp',
	configuration: {
		url: { kind: 'text' },
		account: { kind: 'enum', values: ['workspace', 'personal'], default: 'workspace' },
		policies: { kind: 'text', many: true, default: [] },
		tools: { kind: 'json', default: {} },
		plugin: { kind: 'text', optional: true }
	}
});
