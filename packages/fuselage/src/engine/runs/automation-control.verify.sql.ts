// Statement cases of `automation-control.sql.ts`, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import { disableCommit, enableCommit } from './automation-control.sql.ts';

const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = () => [
	{
		name: 'an automation turned off',
		statement: committed(disableCommit('nightly', '2026-09-25T10:00:00.000Z'))
	},
	{ name: 'an automation turned on', statement: committed(enableCommit('nightly')) }
];
