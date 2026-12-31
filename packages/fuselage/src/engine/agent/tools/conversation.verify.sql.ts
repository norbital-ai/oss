// Statement case of `conversation.sql.ts`: the statement of `wait`, described against the reference schema.
import { runsSql } from './conversation.sql.ts';

export const cases = () => [
	{ name: 'the runs waited for', statement: runsSql(['0192e5b0-0000-7000-8000-000000000001']) }
];
