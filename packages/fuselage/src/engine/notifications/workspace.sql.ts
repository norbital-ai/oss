// The workspace notices' statements (`workspace.ts`), each built whole from its inputs and described against the schema
// by `workspace.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { WorkspaceAlerts } from '../../protocol/shell-schemas.ts';
import type { Commit } from '../db/captured.ts';
import { next_due } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import { noticePiece, OWN_RECIPIENT } from './queue.ts';
import type { LocalizedWorkspaceNote } from './workspace.ts';

/** SQL: staff member `u` hears note `n`. */
const HEARS = `u.active AND u.kind = 'staff' AND CASE n."to"
	WHEN '"everyone"' THEN true WHEN '"admins"' THEN u.admin ELSE n."to"->>'member' = u.id END`;
/** The `sys_config` key of the workspace's alert settings. */
export const ALERTS_KEY = 'alerts';

/** The workspace's alert settings, if any were saved. */
export const alertsSql = (): Sql => ({
	text: 'SELECT value FROM sys_config WHERE key = $1',
	params: [ALERTS_KEY]
});

/** The workspace's alert settings, saved. */
export const saveAlertsSql = (settings: WorkspaceAlerts): Sql => ({
	text: `INSERT INTO sys_config (key, value) VALUES ($1, $2)
				ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
	params: [ALERTS_KEY, JSON.stringify(settings)]
});

/** Each note in the inbox of every staff member who hears it, once, with its deliveries. */
export const toldCommit = (notes: readonly LocalizedWorkspaceNote[]): Commit => {
	const c = new Chain();
	noticePiece(
		c,
		'told',
		`INSERT INTO sys_notification (id, source, recipient, member, title, body, link, once, attachments, at)
SELECT 'event:' || n.id || ':' || u.id, 'workspace',
	CASE WHEN n.i18n IS NULL THEN ${OWN_RECIPIENT} ELSE ${OWN_RECIPIENT} || jsonb_build_object('i18n', n.i18n) END,
	u.id, n.title, n.body, n.link,
	'event:' || n.id || ':' || u.id, '[]'::jsonb, n.at::timestamptz
FROM jsonb_to_recordset(${c.p(JSON.stringify(notes))}::jsonb)
	AS n(id text, at text, title text, body text, "to" jsonb, link jsonb, i18n jsonb)
JOIN sys_user u ON ${HEARS}
ON CONFLICT (once) DO NOTHING`
	);
	return { chain: c, select: `${next_due(c)}::text AS next_due` };
};
