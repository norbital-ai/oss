// Statement cases of `read-guards.sql.ts` and of the baseline `read-guards.ts` builds, described against the reference
// schema.
import { preparedReadSql } from './read-guards.sql.ts';
import { readGuardBaseline } from './read-guards.sql.ts';

const REQUEST = '0192e5b0-0000-7000-8000-000000000001';
const read = { text: 'SELECT title FROM orders WHERE title = $1', params: ['A'] };
const guards = {
	sourceEpoch: 'e1',
	tables: ['orders'],
	fingerprints: [{ sql: read, digest: 'd' }]
};

export const cases = () => [
	{ name: 'a prepared read', statement: preparedReadSql(read) },
	{ name: 'a first baseline', statement: readGuardBaseline(REQUEST, guards, 'e1') },
	{ name: 'a refreshed baseline', statement: readGuardBaseline(REQUEST, guards, 'e1', 'k') },
	{
		name: 'a baseline of no read',
		statement: readGuardBaseline(REQUEST, { ...guards, fingerprints: [] }, 'e1')
	},
	{ name: 'a baseline of no stored request', statement: readGuardBaseline('none', guards, 'e1') }
];
