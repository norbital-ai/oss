// Every statement of colocated `src/**/*.verify.sql.ts` cases, described by PostgreSQL against the audit log's schema:
// parsed and analysed, never run.
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PgliteDb, Pristine } from '@norbital-ai/host-api/node';
import { Effect } from 'effect';
import { describePlatformSqlCases } from '../../fuselage-cli/src/verify/index.ts';
import { log_ddl } from '../src/audit/log/ddl.ts';
import { apply_audit_migrations, read_audit_migrations } from '../src/audit/migrations.ts';
import { audit_log_spec } from '../src/audit/schema.ts';

const retiring = audit_log_spec(true);
if (!retiring.retirement) throw new Error('The scoped audit log declares no retirement.');
/** Both layouts of the log; the scoped one in a namespace of its own, so one database holds the two. */
const reference = {
	standalone: audit_log_spec(false),
	scoped: { ...retiring, namespace: 'fus_audit_scoped' }
};

describePlatformSqlCases({
	label: 'Fuselage-Server',
	testFileUrl: import.meta.url,
	database: Effect.gen(function* () {
		const pg = yield* PgliteDb.open(undefined, { pg_trgm });
		const db = PgliteDb.make(pg);
		// the standalone log as `local_audit` migrates it
		yield* apply_audit_migrations(db, yield* read_audit_migrations(false));
		for (const text of yield* log_ddl(reference.scoped)) yield* db.write({ text, params: [] });
		return pg;
	}).pipe(Effect.provide(Pristine.layer)),
	reference,
	minFiles: 4
});
