// Statement cases of `throttle.sql.ts`: each of the smart throttle's statements, described against the reference schema.
import { commitSql } from '../db/captured.ts';
import type { Chain } from '../write/sql.ts';
import { agentCommit } from './commit.sql.ts';
import { personMessage } from './queue.ts';
import {
	backstopChain,
	burstSql,
	holdChain,
	overChain,
	postCommit,
	releaseChain
} from './throttle.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';
const POSTED = {
	conversation: CONVERSATION,
	text: 'Hello',
	as: { member: MEMBER },
	author: MEMBER
};
const FILE = {
	id: '0192e5b0-0000-7000-8000-000000000003',
	name: 'a.csv',
	mime: 'text/csv',
	size: 2
};
const CHARGED = {
	charges: [{ rule: 'chat', bucket: MEMBER, windowMs: 60_000, limit: 10 }],
	now: Date.parse(NOW)
};

const committed = (chain: Chain, source?: string) => {
	const commit = agentCommit(chain, source);
	return commitSql(commit.chain, commit.select);
};
const posted = ({ chain, source }: ReturnType<typeof postCommit>) => committed(chain, source);

export const cases = () => [
	{ name: 'a burst recorded', statement: committed(backstopChain(CONVERSATION, NOW)) },
	{ name: 'a burst held', statement: committed(holdChain(CONVERSATION, NOW)) },
	{ name: 'a burst released', statement: committed(releaseChain(CONVERSATION, NOW)) },
	{ name: 'a burst over', statement: committed(overChain(CONVERSATION)) },
	{ name: 'a burst read', statement: burstSql(CONVERSATION) },
	{
		name: 'a message posted',
		statement: posted(postCommit(personMessage(POSTED, 'pending'), undefined, NOW))
	},
	{
		name: 'a charged message posted',
		statement: posted(postCommit(personMessage(POSTED, 'pending'), CHARGED, NOW))
	},
	{
		name: 'a message posted with a file',
		statement: posted(
			postCommit(personMessage({ ...POSTED, files: [FILE] }, 'pending'), undefined, NOW)
		)
	}
];
