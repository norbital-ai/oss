// Statement cases of `store.sql.ts`, described against the reference schema.
import { threadSql } from './store.sql.ts';

export const cases = () => [
	{
		name: "a conversation's thread",
		statement: threadSql(
			'0192e5b0-0000-7000-8000-000000000002',
			'0192e5b0-0000-7000-8000-000000000001'
		)
	}
];
