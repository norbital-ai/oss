// Statement cases of `audit-operation.sql.ts`, described against the reference schema.
import { receiptSql, resolveSql, unresolvedSql, unsettledSql } from './audit-operation.sql.ts';
import type { EngineManifest } from './manifest.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'an operation’s receipt', statement: receiptSql('operation') },
	{ name: 'unsettled receipts', statement: unsettledSql(null) },
	{
		name: 'receipts resolved',
		statement: resolveSql([{ operation: 'operation', action: 'acknowledge' }])
	},
	{ name: 'anything unresolved', statement: unresolvedSql() }
];
