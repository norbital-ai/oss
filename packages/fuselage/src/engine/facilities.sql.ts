// The facilities' stored-file statements (`facilities.ts`), each built whole from its inputs and described against the
// schema by `facilities.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** A stored file. */
export const storedFileSql = (id: string): Sql => ({
	text: `SELECT id, name, mime, size, key, sha256, coalesce(field, '') AS field FROM sys_file WHERE id = $1`,
	params: [id]
});
/** Records a blob already in the store as a file of `field`. */
export const recordFileSql = (file: {
	readonly id: string;
	readonly name: string;
	readonly mime: string;
	readonly bytes: number;
	readonly key: string;
	readonly sha256: string;
	readonly field: string;
	readonly now: string;
	readonly by: string | null;
}): Sql => ({
	text: `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9)`,
	params: [
		file.id,
		file.name,
		file.mime,
		file.bytes,
		file.key,
		file.sha256,
		file.field,
		file.now,
		file.by
	]
});
