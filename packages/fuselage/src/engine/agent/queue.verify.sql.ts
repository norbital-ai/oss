// Statement cases of `queue.sql.ts`, described against the reference schema.
import type { MessageCommit } from './commit.sql.ts';
import { sent } from './commit.verify.sql.ts';
import { personMessage, SCHEDULED_RUN } from './queue.ts';
import {
	dueCommit,
	editCommit,
	finishedCommit,
	postCommit,
	queuedSql,
	removeChain,
	reorderChain,
	scheduleCommit,
	storedSql,
	supersededSql,
	waitingSql
} from './queue.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';
const TURN = '0192e5b0-0000-7000-8000-000000000003';
const AS = { member: '0192e5b0-0000-7000-8000-00000000000a' };
const POST = { conversation: CONVERSATION, as: AS, text: 'hello' };
const FILES = [{ id: 'file' }];
const CHARGED = {
	now: Date.parse(NOW),
	charges: [{ rule: 'messages', bucket: 'member', limit: 10, windowMs: 60_000 }]
};
const committed = ({ chain, source }: MessageCommit) => sent(chain, source);
const posted = (o: Parameters<typeof postCommit>[0]) =>
	committed(postCommit(o, personMessage(o, 'queued'), NOW));
const scheduled = (o: Parameters<typeof scheduleCommit>[0]) =>
	committed(scheduleCommit(o, personMessage(o, 'scheduled'), SCHEDULED_RUN));

export const cases = () => [
	{ name: 'stored', statement: storedSql(MESSAGE) },
	{ name: 'waiting', statement: waitingSql(CONVERSATION) },
	{ name: 'post', statement: posted(POST) },
	{ name: 'post with files', statement: posted({ ...POST, files: FILES }) },
	{ name: 'post charged', statement: posted({ ...POST, charged: CHARGED }) },
	{ name: 'post an answer', statement: posted({ ...POST, question: MESSAGE }) },
	{
		name: 'post for a visitor',
		statement: posted({ ...POST, as: { run: TURN, policies: [], visitor: true } })
	},
	{ name: 'schedule for a time', statement: scheduled({ ...POST, at: NOW }) },
	{ name: 'schedule for the finish', statement: scheduled({ ...POST, at: null }) },
	{ name: 'schedule with files', statement: scheduled({ ...POST, at: NOW, files: FILES }) },
	{ name: 'schedule charged', statement: scheduled({ ...POST, at: NOW, charged: CHARGED }) },
	{ name: 'due', statement: committed(dueCommit(CONVERSATION, MESSAGE, NOW)) },
	{ name: 'finished', statement: committed(finishedCommit(CONVERSATION, TURN)) },
	{
		name: 'edit',
		statement: committed(
			editCommit({ id: MESSAGE, conversation: CONVERSATION }, 'hello', AS, null, FILES)
		)
	},
	{ name: 'superseded', statement: supersededSql(MESSAGE) },
	{ name: 'remove', statement: sent(removeChain(CONVERSATION, MESSAGE, SCHEDULED_RUN)) },
	{ name: 'queued among', statement: queuedSql(CONVERSATION, [MESSAGE]) },
	{ name: 'reorder', statement: sent(reorderChain(CONVERSATION, [MESSAGE])) }
];
