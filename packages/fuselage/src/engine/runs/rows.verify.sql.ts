// Statement cases of `rows.sql.ts`, described against the reference schema.
import type { Authority } from '../contracts.ts';
import { queueAutomationsSql, runListSql } from './rows.sql.ts';

const MEMBER: Authority = {
	key: 'k',
	actor: {
		kind: 'member',
		id: '0199a000-0000-7000-8000-00000000000a',
		email: 'a@example.com',
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		admin: false,
		party: null
	},
	admin: false,
	policies: ['p'],
	models: {},
	automations: ['nightly'],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: []
};

export const cases = () => [
	{ name: 'a page of runs', statement: runListSql(MEMBER, { automation: 'nightly' }, null, 100) },
	...queueAutomationsSql(['nightly']).map((statement, index) => ({
		name: `the queue's automations, statement ${index + 1}`,
		statement
	}))
];
