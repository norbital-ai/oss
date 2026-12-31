// Statement case of `mcp.sql.ts`: the MCP servers' statement, described against the reference schema.
import { connectedSql } from './mcp.sql.ts';

export const cases = () => [
	{
		name: 'the connected servers',
		statement: connectedSql(true, '0192e5b0-0000-7000-8000-000000000001', undefined)
	}
];
