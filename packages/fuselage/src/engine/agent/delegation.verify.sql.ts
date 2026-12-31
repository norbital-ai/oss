// Statement cases of `delegation.sql.ts`, described against the reference schema.
import { reportWaitsSql } from './delegation.sql.ts';

export const cases = () => [
	{ name: 'a report waits', statement: reportWaitsSql('0192e5b0-0000-7000-8000-000000000001') }
];
