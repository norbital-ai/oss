// The statement of an ingest's view (`ingest-view.ts`), built whole from its inputs and described against the schema by
// `ingest-view.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The stored files `ids`. */
export const storedFilesSql = (ids: readonly string[]): Sql => ({
	text: `SELECT id, name, mime, size, key FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
	params: [JSON.stringify(ids)]
});
