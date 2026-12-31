// Statement case of `connection.sql.ts`: the statement of a request through a connection, described against the
// reference schema.
import { usableConnectionsSql } from './connection.sql.ts';

export const cases = () => [
	{
		name: 'the connections a member may use',
		statement: usableConnectionsSql(
			'github',
			'0192e5b0-0000-7000-8000-000000000001',
			true,
			undefined
		)
	}
];
