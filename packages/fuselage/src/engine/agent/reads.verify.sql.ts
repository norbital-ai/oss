// Statement cases of `reads.sql.ts`: each of the panel's and the inbox's reads, described against the reference schema.
import { conversationsSql, messagesSql, noticesSql, sessionSql, unreadSql } from './reads.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';
const ENVOY = '0192e5b0-0000-7000-8000-000000000003';

export const cases = () => [
	{ name: 'a transcript', statement: messagesSql(CONVERSATION, undefined) },
	{ name: 'a transcript from a row on', statement: messagesSql(CONVERSATION, 4) },
	{ name: 'a conversation beside its rows', statement: sessionSql(CONVERSATION, MEMBER) },
	{ name: "a member's list", statement: conversationsSql({ member: MEMBER }, false, true) },
	{
		name: "a member's archived list",
		statement: conversationsSql({ member: MEMBER, archived: true }, false, true)
	},
	{
		name: 'one conversation of the list',
		statement: conversationsSql({ member: MEMBER, id: CONVERSATION }, false, true)
	},
	{
		name: "the workspace's list",
		statement: conversationsSql({ member: MEMBER, workspace: true }, true, true)
	},
	{
		name: "the workspace's list, none archived",
		statement: conversationsSql({ member: MEMBER, workspace: true, archived: false }, true, true)
	},
	{
		name: "an envoy's sessions",
		statement: conversationsSql({ member: MEMBER, envoy: ENVOY }, true, true)
	},
	{
		name: "an envoy's archived session",
		statement: conversationsSql(
			{ member: MEMBER, envoy: ENVOY, id: CONVERSATION, archived: true },
			true,
			true
		)
	},
	{ name: "a member's notices", statement: noticesSql(MEMBER) },
	{ name: 'how many are unread', statement: unreadSql(MEMBER) }
];
