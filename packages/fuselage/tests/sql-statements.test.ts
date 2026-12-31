// Every statement of colocated `src/**/*.verify.sql.ts` cases, described by PostgreSQL against the reference
// workspace's schema: parsed and analysed, never run.
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { describePlatformSqlCases } from '../../fuselage-cli/src/verify/index.ts';
import { reference } from './sql-reference.ts';

describePlatformSqlCases({
	label: 'Fuselage',
	testFileUrl: import.meta.url,
	database: TestDb.open(reference),
	reference
});
