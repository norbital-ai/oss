// Statement cases of `outbound.sql.ts`, described against the reference schema.
import { sendingInstanceSql } from './outbound.sql.ts';

export const cases = () => [
	{
		name: 'the instance a message goes to',
		statement: sendingInstanceSql('0192e5b0-0000-7000-8000-000000000001')
	}
];
