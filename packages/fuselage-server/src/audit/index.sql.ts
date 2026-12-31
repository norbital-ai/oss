// The local audit database's own statement (`index.ts`), described against the schema by `index.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** One relation that is not the audit log's, if the database holds any. */
export const foreignRelationSql = (): Sql => ({
	text: `SELECT c.relname FROM pg_class c
            JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','fus_audit')
              AND NOT (n.nspname='public' AND c.relname='store_migration')
              AND c.relkind IN ('r','p','v','m','f','S') LIMIT 1`,
	params: []
});
