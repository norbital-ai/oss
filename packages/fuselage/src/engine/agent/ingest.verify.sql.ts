// Statement cases of `ingest.sql.ts`: each of the ingest cache's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import { stashCommit, storedIngestSql } from './ingest.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const SHA = 'a'.repeat(64);
const INDEX = {
	id: '0192e5b0-0000-7000-8000-000000000001',
	name: `ingest/${SHA}/index.json`,
	mime: 'application/json',
	size: 2,
	key: 'k',
	sha256: SHA
};
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = () => [
	{ name: 'a stored ingest', statement: storedIngestSql(`ingest/${SHA}/`) },
	{ name: 'an ingest stored', statement: committed(stashCommit([INDEX], NOW, null)) }
];
