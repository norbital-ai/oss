// The file sync's statement (`file.ts`), built whole from its inputs and described against the schema by
// `file.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';

/** The file a member uploaded to an import (`field`), when it is theirs. */
export const importFileSql = (file: string, field: string, member: string): Sql =>
	sql(
		`SELECT key, name, mime FROM sys_file WHERE id = $1 AND field = $2 AND created_by = $3`,
		file,
		field,
		member
	);
