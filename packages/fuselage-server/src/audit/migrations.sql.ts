// The audit migrations' reads (`migrations.ts`), each built whole from its inputs and described against the schema by
// `migrations.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { APPLIED } from '@norbital-ai/store';
import { log_introspect } from './log/migrations.ts';
import type { AppendOnlyLogSpec } from './log/spec.ts';

/** The log's native definitions and effective privileges, one per line. */
export const introspectSql = (spec: AppendOnlyLogSpec): Sql => ({
	text: log_introspect(spec),
	params: []
});

/** The migrations the ledger says were applied. */
export const appliedSql = (): Sql => ({ text: APPLIED, params: [] });
