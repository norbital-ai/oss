// Committed history's statements (`history.ts`), each built whole from its inputs and described against the schema by
// `history.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { I18N_COLUMN, q } from '@norbital-ai/store';
import { open_sql } from '../approvals/sql.ts';

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
/** A record a history read names: its place in the read and its cut. */
export type HistoryTarget = {
	readonly n: number;
	readonly id: string;
	readonly instant?: string;
	readonly revision?: number;
	readonly request?: string;
};
/**
 * Model `$1`'s history rows of the records `$2` lists (`{ n, id, instant?, revision?, request? }`: the record's place in
 * the read and its cut; a request's cut is the record's checkpoint in that approval request, 0 when the request created
 * it), each revision as it changed them, sanitised of anonymised fields and of translations (raw SQL alone puts them
 * there), without removed revisions, in place and
 * revision order.
 */
export const historySql = (model: string, targets: readonly HistoryTarget[]): Sql => ({
	text: `WITH target AS (SELECT t.n, t.id, t.instant, CASE WHEN t.request IS NULL THEN t.revision ELSE coalesce((SELECT (r->>'before')::int
				FROM fus_approvals x CROSS JOIN LATERAL jsonb_array_elements(x.records) r WHERE x.id=t.request AND r->>'collection'=$1 AND r->>'id'=t.id LIMIT 1), 0) END AS revision
			FROM jsonb_to_recordset($2::jsonb) AS t(n int, id text, instant timestamptz, revision int, request uuid)),
		visible AS (SELECT source.*,target.n,target.instant AS cut_at,target.revision AS cut,source.changes-'${I18N_COLUMN}'-ARRAY(
				SELECT DISTINCT unnest(fus_history_purge_fields(source.meta->>'schema',p.collection,p.purge)) FROM fus_audit_erase p WHERE p.mode='anonymise'
				AND fus_history_matches(source.collection,source.meta,p.collection) AND p.record=source.record AND source.revision<p.revision) AS sanitised
			FROM fus_history source JOIN target ON target.id::uuid=source.record LEFT JOIN fus_history_schema definition ON definition.id::text=source.meta->>'schema'
			WHERE (source.collection=$1 OR definition.lineage IN (
				SELECT s.lineage FROM fus_history_current c JOIN fus_history_schema s ON s.id=c.schema WHERE c.model=$1 AND c.active)) AND NOT EXISTS (
				SELECT 1 FROM fus_audit_erase p WHERE p.mode='remove' AND fus_history_matches(source.collection,source.meta,p.collection) AND p.record=source.record
				AND source.revision<=p.revision AND NOT (p.keep_marker AND source.revision=p.revision)))
			SELECT h.n, h.collection, h.revision, to_char(h.at AT TIME ZONE 'UTC', ${ISO}) AS at, h.actor, h.op, h.cause, h.restored_from, h.meta,
			(SELECT coalesce(jsonb_object_agg(e.key,CASE WHEN jsonb_typeof(e.value)='number' AND
				coalesce(s.definition->'fields'->e.key->>'kind',s.definition->'computed'->e.key->>'kind') IN ('decimal','money','sum')
				THEN to_jsonb(e.value #>> '{}')
				WHEN jsonb_typeof(e.value)='string' AND s.definition->'fields'->e.key->>'kind'='period'
				AND pg_input_is_valid(e.value #>> '{}',CASE WHEN s.definition->'fields'->e.key->>'of'='date' THEN 'daterange' ELSE 'tstzrange' END) THEN
					CASE WHEN s.definition->'fields'->e.key->>'of'='date' THEN jsonb_build_object(
						'from',lower((e.value #>> '{}')::daterange),'to',upper((e.value #>> '{}')::daterange)-1)
					ELSE jsonb_build_object('start',to_char(lower((e.value #>> '{}')::tstzrange) AT TIME ZONE 'UTC',${ISO}),
						'end',to_char(upper((e.value #>> '{}')::tstzrange) AT TIME ZONE 'UTC',${ISO})) END
				ELSE e.value END),'{}'::jsonb) FROM jsonb_each(h.sanitised) e) AS changes,
			h.request::text AS request, ap.state AS request_status
			FROM visible h LEFT JOIN fus_approvals ap ON ap.id = h.request LEFT JOIN fus_history_schema s ON s.id::text=h.meta->>'schema'
		WHERE (h.sanitised<>'{}'::jsonb OR h.cause='erased' OR h.changes='{}'::jsonb) AND (h.cut_at IS NULL OR h.at<=h.cut_at)
			AND (h.cut IS NULL OR h.revision<=h.cut) ORDER BY h.n, h.revision`,
	params: [model, JSON.stringify(targets)]
});

/** Every registered schema version of model `$1`'s lineage. */
export const versionsSql = (model: string): Sql => ({
	text: `SELECT s.id::text,s.lineage::text,s.model,s.definition,s.fields,
			EXISTS(SELECT 1 FROM fus_history_current c WHERE c.schema=s.id AND c.model=$1 AND c.active) AS current FROM fus_history_schema s
			WHERE s.lineage IN (SELECT v.lineage FROM fus_history_current c JOIN fus_history_schema v ON v.id=c.schema WHERE c.model=$1 AND c.active)`,
	params: [model]
});

/** Which of `ids` still name a row of `table`. */
export const liveSql = (table: string, ids: readonly string[]): Sql => ({
	text: `SELECT id::text AS id FROM ${q(table)} WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)::uuid)`,
	params: [JSON.stringify(ids)]
});

