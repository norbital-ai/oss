// Statement cases of `completion-notice.sql.ts`, described against the reference schema.
import { sent } from './commit.verify.sql.ts';
import { subscribeSql, touchSql, unsubscribeSql } from './completion-notice.sql.ts';
import { conversationChange } from './conversation.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-00000000000a';

export const cases = () => [
	{ name: 'touch', statement: sent(conversationChange(touchSql(CONVERSATION))) },
	{ name: 'on', statement: subscribeSql(CONVERSATION, MEMBER) },
	{ name: 'off', statement: unsubscribeSql(CONVERSATION, MEMBER) }
];
