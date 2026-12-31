// Statement cases of `memory-upkeep.sql.ts`: each of the upkeep pass's statements, described against the reference schema.
import {
	obsoleteSql,
	recordConceptsSql,
	relatedSql,
	supersedeSql,
	unreadSql
} from './memory-upkeep.sql.ts';

const NOTE = { id: '0192e5b0-0000-7000-8000-000000000001', revision: 1, owner: null };
const BY = { id: '0192e5b0-0000-7000-8000-000000000002', revision: 2 };

export const cases = () => [
	{ name: 'a note no longer relevant', statement: obsoleteSql(NOTE) },
	{ name: 'a note superseded', statement: supersedeSql(NOTE, BY, null) },
	{ name: 'a note merged into another', statement: supersedeSql(NOTE, BY, 'Net 60') },
	{ name: 'the notes to review', statement: unreadSql() },
	{ name: 'the notes related to them', statement: relatedSql([NOTE.id]) },
	{
		name: 'the concepts recorded',
		statement: recordConceptsSql([{ id: NOTE.id, revision: 1, concepts: ['payment terms'] }])
	}
];
