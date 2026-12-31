// Statement cases of `automations.sql.ts`: each statement of a script's runs, described against the reference schema.
import { runSql, scheduledBySql } from './automations.sql.ts';

const RUN = '0192e5b0-0000-7000-8000-000000000001';

export const cases = () => [
	{
		name: 'the runs a run scheduled',
		statement: scheduledBySql(RUN, '2026-09-25T10:00:00.000Z')
	},
	{ name: 'one run', statement: runSql(RUN) }
];
