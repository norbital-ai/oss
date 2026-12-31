// Audit settlement's statements (`audit-operation.ts`), each built whole from its inputs and described against the schema by
// `audit-operation.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** An operation's receipt, its stored outcome and the row images its history kept. */
export const receiptSql = (operation: string): Sql => ({
	// Receipt and images share one snapshot: an acknowledgement may permit a concurrent history purge.
	text: `WITH receipt AS (SELECT r.at::text AS at,o.outcome,coalesce(r.digest IS NOT NULL AND i.digest IS DISTINCT FROM r.digest,false) AS key_reuse,
		r.acknowledged_at IS NOT NULL AS acknowledged,r.expired_at IS NOT NULL AS expired,
		r.expires_at<=clock_timestamp() AS due
		FROM fus_audit_receipt r LEFT JOIN fus_idem i ON i.key=r.outcome_key
		LEFT JOIN fus_idem_outcome o ON o.key=i.key WHERE r.operation=$1),
		history AS (SELECT h.collection AS model,h.record::text AS id,h.revision,h.at::text AS at,h.actor,h.op,h.cause,
		CASE WHEN h.op='create' THEN NULL ELSE prior.image - ARRAY['revision','updated_at','updated_by']
		|| coalesce((SELECT p.meta - ARRAY['schema','full'] FROM fus_history p WHERE p.collection=h.collection AND p.record=h.record AND p.revision<h.revision ORDER BY p.revision DESC LIMIT 1),'{}'::jsonb) END AS old,
		CASE WHEN h.op='delete' THEN NULL ELSE (CASE WHEN h.op='create' OR h.cause='erased' OR h.meta->>'full'='true' THEN h.changes ELSE prior.image || h.changes END)
		- ARRAY['revision','updated_at','updated_by'] || (h.meta - ARRAY['schema','full']) END AS new
		FROM fus_history h
		-- an image folds the revisions since its record's last full one (a create, an erasure or a schema snapshot), as a
		-- history read does: never the record's whole history
		CROSS JOIN LATERAL (SELECT coalesce((SELECT a.revision FROM fus_history a WHERE a.collection=h.collection AND a.record=h.record
			AND a.revision<h.revision AND (a.op='create' OR a.cause='erased' OR a.meta->>'full'='true') ORDER BY a.revision DESC LIMIT 1),0) AS since) anchor
		CROSS JOIN LATERAL (SELECT coalesce(jsonb_object_agg(e.key,e.value),'{}'::jsonb) AS image FROM
		(SELECT DISTINCT ON(x.key) x.key,x.value FROM fus_history p CROSS JOIN LATERAL jsonb_each(p.changes) x WHERE p.collection=h.collection AND p.record=h.record
			AND p.revision>=anchor.since AND p.revision<h.revision ORDER BY x.key,p.revision DESC) e) prior
		WHERE h.operation=$1 AND NOT (SELECT acknowledged OR expired FROM receipt))
		SELECT receipt.*,coalesce((SELECT json_agg(to_jsonb(h) ORDER BY h.model,h.id,h.revision) FROM history h),'[]'::json) AS records FROM receipt`,
	params: [operation]
});
/** A page of the receipts neither acknowledged nor expired, after operation `after`. */
export const unsettledSql = (after: string | null): Sql => ({
	text: `SELECT operation,at::text AS at,
			expires_at<=clock_timestamp() AS due
			FROM fus_audit_receipt WHERE acknowledged_at IS NULL AND expired_at IS NULL
			AND ($1::text IS NULL OR operation>$1) ORDER BY operation LIMIT 200`,
	params: [after]
});
/** Acknowledges or expires each receipt as decided. */
export const resolveSql = (
	decisions: readonly { readonly operation: string; readonly action: string }[]
): Sql => ({
	text: `UPDATE fus_audit_receipt AS receipt SET
				acknowledged_at = CASE WHEN decision.action = 'acknowledge' THEN clock_timestamp() END,
				expired_at = CASE WHEN decision.action = 'expire' THEN clock_timestamp() END
			FROM jsonb_to_recordset($1::jsonb) AS decision(operation text, action text)
			WHERE receipt.operation = decision.operation AND receipt.acknowledged_at IS NULL AND receipt.expired_at IS NULL
			AND (decision.action = 'acknowledge' OR receipt.expires_at <= clock_timestamp())`,
	params: [JSON.stringify(decisions)]
});
/** Whether any receipt or erasure is left to settle. */
export const unresolvedSql = (): Sql => ({
	text: `SELECT EXISTS (SELECT 1 FROM fus_audit_receipt WHERE acknowledged_at IS NULL AND expired_at IS NULL)
		OR EXISTS (SELECT 1 FROM fus_audit_erase) AS unresolved`,
	params: []
});
