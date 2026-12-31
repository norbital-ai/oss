// The artifact reader's one statement (`read.ts`), built whole from its inputs and described against the schema by
// `read.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** Records the stored assets of a seed pack as `sys_file` rows. */
export const seededFilesSql = (
	files: readonly {
		readonly id: string;
		readonly name: string;
		readonly mime: string;
		readonly size: number;
		readonly key: string | undefined;
		readonly sha256: string;
		readonly field: string;
	}[],
	now: string
): Sql => ({
	text: `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at)
		SELECT x.id, x.name, x.mime, x.size, x.key, x.sha256, x.field, $2::timestamptz
		FROM jsonb_to_recordset($1::jsonb) AS x(id text, name text, mime text, size int, key text, sha256 text, field text) ON CONFLICT (id) DO NOTHING`,
	params: [JSON.stringify(files), now]
});
