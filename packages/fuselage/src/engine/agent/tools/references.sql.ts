// The statement of a repository reference (`references.ts`), built whole from its inputs and described against the
// schema by `references.verify.sql.ts`.
import { REFERENCE, type Sql } from '@norbital-ai/host-api';

/** `member`'s snapshots of that id or name, the newest of each content, two at most. */
export const referenceIndexSql = (by: 'id' | 'name', name: string, member: string): Sql => ({
	text: `SELECT DISTINCT ON (sha256) key, size FROM sys_file
			WHERE ${by} = $1 AND mime = $2 AND field = 'sys_conversation.outputs' AND created_by = $3
			ORDER BY sha256, created_at DESC LIMIT 2`,
	params: [name, REFERENCE.mime, member]
});
