// The settings pages' reads (`data.ts`), each built whole from its inputs and described against the schema by
// `data.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../../engine/db/sql.ts';
import { EMAIL_CHANGE_PREFIX } from '../../engine/identity/members.ts';
import { SIGNUP_KEY } from '../../engine/identity/session.ts';
import { accessConfigSql } from '../../engine/identity/settings.sql.ts';
import { RETENTION_KEY } from '../../engine/runs/retention.ts';
import { THEME_KEY } from '../../engine/theme.ts';

/**
 * The settings pages' rows, one trip: members, invitations, API keys, the last day's outbound deliveries, sign-up,
 * integration instances, envoys, their channels, retention, access, theme and pending email changes.
 */
export const settingsReads = (now: string): readonly Sql[] => [
	// administrators first, then staff, then external members; by name, else address. Anonymous visitors are no members.
	sql(`SELECT u.id, u.revision::int AS revision, u.email, u.phone, u.telegram, u.slack, u.discord, u.name, u.kind, u.active, u.admin, u.team, u.last_seen::text AS last_seen
			FROM sys_user u WHERE u.kind <> 'anonymous' ORDER BY u.admin DESC, u.kind = 'external', lower(coalesce(nullif(u.name, ''), u.email, u.phone, '')), u.id`),
	sql(
		`SELECT id, email, phone, team, external, CASE WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN revoked_at IS NOT NULL THEN 'revoked'
			WHEN expires_at <= $1::timestamptz THEN 'expired' ELSE 'open' END AS status, expires_at::text AS expires_at FROM sys_invitation ORDER BY expires_at DESC`,
		now
	),
	sql(
		'SELECT id, name, prefix, team, created_by, created_at::text AS created_at, revoked_at::text AS revoked_at, last_used_at::text AS last_used_at FROM sys_api_key ORDER BY name, id'
	),
	sql(
		`SELECT integration, count(*) FILTER (WHERE status IN ('sent', 'deferred', 'delivered', 'read', 'opened', 'replied'))::int AS sent, count(*) FILTER (WHERE status IN ('queued', 'sending') AND attempts = 0)::int AS pending,
			count(*) FILTER (WHERE status IN ('queued', 'sending') AND attempts > 0)::int AS retrying, count(*) FILTER (WHERE status IN ('failed', 'uncertain', 'bounced', 'complained'))::int AS failed, count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
			min(next_attempt_at) FILTER (WHERE status = 'queued' AND attempts > 0)::text AS next_retry,
			(array_agg(error ORDER BY created_at DESC) FILTER (WHERE status IN ('failed', 'uncertain', 'bounced', 'complained') AND error IS NOT NULL))[1] AS last_error
			FROM sys_message WHERE direction = 'outbound' AND created_at > $1::timestamptz - interval '1 day' GROUP BY integration`,
		now
	),
	sql(`SELECT value FROM sys_config WHERE key = '${SIGNUP_KEY}'`),
	sql(
		'SELECT id, name, integration, owner, active, state, listen, classifier, status, configuration, revision::int AS revision FROM sys_integration ORDER BY name, id'
	),
	sql(
		'SELECT id::text AS id, name, audience, task, policies, group_messages, delegation, triage, dm, active FROM sys_envoy ORDER BY name, id'
	),
	sql(
		'SELECT id::text AS id, envoy::text AS envoy, integration, scope, group_messages, active, revision::int AS revision FROM sys_envoy_channel ORDER BY id'
	),
	sql(
		`SELECT coalesce((SELECT value FROM sys_config WHERE key = '${RETENTION_KEY}'), '{}') AS value`
	),
	accessConfigSql(),
	sql(`SELECT value FROM sys_config WHERE key = '${THEME_KEY}'`),
	sql(`SELECT key, value FROM sys_config WHERE key LIKE '${EMAIL_CHANGE_PREFIX}%'`)
];
