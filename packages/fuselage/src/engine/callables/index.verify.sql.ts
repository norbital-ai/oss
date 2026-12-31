// Statement cases of `index.sql.ts`: each of the callables' statements, described against the reference schema.
import { commitSql } from '../db/captured.ts';
import { startCommit, storedOutcomeSql } from './index.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const start = startCommit({
	automation: 'nightly',
	runs: [{ id: '0192e5b0-0000-7000-8000-000000000001', input: {} }],
	due: NOW,
	depth: 0,
	actor: 'member:u1',
	starter: null,
	trigger: { kind: 'system', cause: 'schedule', key: null, at: NOW },
	charge: { rule: 'start:nightly:30/min', bucket: 'member:u1', limit: 30, windowMs: 60_000 },
	now: Date.parse(NOW)
});

export const cases = () => [
	{ name: 'the stored outcome of a key', statement: storedOutcomeSql('k', 'd') },
	{ name: 'a start', statement: commitSql(start.chain, start.select) }
];
