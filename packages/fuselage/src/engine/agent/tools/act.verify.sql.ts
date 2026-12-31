// Statement case of `act.sql.ts`: the statement of a script's writes, described against the reference schema.
import { queuedRunsSql } from './act.sql.ts';

export const cases = () => [
	{
		name: 'the runs a write queued',
		statement: queuedRunsSql(['0192e5b0-0000-7000-8000-000000000001'])
	}
];
