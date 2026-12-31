// The file route's one statement (`files.ts`), built whole from its inputs and described against the schema by
// `files.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** One stored file: where its bytes are, and what it says about itself. */
export const fileSql = (id: string): Sql => ({
	text: 'SELECT key, mime, name, field FROM sys_file WHERE id = $1',
	params: [id]
});
