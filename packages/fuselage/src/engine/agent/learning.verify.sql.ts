// Statement case of `learning.sql.ts`: the work hints' statement, described against the reference schema.
import { recentWorkSql } from './learning.sql.ts';

export const cases = () => [
	{
		name: 'recent work',
		statement: recentWorkSql('0192e5b0-0000-7000-8000-000000000001', 'a'.repeat(64))
	}
];
