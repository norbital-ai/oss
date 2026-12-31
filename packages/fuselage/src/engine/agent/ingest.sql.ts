// The ingest cache's statements (`ingest.ts`), each built whole from its inputs and described against the schema by
// `ingest.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { type Commit, capturePiece } from '../db/captured.ts';
import { Chain } from '../write/sql.ts';

/** The files of a stored ingest: those whose name starts with `prefix`. */
export const storedIngestSql = (prefix: string): Sql => ({
	// ponytail: a prefix scan on sys_file.name; an index on (field, name) when ingests grow
	text: `SELECT id, name, mime, size, key FROM sys_file WHERE field = 'sys_conversation.outputs' AND starts_with(name, $1) ORDER BY created_at`,
	params: [prefix]
});

/** The rows of an ingest's stored files, in one statement. */
export const stashCommit = (
	files: readonly {
		readonly id: string;
		readonly name: string;
		readonly mime: string;
		readonly size: number;
		readonly key: string;
		readonly sha256: string;
	}[],
	now: string,
	member: string | null
): Commit => {
	const chain = new Chain();
	capturePiece(
		chain,
		'filed',
		'sys_file',
		`INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by)
			SELECT f.id::uuid, f.name, f.mime, f.size, f.key, f.sha256, 'sys_conversation.outputs', ${chain.p(now)}::timestamptz, ${chain.p(member)}
			FROM jsonb_to_recordset(${chain.p(JSON.stringify(files))}::jsonb)
				AS f(id text, name text, mime text, size bigint, key text, sha256 text)`
	);
	return { chain, select: '' };
};
