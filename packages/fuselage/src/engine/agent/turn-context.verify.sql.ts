// Statement cases of `turn-context.sql.ts`, described against the reference schema.
import { sent } from './commit.verify.sql.ts';
import { conversationChange } from './conversation.sql.ts';
import {
	heardSinceSql,
	historySql,
	languageChoicesSql,
	messagesSql,
	newestSenderSql,
	outputSql,
	planSql,
	saidSql
} from './turn-context.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';

export const cases = () => [
	{ name: 'messages', statement: messagesSql('m.id = $1', MESSAGE) },
	{ name: 'heard since', statement: heardSinceSql(CONVERSATION) },
	{ name: 'newest sender', statement: newestSenderSql(CONVERSATION, null) },
	{ name: 'language choices', statement: languageChoicesSql('u1', CONVERSATION) },
	{ name: 'language choices on no page', statement: languageChoicesSql('u1', null) },
	{ name: 'said', statement: saidSql(CONVERSATION, null, 20) },
	{ name: 'output', statement: outputSql(CONVERSATION, 'call') },
	{ name: 'history', statement: historySql('invoice', CONVERSATION, null, 20, null) },
	{ name: 'plan', statement: sent(conversationChange(planSql(CONVERSATION, '{}'))) }
];
