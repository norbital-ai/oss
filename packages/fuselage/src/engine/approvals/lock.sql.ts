// The approval lock's own reads (`lock.ts`), each built whole from its inputs and described against the schema by
// `lock.verify.sql.ts`. The lock itself is pieces of the write statement.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';
import { eligible, open_sql, record_op_sql } from './sql.ts';

/** The open requests holding any of `refs` (model, id), and whether the actor `ref` may change them. */
export const holdersSql = (
	refs: readonly (readonly [string, string])[],
	team: readonly string[],
	id: string | null,
	ref: string,
	previewBy: string | null
): Sql =>
	sql(
		`SELECT a.id::text AS id, ${eligible('$2', '$3', '$4', '$5')} AS eligible, a.route ? '__fuselageReadGuards' AS "readGuarded", a.state AS status, ($5::text IS NULL AND a.requestor = $4) AS requester,
		a.collection AS model, a.record, ${record_op_sql('a')} AS action, hit.refs FROM fus_approvals a
	CROSS JOIN LATERAL (SELECT jsonb_agg(DISTINCT jsonb_build_array(t.c, t.id)) AS refs FROM jsonb_array_elements(a.records) r
		JOIN jsonb_to_recordset($1::jsonb) AS t(c text, id text) ON t.c = r ->> 'collection' AND t.id = r ->> 'id') hit
	WHERE ${open_sql('a.state')} AND hit.refs IS NOT NULL`,
		JSON.stringify(refs.map(([c, id]) => ({ c, id }))),
		JSON.stringify(team),
		id,
		ref,
		previewBy
	);

/** The models open requests hold. */
export const heldModelsSql = (): Sql =>
	sql(
		`SELECT DISTINCT r ->> 'collection' AS c FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
	WHERE ${open_sql('a.state')}`
	);
