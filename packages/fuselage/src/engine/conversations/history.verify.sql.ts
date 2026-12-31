// Statement cases of `history.sql.ts`: each of the message timeline's statements, described against the reference schema.
import { instanceExistsSql, instanceMessagesSql } from './history.sql.ts';

const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';

export const cases = () => [
	{ name: 'the instance exists', statement: instanceExistsSql(INSTANCE) },
	{ name: 'a page of its messages', statement: instanceMessagesSql(INSTANCE, '42') }
];
