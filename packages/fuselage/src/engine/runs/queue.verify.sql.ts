// Statement cases of `queue.sql.ts`, described against the reference schema.
import { retryOnlySql } from './queue.sql.ts';

const RUN = '0192e5b0-0000-7000-8000-000000000001';

export const cases = () => [
	{
		name: 'a retry of what is still owed',
		statement: retryOnlySql(RUN, ['n1'], { sent: 1, failed: 0 })
	}
];