/** The history rows one retention pass judges at most: whole records, the first always, until their rows reach it. */
const HISTORY_BATCH = 10_000;
/** One retention pass, keeping `keep` revisions of a record; the audit operations `acks` are acknowledged with it. */
export const pruneSql = (keep: number, acks: readonly string[]): Sql => ({
	text: `WITH acknowledged AS (UPDATE fus_audit_receipt SET acknowledged_at=clock_timestamp()
	WHERE operation IN (SELECT jsonb_array_elements_text($2::jsonb)) AND acknowledged_at IS NULL AND expired_at IS NULL RETURNING operation),
held AS MATERIALIZED (
	SELECT DISTINCT entry->>'collection' AS collection, entry->>'id' AS record
	FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) entry
	WHERE ${open_sql('a.state', true)}),
counted AS (SELECT record, count(*) AS n FROM fus_history GROUP BY record HAVING count(*) > $1),
candidates AS MATERIALIZED (
	SELECT c.record, sum(c.n) OVER (ORDER BY c.record) - c.n AS before FROM counted c
	WHERE NOT EXISTS (SELECT 1 FROM held WHERE held.record = c.record::text)
	AND NOT EXISTS (
		SELECT 1 FROM fus_history pending LEFT JOIN fus_audit_receipt r ON r.operation=pending.operation
		WHERE pending.record=c.record AND pending.operation IS NOT NULL
		AND r.acknowledged_at IS NULL AND r.expired_at IS NULL AND r.operation NOT IN (SELECT operation FROM acknowledged))
	AND (SELECT count(*) FROM fus_history n WHERE n.record=c.record AND n.revision > (SELECT min(d.revision) FROM fus_history d
		WHERE d.record=c.record AND d.cause <> 'erased')) >= $1),
batch AS MATERIALIZED (SELECT record FROM candidates WHERE before < ${HISTORY_BATCH}),
admitted AS MATERIALIZED (
	SELECT fus_assert(NOT EXISTS (SELECT 1 FROM fus_history h LEFT JOIN fus_history_schema s ON s.id::text=h.meta->>'schema'
		WHERE h.record IN (SELECT record FROM batch) AND (s.id IS NULL OR s.model<>h.collection)),
		'schema', 'History requires registered schema versions before retention') AS valid),
history AS MATERIALIZED (
	SELECT h.*,s.lineage::text AS lineage FROM fus_history h
	JOIN fus_history_schema s ON s.id::text=h.meta->>'schema' WHERE h.record IN (SELECT record FROM batch)),
ranked AS (
	SELECT lineage, collection, record, revision, op, cause, row_number() OVER (PARTITION BY lineage, record ORDER BY revision DESC) AS rn
	FROM history h WHERE NOT EXISTS (
		SELECT 1 FROM history pending LEFT JOIN fus_audit_receipt r ON r.operation=pending.operation
		WHERE pending.lineage=h.lineage AND pending.record=h.record AND pending.operation IS NOT NULL
		AND r.acknowledged_at IS NULL AND r.expired_at IS NULL AND r.operation NOT IN (SELECT operation FROM acknowledged))
	AND NOT EXISTS (SELECT 1 FROM held WHERE fus_history_matches(h.collection,h.meta,held.collection) AND held.record=h.record::text)),
oldest AS (SELECT DISTINCT ON (x.lineage, x.record) x.lineage, x.collection, x.record, x.revision, x.op FROM ranked x
	WHERE x.rn <= $1 AND x.cause <> 'erased'
	AND EXISTS (SELECT 1 FROM ranked y WHERE y.lineage=x.lineage AND y.record=x.record AND y.rn>$1 AND y.cause<>'erased')
	ORDER BY x.lineage, x.record, x.revision),
since AS (SELECT o.lineage, o.collection, o.record, o.revision, (SELECT max(h.revision) FROM history h
	WHERE h.lineage=o.lineage AND h.record=o.record AND h.revision<=o.revision
	AND (h.op='create' OR h.cause='erased' OR h.meta->>'full'='true')) AS create_revision
	FROM oldest o WHERE o.op = 'update'),
anchored AS (UPDATE fus_history h SET op = 'create', changes = (SELECT coalesce(jsonb_object_agg(f.k, f.v), '{}'::jsonb) FROM (
		SELECT DISTINCT ON (e.k) e.k, e.v FROM history p CROSS JOIN LATERAL jsonb_each(p.changes) e(k, v)
		WHERE p.lineage=s.lineage AND p.record=s.record AND p.revision BETWEEN s.create_revision AND s.revision
		ORDER BY e.k, p.revision DESC) f)
	FROM since s WHERE s.create_revision IS NOT NULL
	AND h.collection = s.collection AND h.record = s.record AND h.revision = s.revision RETURNING 1),
gone AS (DELETE FROM fus_history h USING ranked x
	WHERE h.collection = x.collection AND h.record = x.record AND h.revision = x.revision
	AND x.rn > $1 AND x.cause <> 'erased' RETURNING 1)
SELECT CASE WHEN (SELECT valid FROM admitted) THEN (SELECT count(*)::int FROM gone) END AS n,
	EXISTS (SELECT 1 FROM candidates WHERE before >= ${HISTORY_BATCH}) AS more`,
	params: [keep, JSON.stringify(acks)]
});
