// Statement cases of `decision.sql.ts`: each file-access check, described against the reference schema. The reference has
// no file field, so a conversation's `inputs` stands for one, as `readableFiles` itself reads it.
import {
	boundFilesSql,
	broughtBySql,
	holdersOfEachSql,
	holdersOfSql,
	notifiedSql,
	ownFilesSql,
	runsHoldingSql,
	sharedSql,
	storedFilesSql
} from './decision.sql.ts';
import type { EngineManifest } from './manifest.ts';

const FILE = '0192e5b0-0000-7000-8000-000000000001';
const FILES = JSON.stringify([FILE]);
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';

export const cases = (_m: EngineManifest) => [
	{ name: 'files a member was notified of', statement: notifiedSql(MEMBER, FILES) },
	{ name: 'the holders of one file', statement: holdersOfSql('sys_conversation', 'inputs', FILE) },
	{
		name: 'the holders of several files',
		statement: holdersOfEachSql('sys_conversation', 'inputs', FILES)
	},
	{ name: 'the messages that brought files', statement: broughtBySql(FILES) },
	{
		name: 'files shared in conversations',
		statement: sharedSql(FILES, MEMBER, true, false, 'sys_conversation.inputs')
	},
	{ name: 'runs whose output holds files', statement: runsHoldingSql('nightly', FILES, null, 100) },
	{ name: 'a member’s own files', statement: ownFilesSql(FILES, 'fuselage.$export', MEMBER) },
	{ name: 'files as stored', statement: storedFilesSql(FILES, MEMBER, true) },
	{ name: 'files a row holds', statement: boundFilesSql('sys_conversation', 'inputs', FILES) }
];
