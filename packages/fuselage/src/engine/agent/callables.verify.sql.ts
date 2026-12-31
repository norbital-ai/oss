// Statement cases of `callables.sql.ts`, described against the reference schema.
import { messageConversationSql, visibleConversationSql } from './callables.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';
const MEMBER = '0192e5b0-0000-7000-8000-00000000000a';

export const cases = () => [
	{
		name: 'a conversation its caller may see',
		statement: visibleConversationSql(CONVERSATION, false, MEMBER, true)
	},
	{ name: "a message's conversation", statement: messageConversationSql(MESSAGE) }
];
