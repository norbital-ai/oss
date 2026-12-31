// Statement cases of `rollback.sql.ts`: each of a rollback's own reads, described against the reference schema.
import { lastRevisionsSql, probeSql } from './rollback.sql.ts';

const RECORD = '0192e5b0-0000-7000-8000-000000000001';

export const cases = () => [
	{
		name: 'past rows against the live ones',
		statement: probeSql('orders', 'uuid', [{ id: RECORD, past: { title: 'A' } }])
	},
	{ name: 'the last revisions', statement: lastRevisionsSql([{ c: 'orders', id: RECORD }]) }
];
