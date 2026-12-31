// Statement cases of `read-file.sql.ts`: each statement of `read_file`, described against the reference schema.
import { attachedSql, versionsSql } from './read-file.sql.ts';

export const cases = () => [
	{
		name: "a file's versions",
		statement: versionsSql('0192e5b0-0000-7000-8000-000000000001', 'a.csv')
	},
	{ name: 'the files attached', statement: attachedSql('0192e5b0-0000-7000-8000-000000000002') }
];
