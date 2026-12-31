// The audit receipts' and erased history's statements (`audit-retention.ts`), each built whole from its inputs and described
// against the schema by `audit-retention.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { I18N_COLUMN } from '@norbital-ai/store';

/** What an anonymised record's earlier revisions lose: its purged fields, and any translation raw SQL left there. */
const PURGED = `(fus_history_purge_fields(h.meta->>'schema',p.collection,p.purge)||'${I18N_COLUMN}'::text)`;

/** Acknowledges an operation's receipt, answering whether an erasure waits for it. */
export const acknowledgeSql = (operation: string): Sql => ({
	text: `UPDATE fus_audit_receipt SET acknowledged_at=clock_timestamp() WHERE operation=$1 AND acknowledged_at IS NULL AND expired_at IS NULL
		RETURNING EXISTS (SELECT 1 FROM fus_audit_erase p WHERE p.operation=$1 OR EXISTS (
			SELECT 1 FROM fus_history h WHERE h.operation=$1 AND fus_history_matches(h.collection,h.meta,p.collection) AND h.record=p.record)) AS erase`,
	params: [operation]
});
/** Expires an operation's receipt once it is due. */
export const expireSql = (operation: string): Sql => ({
	text: `UPDATE fus_audit_receipt SET expired_at=clock_timestamp()
		WHERE operation=$1 AND acknowledged_at IS NULL AND expired_at IS NULL
		AND expires_at<=clock_timestamp()
		RETURNING operation`,
	params: [operation]
});
/** Whether any erasure still waits to purge history. */
export const erasesWaitSql = (): Sql => ({
	text: 'SELECT EXISTS (SELECT 1 FROM fus_audit_erase)',
	params: []
});
/** Purges the history of a bounded batch of erasures whose overlapping operations are all acknowledged or expired. */
export const drainErasesSql = (): Sql => ({
	// each receipt by its key (`OFFSET 0` keeps a lookup one): a join may hash every receipt kept
	text: `WITH ready AS MATERIALIZED (
	SELECT DISTINCT ON (p.collection,p.record) p.* FROM fus_audit_erase p
	CROSS JOIN LATERAL (SELECT r.acknowledged_at, r.expired_at FROM fus_audit_receipt r WHERE r.operation=p.operation OFFSET 0) r
	WHERE (r.acknowledged_at IS NOT NULL OR r.expired_at IS NOT NULL) AND NOT EXISTS (
		SELECT 1 FROM fus_history h LEFT JOIN LATERAL (SELECT pending.acknowledged_at, pending.expired_at FROM fus_audit_receipt pending
			WHERE pending.operation=h.operation OFFSET 0) pending ON true
		WHERE fus_history_matches(h.collection,h.meta,p.collection) AND h.record=p.record AND h.operation IS NOT NULL
		AND pending.acknowledged_at IS NULL AND pending.expired_at IS NULL)
	ORDER BY p.collection,p.record,p.revision,p.operation,p.mode LIMIT 200),
removed AS (DELETE FROM fus_history h USING ready p
	WHERE p.mode='remove' AND fus_history_matches(h.collection,h.meta,p.collection) AND h.record=p.record AND h.revision<=p.revision
	AND NOT (p.keep_marker AND h.revision=p.revision) RETURNING h.record),
sanitised AS (UPDATE fus_history h SET changes=h.changes-${PURGED} FROM ready p
	WHERE p.mode='anonymise' AND fus_history_matches(h.collection,h.meta,p.collection) AND h.record=p.record AND h.revision<p.revision
	AND h.changes ?| ${PURGED} AND (h.changes-${PURGED}<>'{}'::jsonb OR h.cause='erased') RETURNING h.record),
empty AS (DELETE FROM fus_history h USING ready p
	WHERE p.mode='anonymise' AND fus_history_matches(h.collection,h.meta,p.collection) AND h.record=p.record AND h.revision<p.revision
	AND h.cause<>'erased' AND h.changes ?| ${PURGED} AND h.changes-${PURGED}='{}'::jsonb RETURNING h.record),
finished AS (DELETE FROM fus_audit_erase p USING ready r
	WHERE p.operation=r.operation AND p.collection=r.collection AND p.record=r.record AND p.mode=r.mode RETURNING p.record)
SELECT count(*)::int AS n FROM finished`,
	params: []
});
