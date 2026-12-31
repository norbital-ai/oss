// Statement cases of `lifecycle.sql.ts`, described against the reference schema.
import { sent } from './commit.verify.sql.ts';
import { conversationChange } from './conversation.sql.ts';
import {
	answeredSql,
	consumeNoticesSql,
	endedRunsSql,
	noticeChain,
	releaseSql,
	reportedSql,
	settleSql,
	standInChain,
	unreportedSql
} from './lifecycle.sql.ts';
import { messageChange } from './messages.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const RUN = '0192e5b0-0000-7000-8000-000000000004';
const MEMBER = '0192e5b0-0000-7000-8000-00000000000a';

export const cases = () => {
	const unreported = messageChange(unreportedSql());
	return [
		{ name: "a report's rows", statement: reportedSql(CONVERSATION) },
		{ name: "a notice's rows", statement: answeredSql(CONVERSATION) },
		{ name: 'interrupted confirmations', statement: sent(unreported.chain, unreported.source) },
		{ name: 'consume the notices', statement: consumeNoticesSql(CONVERSATION, NOW) },
		{
			name: 'notice',
			statement: sent(
				noticeChain(CONVERSATION, NOW, {
					title: 'Norbius finished',
					body: 'Your request is complete.',
					i18n: { title: { key: 'Norbius finished' } },
					link: { path: '/', label: 'Open conversation' },
					recipients: [{ id: MEMBER, once: 'agent-done' }]
				})
			)
		},
		{ name: 'release', statement: sent(conversationChange(releaseSql([CONVERSATION]))) },
		{ name: 'ended runs', statement: endedRunsSql([RUN]) },
		{ name: 'settle', statement: sent(conversationChange(settleSql(CONVERSATION, null))) },
		{ name: 'stand in', statement: sent(standInChain(CONVERSATION, NOW)) }
	];
};
