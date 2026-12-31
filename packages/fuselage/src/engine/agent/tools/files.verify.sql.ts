// Statement cases of `files.sql.ts`: each statement of a conversation's stored files, described against the reference
// schema.
import { commitSql, type Commit } from '../../db/captured.ts';
import {
	fileStandingSql,
	inputFileSql,
	inputFilesSql,
	recordFileCommit,
	registeredSql,
	sourceFileSql
} from './files.sql.ts';

const FILE = '0192e5b0-0000-7000-8000-000000000001';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000002';
const MEMBER = '0192e5b0-0000-7000-8000-000000000003';
const NOW = '2026-09-25T10:00:00.000Z';
const MADE = { name: 'a.csv', mime: 'text/csv', bytes: 2, sha256: 'a'.repeat(64), key: 'k' };
const LISTED = { id: FILE, name: 'a.csv', mime: 'text/csv', size: 2 };
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = () => [
	{ name: 'a file with its hash', statement: sourceFileSql(FILE) },
	{ name: 'what a file is to a conversation', statement: fileStandingSql(FILE, CONVERSATION) },
	{
		name: 'whether an output is filed',
		statement: registeredSql(FILE, MEMBER, MADE, CONVERSATION)
	},
	{
		name: 'an output filed',
		statement: committed(recordFileCommit(FILE, MADE, NOW, MEMBER, CONVERSATION, LISTED))
	},
	{ name: 'the files a run is handed', statement: inputFilesSql([FILE], MEMBER, CONVERSATION) },
	{ name: 'one file a run is handed', statement: inputFileSql(FILE) }
];
