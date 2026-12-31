// Statement cases of `conversation.sql.ts`,
// described against the reference schema.
import { sent } from './commit.verify.sql.ts';
import { opened } from './conversation.sql.ts';
import {
	activeSql,
	childrenSql,
	claimChain,
	conversationChange,
	conversationSql,
	idleChain,
	releaseChain,
	resumeSql,
	setConversationSql,
	startSql,
	stopChain
} from './conversation.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const TURN = '0192e5b0-0000-7000-8000-000000000003';

export const cases = () => [
	{ name: 'opened', statement: sent(opened(CONVERSATION, 'hello')) },
	{
		name: 'set a column',
		statement: sent(conversationChange(setConversationSql(CONVERSATION, 'plan = $2::jsonb', '{}')))
	},
	{ name: 'conversation', statement: conversationSql(CONVERSATION) },
	{ name: 'start', statement: sent(conversationChange(startSql(CONVERSATION, {}))) },
	{ name: 'children', statement: childrenSql(CONVERSATION) },
	{ name: 'claim', statement: sent(claimChain(CONVERSATION, TURN, NOW)) },
	{ name: 'active', statement: activeSql(CONVERSATION, TURN) },
	{ name: 'release', statement: sent(releaseChain(CONVERSATION, TURN, NOW)) },
	{ name: 'idle', statement: sent(idleChain(CONVERSATION, TURN, false)) },
	{ name: 'idle while nothing waits', statement: sent(idleChain(CONVERSATION, TURN, true)) },
	{ name: 'stop', statement: sent(stopChain(CONVERSATION)) },
	{ name: 'resume', statement: sent(conversationChange(resumeSql(CONVERSATION))) }
];
