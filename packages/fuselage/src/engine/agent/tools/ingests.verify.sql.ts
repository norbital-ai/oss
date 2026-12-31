// Statement cases of `ingests.sql.ts`: each statement of a conversation's ingests, described against the reference
// schema.
import { commitSql, type Commit } from '../../db/captured.ts';
import { addIngestCommit, outputsSql, patchIngestCommit } from './ingests.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = () => [
	{ name: "a conversation's outputs", statement: outputsSql(CONVERSATION) },
	{
		name: 'an ingest changed',
		statement: committed(patchIngestCommit(CONVERSATION, 'o1', {}, { status: 'failed' }))
	},
	{
		name: 'an ingest started',
		statement: committed(addIngestCommit(CONVERSATION, { name: 'a.pdf' }, { status: 'ingesting' }))
	}
];
