// A restore's identity statements (`maintenance.ts`), each built whole from its inputs and described against the schema by
// `maintenance.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { q } from '@norbital-ai/store';
import { catalog } from '../../protocol/catalog.ts';
import type { EngineManifest } from '../manifest.ts';

/** Every user and session, as one JSON text. */
export const captureIdentitySql = (): Sql => ({
	text: `SELECT jsonb_build_object('users', COALESCE((SELECT jsonb_agg(to_jsonb(u)) FROM sys_user u), '[]'::jsonb), 'sessions', COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM sys_session s), '[]'::jsonb))::text`,
	params: []
});
/** The users and sessions of `snapshot` (`captureIdentitySql`) in place of the ones here. */
export const restoreIdentitySql = (manifest: EngineManifest, snapshot: string): readonly Sql[] => {
	const models = catalog(manifest).models;
	const columns = (table: string) =>
		[...(models.get(table)?.fields.values() ?? [])]
			.filter((field) => field.computed !== true && field.derived !== true)
			.map((field) => field.column);
	const users = columns('sys_user'),
		sessions = columns('sys_session');
	const update = users
		.filter((name) => name !== 'id' && name !== 'revision' && name !== 'created_at')
		.map((name) => `${q(name)} = EXCLUDED.${q(name)}`);
	return [
		{ text: 'DELETE FROM sys_session', params: [] },
		// Clear unique contacts before reassignment; target-only principals remain inactive for historical references.
		{
			text: 'UPDATE sys_user SET email = NULL, phone = NULL, active = false, admin = false, team = NULL, party = NULL, revision = revision + 1',
			params: []
		},
		{
			text: `INSERT INTO sys_user (${users.map(q).join(', ')}) SELECT ${users.map(q).join(', ')} FROM jsonb_populate_recordset(NULL::sys_user, $1::jsonb->'users') ON CONFLICT (id) DO UPDATE SET ${update.join(', ')}, revision = greatest(sys_user.revision, EXCLUDED.revision) + 1`,
			params: [snapshot]
		},
		{
			text: `INSERT INTO sys_session (${sessions.map(q).join(', ')}) SELECT ${sessions.map(q).join(', ')} FROM jsonb_populate_recordset(NULL::sys_session, $1::jsonb->'sessions')`,
			params: [snapshot]
		}
	];
};
