// The statements that decide access to a conversation (`callables.ts`), described by `callables.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';
import { sharedConversations } from './conversation-list.ts';
import { CONVERSATION_COLUMNS } from './conversation.sql.ts';

/** One conversation, if the caller may see it. */
export const visibleConversationSql = (
	id: string,
	admin: boolean,
	member: string | null,
	staff: boolean
): Sql =>
	sql(
		`SELECT ${CONVERSATION_COLUMNS} FROM sys_conversation c WHERE c.id = $1 AND
			((c.integration IS NULL AND c.owner IS NOT NULL AND ($2 OR c.owner = $3)) OR
			${sharedConversations({ member: '$3', admin: '$2', staff: '$4' })})`,
		id,
		admin,
		member,
		staff
	);

/** The conversation a message is in. */
export const messageConversationSql = (message: string): Sql =>
	sql('SELECT conversation FROM sys_message WHERE id = $1', message);
