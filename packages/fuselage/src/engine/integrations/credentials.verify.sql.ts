// Statement cases of `credentials.sql.ts`: each of the sealed credentials' statements, described against the reference
// schema.
import { loadSql, readSql, takeSql, writeSql } from './credentials.sql.ts';

const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const SEALED = [{ name: 'token', sealed: 'x' }];
const ROW = {
	integration: 'mail',
	owner: null,
	active: true,
	configuration: {},
	import_start: null
};

export const cases = () => [
	{ name: 'load', statement: loadSql(INSTANCE) },
	...takeSql(INSTANCE, 'e2', { epoch: 'e1', row: ROW, sealed: SEALED }).map((statement, index) => ({
		name: `take, statement ${index + 1}`,
		statement
	})),
	{ name: 'read', statement: readSql(INSTANCE) },
	{ name: 'write', statement: writeSql(INSTANCE, 'e1', SEALED, ['old'], 'e2', true) }
];
