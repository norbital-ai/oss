// The sealed credentials' statements (`credentials.ts`), each built whole from its inputs and described against the
// schema by `credentials.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { InstanceRow } from './credentials.ts';

const ROW = 'integration, owner, active, configuration, import_start';
/** One stored credential. */
type Sealed = { readonly name: string; readonly sealed: string };

/** An instance, its epoch and its credentials in name order, as `takeSql` compares them. */
export const loadSql = (instance: string): Sql => ({
	text: `SELECT ${ROW}, epoch, coalesce((SELECT jsonb_agg(jsonb_build_object('name', c.name, 'sealed', c.sealed) ORDER BY c.name) FROM fus_credential c WHERE c.instance = i.id), '[]'::jsonb) AS sealed FROM sys_integration i WHERE i.id = $1`,
	params: [instance]
});

/** An instance's new epoch, taken only while its epoch, row and credentials are the ones read. */
export const takeSql = (
	instance: string,
	epoch: string,
	read: {
		readonly epoch: string | null;
		readonly row: InstanceRow;
		readonly sealed: readonly Sealed[];
	}
): readonly Sql[] => [
	{ text: 'SELECT id FROM sys_integration WHERE id = $1 FOR UPDATE', params: [instance] },
	{
		text: `WITH moved AS (UPDATE sys_integration i SET epoch = $2 WHERE i.id = $1 AND i.epoch IS NOT DISTINCT FROM $3::text
							AND jsonb_build_object('integration', i.integration, 'owner', i.owner, 'active', i.active, 'configuration', i.configuration, 'import_start', i.import_start) = $4::jsonb
							AND coalesce((SELECT jsonb_agg(jsonb_build_object('name', c.name, 'sealed', c.sealed) ORDER BY c.name) FROM fus_credential c WHERE c.instance = i.id), '[]'::jsonb) = $5::jsonb RETURNING 1)
							SELECT (SELECT count(*) FROM moved)::int AS held, EXISTS (SELECT 1 FROM sys_integration WHERE id = $1) AS known`,
		params: [instance, epoch, read.epoch, JSON.stringify(read.row), JSON.stringify(read.sealed)]
	}
];

/** An instance, its epoch and its credentials. */
export const readSql = (instance: string): Sql => ({
	text: `SELECT ${ROW}, epoch, coalesce((SELECT jsonb_agg(jsonb_build_object('name', c.name, 'sealed', c.sealed)) FROM fus_credential c WHERE c.instance = i.id), '[]'::jsonb) AS sealed FROM sys_integration i WHERE i.id = $1`,
	params: [instance]
});

/** The credentials an instance's link sets and unsets under `epoch`, with `next` as its epoch where it rotates. */
export const writeSql = (
	instance: string,
	epoch: string | null,
	set: readonly Sealed[],
	unset: readonly string[],
	next: string | null,
	rotate: boolean
): Sql => ({
	text: `WITH fence AS (SELECT id FROM sys_integration WHERE id = $1 AND epoch IS NOT DISTINCT FROM $2 FOR UPDATE),
			moved AS (UPDATE sys_integration SET epoch = $5::text WHERE $6::boolean AND id IN (SELECT id FROM fence) RETURNING 1),
			rested AS (UPDATE sys_sync SET health = health - 'failures' - 'retry_at' WHERE instance IN (SELECT id FROM fence)),
			up AS (INSERT INTO fus_credential (instance, name, sealed) SELECT $1, v.name, v.sealed FROM jsonb_to_recordset($3::jsonb) AS v(name text, sealed text) WHERE EXISTS (SELECT 1 FROM fence) ON CONFLICT (instance, name) DO UPDATE SET sealed = excluded.sealed RETURNING 1),
			gone AS (DELETE FROM fus_credential WHERE instance = $1 AND name IN (SELECT jsonb_array_elements_text($4::jsonb)) AND EXISTS (SELECT 1 FROM fence) RETURNING 1)
			SELECT (SELECT count(*) FROM fence)::int AS held, EXISTS (SELECT 1 FROM sys_integration WHERE id = $1) AS known`,
	params: [instance, epoch, JSON.stringify(set), JSON.stringify(unset), next, rotate]
});
