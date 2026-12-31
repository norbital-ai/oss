// Statement cases of `migrations.sql.ts`: the guard before and after a migration.
import { log_migration_guard } from './migrations.sql.ts';
import type { AppendOnlyLogSpec } from './spec.ts';

const APPLIED_FILES = [{ name: '0001_initial.sql', checksum: 'sha256' }];
const LINES = ['namespace fus_audit owner OWNER'];

export const cases = ({ standalone }: { readonly standalone: AppendOnlyLogSpec }) => [
	{
		name: 'guard before a migration',
		statement: log_migration_guard(standalone, APPLIED_FILES, LINES, 'before')
	},
	{
		name: 'guard after a migration',
		statement: log_migration_guard(standalone, APPLIED_FILES, LINES, 'after')
	}
];
