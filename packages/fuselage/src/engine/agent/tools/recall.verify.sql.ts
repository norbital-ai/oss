// Statement case of `recall.sql.ts`: the statement of `read_messages`, described against the reference schema.
import { conversationInputsSql } from './recall.sql.ts';

export const cases = () => [
	{
		name: "conversations' inputs",
		statement: conversationInputsSql(['0192e5b0-0000-7000-8000-000000000001'])
	}
];
