// Statement cases of `describe.sql.ts`: each statement of `describe_workspace`, described against the reference schema.
import {
	envoyChannelsSql,
	envoysSql,
	mcpInstancesSql,
	sharedConnectionsSql,
	teamsSql
} from './describe.sql.ts';

export const cases = () => [
	{
		name: 'the shared connections',
		statement: sharedConnectionsSql(undefined, undefined, undefined)
	},
	{ name: 'the envoys', statement: envoysSql() },
	{ name: "the envoys' channels", statement: envoyChannelsSql() },
	{ name: 'the teams', statement: teamsSql() },
	{ name: "the workspace's MCP servers", statement: mcpInstancesSql() }
];
