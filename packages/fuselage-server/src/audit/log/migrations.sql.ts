// The log migrations' guard (`../migrations.ts`), built whole from its inputs and described by `migrations.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { APPLIED, MIGRATION_GUARD_CODES, literal as lit, type Applied } from '@norbital-ai/store';
import { log_introspect } from './migrations.ts';
import type { AppendOnlyLogSpec } from './spec.ts';

/** Physical and ledger observations are rechecked within the exact same bounded migration transaction. */
export function log_migration_guard(
	spec: AppendOnlyLogSpec,
	applied: readonly Applied[],
	definitions: readonly string[],
	stage: 'before' | 'after'
): Sql {
	const ledgerCode =
		stage === 'before' ? MIGRATION_GUARD_CODES.beforeLedger : MIGRATION_GUARD_CODES.afterLedger;
	const physicalCode =
		stage === 'before' ? MIGRATION_GUARD_CODES.beforePhysical : MIGRATION_GUARD_CODES.afterPhysical;
	const body = `DECLARE moved boolean; BEGIN
WITH actual AS (${APPLIED}), expected AS (SELECT x->>'name' AS name,x->>'checksum' AS checksum FROM jsonb_array_elements(${lit(JSON.stringify(applied))}::jsonb) x)
SELECT EXISTS ((SELECT * FROM actual EXCEPT SELECT * FROM expected) UNION ALL (SELECT * FROM expected EXCEPT SELECT * FROM actual)) INTO moved;
IF moved THEN RAISE EXCEPTION USING ERRCODE='${ledgerCode}', MESSAGE='the log migration ledger moved'; END IF;
WITH actual AS (${log_introspect(spec)}), expected AS (SELECT jsonb_array_elements_text(${lit(JSON.stringify(definitions))}::jsonb) AS line)
SELECT EXISTS ((SELECT line FROM actual EXCEPT SELECT line FROM expected) UNION ALL (SELECT line FROM expected EXCEPT SELECT line FROM actual)) INTO moved;
IF moved THEN RAISE EXCEPTION USING ERRCODE='${physicalCode}', MESSAGE='the native log schema or privileges moved'; END IF;
END`;
	return { text: `DO ${lit(body)}`, params: [] };
}
