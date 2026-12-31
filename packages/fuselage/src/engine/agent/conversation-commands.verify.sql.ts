// Statement cases of `conversation-commands.sql.ts`, described against the reference schema.
import { sent } from './commit.verify.sql.ts';
import { conversationChange } from './conversation.sql.ts';
import {
	archiveSql,
	discardPlanSql,
	familySql,
	modelSql,
	noticeCommit,
	removeChain,
	removeMessagesSql,
	startPlanSql
} from './conversation-commands.sql.ts';
import { messageChange } from './messages.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';

export const cases = () => {
	const notice = noticeCommit({ conversation: CONVERSATION, text: 'done', id: 'job' }, 'done'),
		removed = messageChange(removeMessagesSql(CONVERSATION));
	return [
		{ name: 'notice', statement: sent(notice.chain, notice.source) },
		{ name: 'model', statement: sent(conversationChange(modelSql(CONVERSATION, 'default'))) },
		{
			name: 'start the plan',
			statement: sent(conversationChange(startPlanSql(CONVERSATION, '{}')))
		},
		{
			name: 'discard the plan',
			statement: sent(conversationChange(discardPlanSql(CONVERSATION)))
		},
		{ name: 'archive', statement: sent(conversationChange(archiveSql(CONVERSATION, true))) },
		{ name: 'unarchive', statement: sent(conversationChange(archiveSql(CONVERSATION, false))) },
		{ name: 'family', statement: familySql(CONVERSATION) },
		{ name: 'remove the messages', statement: sent(removed.chain, removed.source) },
		{ name: 'remove', statement: sent(removeChain(CONVERSATION)) }
	];
};
