// Statement cases of `links.sql.ts`: each of the integration links' statements, described against the reference schema.
import {
	holdingSql,
	instancesSql,
	ownerSql,
	reconciledSql,
	reconcilingSql,
	rowSql,
	seenThreadsSql,
	storedThreadsSql
} from './links.sql.ts';

const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';

export const cases = () => [
	{ name: 'row', statement: rowSql(INSTANCE) },
	{ name: 'reconciling', statement: reconcilingSql(INSTANCE, '2026-09-25T10:00:00.000Z') },
	{ name: 'reconciled', statement: reconciledSql(INSTANCE) },
	{ name: 'instances holding a credential', statement: holdingSql('provider') },
	{ name: 'instances', statement: instancesSql() },
	{ name: 'seen threads', statement: seenThreadsSql(INSTANCE) },
	{ name: 'stored threads', statement: storedThreadsSql(INSTANCE) },
	{ name: 'owner', statement: ownerSql(INSTANCE) }
];
