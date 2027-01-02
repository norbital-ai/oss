// Statement cases of `messages.sql.ts`, described against the reference schema.
import type { MessageCommit } from './commit.sql.ts';
import { sent } from './commit.verify.sql.ts';
import {
	cancelQueuedCommit,
	diedJobsCommit,
	discardSql,
	dropJobSql,
	insertCommit,
	lateJobCommit,
	messageChange,
	openJobSql,
	orphanedJobsSql,
	runJobsSql,
	tellJobCommit,
	transcriptPageSql,
	wholeTranscriptSql
} from './messages.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';
const NOTE = { conversation: CONVERSATION, role: 'system', content: { text: 'note' } } as const;
const committed = ({ chain, source }: MessageCommit) => sent(chain, source);

export const cases = () => [
	{ name: 'cancel what waits', statement: committed(cancelQueuedCommit(CONVERSATION)) },
	{ name: 'discard', statement: committed(messageChange(discardSql(MESSAGE))) },
	{ name: 'transcript', statement: wholeTranscriptSql(CONVERSATION) },
	{ name: 'transcript page', statement: transcriptPageSql(CONVERSATION, { before: 9, limit: 5 }) },
	{ name: 'insert', statement: committed(insertCommit(NOTE)) },
	{
		name: 'insert with files',
		statement: committed(insertCommit({ ...NOTE, files: [{ id: 'file' }] }))
	},
	{ name: 'open a job', statement: openJobSql(CONVERSATION, null, 'job', 'Export', []) },
	{
		name: 'open a job that follows runs',
		statement: openJobSql(CONVERSATION, null, 'job', 'automation tally', [MESSAGE])
	},
	{ name: 'drop a job', statement: dropJobSql(MESSAGE) },
	{ name: "tell a job's line", statement: committed(tellJobCommit(MESSAGE, NOTE)) },
	{ name: 'jobs that followed runs', statement: runJobsSql() },
	{
		name: 'a late job',
		statement: committed(lateJobCommit(MESSAGE, { text: 'done', meta: { tag: 'note' } }))
	},
	{ name: 'jobs that died', statement: committed(diedJobsCommit()) },
	{ name: 'orphaned jobs', statement: orphanedJobsSql() }
];
