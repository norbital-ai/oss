// The statements of a conversation's stored files (`files.ts`), each built whole from its inputs and described against
// the schema by `files.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { type Commit, capturePiece } from '../../db/captured.ts';
import { Chain } from '../../write/sql.ts';

/** A stored file, with its bytes' hash. */
export const sourceFileSql = (id: string): Sql => ({
	text: 'SELECT id, name, mime, size, key, sha256 FROM sys_file WHERE id = $1',
	params: [id]
});

/** Whether the file `f` is among the outputs of `conversation`, itself or in an ingest's own files. */
const outputOf = (conversation: string) => `EXISTS (
	SELECT 1 FROM sys_conversation c, LATERAL jsonb_array_elements(c.outputs) o
	WHERE c.id = ${conversation} AND (o->>'id' = f.id OR o->'files' @> jsonb_build_array(jsonb_build_object('id', f.id)))
)`;

/** What the file `id` is to `conversation`: whether its output (`own`) or its input (`here`). */
export const fileStandingSql = (id: string, conversation: string): Sql => ({
	text: `SELECT f.field, f.created_by, f.mime, ${outputOf('$2')} AS own, EXISTS (
					SELECT 1 FROM sys_conversation c, LATERAL jsonb_array_elements(c.inputs) i
					WHERE c.id = $2 AND i->>'id' = f.id
				) AS here FROM sys_file f WHERE f.id = $1`,
	params: [id, conversation]
});

/** A file a call made, as it is filed. */
type Made = {
	readonly name: string;
	readonly mime: string;
	readonly bytes: number;
	readonly sha256: string;
};

/** Whether `conversation` lists the file `id` with exactly these contents, made by `member`. */
export const registeredSql = (
	id: string,
	member: string | null,
	file: Made,
	conversation: string
): Sql => ({
	text: `SELECT EXISTS (SELECT 1 FROM sys_file f WHERE f.id = $1 AND f.field = 'sys_conversation.outputs'
			AND f.created_by IS NOT DISTINCT FROM $2 AND f.name = $3 AND f.mime = $4 AND f.size = $5 AND f.sha256 = $6
			AND c.outputs @> jsonb_build_array(jsonb_build_object('id', f.id))) AS saved
			FROM sys_conversation c WHERE c.id = $7`,
	params: [id, member, file.name, file.mime, file.bytes, file.sha256, conversation]
});

/** Files a stored blob under `id`, and lists it among the conversation's outputs as `listed`. */
export const recordFileCommit = (
	id: string,
	file: Made & { readonly key: string },
	now: string,
	member: string | null,
	conversation: string,
	listed: Json
): Commit => {
	const chain = new Chain();
	capturePiece(
		chain,
		'filed',
		'sys_file',
		`INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by)
		SELECT ${chain.p(id)}, ${chain.p(file.name)}, ${chain.p(file.mime)}, ${chain.p(file.bytes)}, ${chain.p(file.key)}, ${chain.p(file.sha256)},
			'sys_conversation.outputs', ${chain.p(now)}::timestamptz, ${chain.p(member)}
		FROM sys_conversation WHERE id = ${chain.p(conversation)} FOR KEY SHARE
		ON CONFLICT (id) DO NOTHING`
	);
	capturePiece(
		chain,
		'listed',
		'sys_conversation',
		`UPDATE sys_conversation SET outputs = outputs || ${chain.p([listed])}::jsonb WHERE id = ${chain.p(conversation)}
			AND EXISTS (SELECT 1 FROM filed)`
	);
	return { chain, select: '' };
};

/** Those of the files `ids` that `member` put in a chat or got from one, or that are outputs of `conversation`. */
export const inputFilesSql = (
	ids: readonly string[],
	member: string,
	conversation: string | null
): Sql => ({
	text: `SELECT id, name, mime, key, size FROM sys_file f WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))
			AND field IN ('sys_conversation.inputs', 'sys_conversation.outputs') AND (created_by = $2 OR ${outputOf('$3')})`,
	params: [JSON.stringify(ids), member, conversation]
});

/** A stored file. */
export const inputFileSql = (id: string): Sql => ({
	text: 'SELECT id, name, mime, key, size FROM sys_file WHERE id = $1',
	params: [id]
});
