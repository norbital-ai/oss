// Statement cases of `migrations.sql.ts`, and of the ledger entry the store builds for each applied file.
import { record_applied } from '@norbital-ai/store';
import type { AppendOnlyLogSpec } from './log/spec.ts';
import { appliedSql, introspectSql } from './migrations.sql.ts';

export const cases = ({ standalone }: { readonly standalone: AppendOnlyLogSpec }) => [
	{ name: 'native definitions', statement: introspectSql(standalone) },
	{ name: 'applied migrations', statement: appliedSql() },
	{
		name: 'record an applied migration',
		statement: record_applied({ name: '0002_next.sql', sql: '' })
	}
];
