// The approval inbox's statement (`inbox.ts`), built whole from its inputs and described against the schema by
// `inbox.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';
import { open_sql, REQUESTER_ACTIVE } from './sql.ts';

/** The open requests, and those the actor `ref` made or decided, newest first: at most `limit`, past the request `before`. */
export const inboxPageSql = (ref: string, before: string | null, limit: number): Sql =>
	sql(
		`SELECT a.id::text AS id, p.revision, a.state AS status, a.collection AS model, a.record, a.action,
		(SELECT count(*) FROM jsonb_array_elements(a.records) r WHERE r ->> 'collection' = a.collection)::int AS rows,
		a.requestor AS requester, a.requestor_user AS "user", ${REQUESTER_ACTIVE} AS requester_active, a.step, a.route, a.at::text AS at,
		coalesce(u.name, u.email, a.requestor) AS by,
		(SELECT e ->> 'label' FROM jsonb_array_elements(a.log) WITH ORDINALITY x(e, n) WHERE e ? 'label' ORDER BY n DESC LIMIT 1) AS label,
		(SELECT e ->> 'summary' FROM jsonb_array_elements(a.log) WITH ORDINALITY x(e, n) WHERE e ? 'summary' ORDER BY n DESC LIMIT 1) AS summary,
		a.log @> jsonb_build_array(jsonb_build_object('by', $1::text)) AS decided
		FROM fus_approvals a JOIN approval_request p ON p.id = a.id LEFT JOIN sys_user u ON u.id = a.requestor_user
		WHERE (${open_sql('a.state')} OR a.requestor = $1 OR a.log @> jsonb_build_array(jsonb_build_object('by', $1::text)))
		AND ($2::uuid IS NULL OR (a.at, a.seq) < (SELECT at, seq FROM fus_approvals WHERE id = $2))
		ORDER BY a.at DESC, a.seq DESC LIMIT ${limit}`,
		ref,
		before
	);
