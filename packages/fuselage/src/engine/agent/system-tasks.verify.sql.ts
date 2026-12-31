// Statement cases of `system-tasks.sql.ts`, described against the reference schema.
import { startedSql, steeredSql, workerSql } from './system-tasks.sql.ts';

export const cases = () => [
	{ name: 'started', statement: startedSql('0192e5b0-0000-7000-8000-000000000001') },
	{ name: 'steered', statement: steeredSql('0192e5b0-0000-7000-8000-000000000004') },
	{ name: 'worker', statement: workerSql('task:nightly') }
];
