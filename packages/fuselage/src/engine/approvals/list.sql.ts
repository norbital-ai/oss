// The statements that list approval requests (`list.ts`), each built whole from its inputs and described against the
// schema by `list.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { literal, q, type Catalog, type FieldInfo } from '@norbital-ai/store';
import { sql } from '../db/sql.ts';
import { memberTeams } from '../identity/teams.ts';
import type { EngineManifest } from '../manifest.ts';
import type { ApprovalFilter } from '../../protocol/reads.ts';
import { gates_sql, open_sql, step_sql, STORED } from './sql.ts';

/** The requests of `filter`, newest first: at most `limit`, past the request `before`. */
export const requestsSql = (
	{ ids, model, records, all }: ApprovalFilter,
	before: string | null,
	limit: number
): Sql =>
	sql(
		`${STORED}
			WHERE ($1::jsonb IS NULL OR id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x)))
				AND (($2::text IS NULL OR collection = $2) AND ($3::jsonb IS NULL OR record IN (SELECT jsonb_array_elements_text($3::jsonb)))
					OR EXISTS (SELECT 1 FROM jsonb_array_elements(records) r WHERE ($2::text IS NULL OR r->>'collection' = $2)
						AND ($3::jsonb IS NULL OR r->>'id' IN (SELECT jsonb_array_elements_text($3::jsonb)))))
				AND ($4 OR ${open_sql('state')})
				AND ($5::uuid IS NULL OR (at, seq) < (SELECT at, seq FROM fus_approvals WHERE id = $5))
			ORDER BY at DESC, seq DESC LIMIT ${limit}`,
		ids === undefined ? null : JSON.stringify(ids),
		model ?? null,
		records === undefined ? null : JSON.stringify(records),
		all === true,
		before
	);

/**
 * Each field of `own` (by model) whose checkpoint value in one of `requests` differs from the row as it stands, one arm a
 * model.
 */
export const heldChangesSql = (
	cat: Catalog,
	requests: readonly string[],
	own: ReadonlyMap<string, readonly Pick<FieldInfo, 'column' | 'pg'>[]>
): Sql => {
	const params: string[] = [JSON.stringify(requests)];
	const arms = [...own].map(([model, fields]) => {
		params.push(
			JSON.stringify(fields.map((f) => f.column)),
			JSON.stringify(fields.filter((f) => f.pg === 'numeric').map((f) => f.column))
		);
		const columns = `$${params.length - 1}::jsonb`,
			texts = `$${params.length}::jsonb`;
		// a decimal crosses as text, as a read gives it
		return `SELECT a.id::text AS request, r ->> 'op' AS op, ${literal(model)}::text AS model, r ->> 'id' AS id, e.key AS column,
		CASE WHEN ${texts} ? e.key THEN to_jsonb(e.value #>> '{}') ELSE e.value END AS before,
		CASE WHEN ${texts} ? e.key THEN to_jsonb(now.value #>> '{}') ELSE now.value END AS after
	FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
	LEFT JOIN ${q(cat.exposures.get(model)?.model.name ?? model)} t ON t.id = (r ->> 'id')::${cat.models.get(model)?.fields.get('id')?.pg ?? 'text'} AND r ->> 'op' = 'update'
	CROSS JOIN LATERAL jsonb_each(r -> 'o') e
	CROSS JOIN LATERAL (SELECT coalesce(to_jsonb(t) -> e.key, 'null') AS value) now
	WHERE a.id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x))
		AND r ->> 'collection' = ${literal(model)} AND (r ->> 'op' = 'delete' OR t.id IS NOT NULL) AND jsonb_typeof(r -> 'o') = 'object'
		AND ${columns} ? e.key AND e.value IS DISTINCT FROM now.value`;
	});
	return { text: arms.join('\nUNION ALL\n'), params };
};

/** The requests of `pending` whose step no active member but the requester may decide; `now` where memberships are dated. */
export const stalledSql = (
	workspace: EngineManifest['workspace'],
	pending: readonly string[],
	now: string | null
): Sql =>
	sql(
		`SELECT a.id::text AS id FROM fus_approvals a
			WHERE a.id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x)) AND NOT EXISTS (
				SELECT 1 FROM sys_user u WHERE u.active AND u.kind <> 'anonymous'
				AND 'member:' || u.id <> a.requestor AND u.id::text IS DISTINCT FROM a.requestor_user
				AND EXISTS (SELECT 1 FROM jsonb_array_elements(${gates_sql(step_sql('a'))}) AS gate(g)
					WHERE g -> 'users' ? u.id::text OR g -> 'teams' ?| ${memberTeams(workspace, '$2')}))`,
		JSON.stringify(pending),
		...(now === null ? [] : [now])
	);

/** The names of the people `ids`. */
export const namesSql = (ids: readonly string[]): Sql =>
	sql(
		`SELECT id::text AS id, coalesce(name, email) AS name FROM sys_user WHERE id::text IN (SELECT jsonb_array_elements_text($1::jsonb))`,
		JSON.stringify(ids)
	);
