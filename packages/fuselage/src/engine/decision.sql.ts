// The file-access checks' statements (`decision.ts`), each built whole from its inputs and described against the schema by
// `decision.verify.sql.ts`. `files` are file ids as a JSON array's text.
import { REFERENCE, type Sql } from '@norbital-ai/host-api';
import { q } from '@norbital-ai/store';
import type { Json } from '../decl/values.ts';
import { PUBLIC_ENVOY } from './agent/conversation-list.ts';

/** Each element (a `FileRef`, or the value itself) of a file field's stored value `column`, as SQL rows `e`. */
const fileElements = (column: string) =>
	`jsonb_array_elements(CASE jsonb_typeof(${column}) WHEN 'array' THEN ${column} ELSE jsonb_build_array(${column}) END) e`;
/** SQL: the text array of a JSON array parameter, as `= ANY(…)` compares a key with it. */
const anyOf = (parameter: string) =>
	`ANY(ARRAY(SELECT jsonb_array_elements_text(${parameter}::jsonb)))`;

/** Those of `files` attached to a member's notifications. */
export const notifiedSql = (member: string, files: string): Sql => ({
	text: `SELECT f.id FROM jsonb_array_elements_text($2::jsonb) f(id) WHERE EXISTS (SELECT 1 FROM sys_notification
			WHERE member = $1 AND attachments @> jsonb_build_array(jsonb_build_object('id', f.id)))`,
	params: [member, files]
});
/** Up to 20 rows of `model` holding one file in `field`. */
export const holdersOfSql = (model: string, field: string, file: string): Sql => ({
	text: `SELECT b.id::text AS id
			FROM ${q(model)} b CROSS JOIN LATERAL ${fileElements(`b.${q(field)}`)}
			WHERE b.${q(field)} IS NOT NULL AND e ->> 'id' = $1 LIMIT 20`,
	params: [file]
});
/** Up to 20 rows of `model` for each of `files` they hold in `field`. */
export const holdersOfEachSql = (model: string, field: string, files: Json): Sql => ({
	text: `SELECT h.id FROM (SELECT b.id::text AS id, row_number() OVER (PARTITION BY e ->> 'id') AS n
			FROM ${q(model)} b CROSS JOIN LATERAL ${fileElements(`b.${q(field)}`)}
			WHERE b.${q(field)} IS NOT NULL AND e ->> 'id' = ${anyOf('$1')}) h WHERE h.n <= 20`,
	params: [files]
});
/** Up to 20 messages that brought each of `files` into a conversation. */
export const broughtBySql = (files: string): Sql => ({
	text: `SELECT m.file, m.message FROM (SELECT e->>'id' AS file, e->>'message' AS message,
			row_number() OVER (PARTITION BY e->>'id') AS n FROM sys_conversation c, LATERAL jsonb_array_elements(c.inputs) e
			WHERE e->>'id' = ${anyOf('$1')} AND e->>'message' IS NOT NULL) m WHERE m.n <= 20`,
	params: [files]
});
/** Those of `files` a member uploaded for `owner`, or finds in a conversation they may read. */
export const sharedSql = (
	files: string,
	member: string,
	staff: boolean,
	admin: boolean,
	owner: string
): Sql => ({
	text: `SELECT f.id FROM jsonb_array_elements_text($1::jsonb) f(id)
			WHERE EXISTS (SELECT 1 FROM sys_file WHERE id = f.id AND field = $5 AND created_by = $2)
			OR EXISTS (SELECT 1 FROM sys_conversation c WHERE (c.inputs @> jsonb_build_array(jsonb_build_object('id', f.id))
				OR c.outputs @> jsonb_build_array(jsonb_build_object('id', f.id))
				OR c.outputs @> jsonb_build_array(jsonb_build_object('files', jsonb_build_array(jsonb_build_object('id', f.id)))))
				AND (c.owner = $2 OR ($4 AND c.integration IS NULL) OR ($3 AND c.integration IS NOT NULL AND ${PUBLIC_ENVOY}) OR EXISTS (SELECT 1 FROM sys_message p WHERE p.conversation = c.id
					AND ($2 IN (p."as"->>'member', p."as"->'envoy'->>'member')))))`,
	params: [files, member, staff, admin, owner]
});
/** A page of an automation's runs, after run `after`, whose output holds any of `files`. */
export const runsHoldingSql = (
	automation: string,
	files: string,
	after: string | null,
	limit: number
): Sql => ({
	text: `SELECT id, automation, output, starter FROM sys_run WHERE automation = $1 AND ($3::text IS NULL OR id > $3)
			AND EXISTS (SELECT 1 FROM jsonb_array_elements_text($2::jsonb) f(id) WHERE jsonb_path_exists(output, '$.**.id ? (@ == $id)', jsonb_build_object('id', f.id)))
			ORDER BY id LIMIT ${limit}`,
	params: [automation, files, after]
});
/** Those of `files` a member stored for `owner`. */
export const ownFilesSql = (files: string, owner: string, member: string): Sql => ({
	text: `SELECT id FROM sys_file WHERE id = ${anyOf('$1')} AND field = $2 AND created_by = $3`,
	params: [files, owner, member]
});
/** Each of `files` as stored, and whether it is the writer's (`by`; compared only where `known`). */
export const storedFilesSql = (files: string, by: string | null, known: boolean): Sql => ({
	text: `SELECT f.id, coalesce(f.field, '') AS field, ($3::boolean AND f.created_by IS NOT DISTINCT FROM $2) AS mine
			FROM sys_file f WHERE f.id = ${anyOf('$1')} AND f.mime <> $4`,
	params: [files, by, known, REFERENCE.mime]
});
/** Those of `files` any row of `model` holds in `field`. */
export const boundFilesSql = (model: string, field: string, files: string): Sql => ({
	text: `SELECT DISTINCT e ->> 'id' AS id FROM ${q(model)} b CROSS JOIN LATERAL ${fileElements(`b.${q(field)}`)}
			WHERE b.${q(field)} IS NOT NULL AND e ->> 'id' = ${anyOf('$1')}`,
	params: [files]
});
