// Statement cases of `lock.sql.ts`: each of the approval lock's own reads, described against the reference schema.
import { heldModelsSql, holdersSql } from './lock.sql.ts';

const RECORD = '0192e5b0-0000-7000-8000-000000000001';

export const cases = () => [
	{
		name: 'who holds a record',
		statement: holdersSql([['orders', RECORD]], ['t1'], 'u1', 'member:u1', null)
	},
	{ name: 'the models held', statement: heldModelsSql() }
];
