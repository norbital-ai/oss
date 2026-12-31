// The assistant's settings and spending statements (`settings.ts`), each built whole from its inputs and described
// against the schema by `settings.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { AgentSettings } from '../../protocol/shell-schemas.ts';
import { sql } from '../db/sql.ts';
import { TASK } from './schema.ts';
import { AGENT_KEY } from './settings.ts';

/** The stored settings. */
export const agentSettingsSql = (): Sql =>
	sql(`SELECT value FROM sys_config WHERE key = '${AGENT_KEY}'`);

/** Stores the settings. */
export const saveAgentSettingsSql = (s: AgentSettings): Sql =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ('${AGENT_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		JSON.stringify(s)
	);

const MONTH_SPEND = `'agent.spend.' || to_char(date_trunc('month', now() AT TIME ZONE 'UTC'), 'YYYY-MM')`;
/** The current UTC month's bucket of non-chat AI spend: the workspace's, or the `member`'s (a SQL value) when not null. */
const spendBucket = (member: string) => `${MONTH_SPEND} || coalesce('.m.' || ${member}::text, '')`;
/** What of the workspace's bucket translating records cost. */
const TRANSLATION_SPEND = `${MONTH_SPEND} || '.translation'`;
/** Adds `$1` USD to a bucket. */
const addTo = (
	bucket: string
) => `INSERT INTO sys_config (key, value) VALUES (${bucket}, ($1::float8)::text)
	ON CONFLICT (key) DO UPDATE SET value = ((coalesce(nullif(sys_config.value, ''), '0')::float8) + $1::float8)::text`;

/** Adds to this month's bucket: the workspace's, or `member`'s when not null. */
export const recordSpendSql = (costUsd: number, member: string | null): Sql =>
	sql(addTo(spendBucket('$2')), costUsd, member);

/** Adds to this month's cost of translating records. */
export const recordTranslationSql = (costUsd: number): Sql =>
	sql(addTo(TRANSLATION_SPEND), costUsd);

/** What translating records cost this calendar month (UTC). */
export const translationSpentSql = (): Sql =>
	sql(
		`SELECT coalesce((SELECT nullif(value, '')::float8 FROM sys_config WHERE key = ${TRANSLATION_SPEND}), 0)::float8`
	);

/** What replies and AI facilities cost this calendar month (UTC): the workspace's, or `member`'s own when not null. */
export const spentSql = (member: string | null): Sql =>
	sql(
		`SELECT (coalesce((
				SELECT sum((m.meta->'usage'->>'cost')::float8)
				FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation
				WHERE m.copied_from IS NULL AND m.meta->>'tag' IN ('reply', 'failed')
				  AND m.created_at >= date_trunc('month', now())
				  AND ($1::text IS NULL OR c.owner = $1)
			), 0) + coalesce((
				SELECT (nullif(value, ''))::float8 FROM sys_config WHERE key = ${spendBucket('$1')}
			), 0))::float8`,
		member
	);

/** What system agents' tasks cost: this calendar month (UTC) across all of them, or `task`'s alone since it began. */
export const tasksSpentSql = (task: string | null): Sql =>
	sql(
		`SELECT coalesce(sum((m.meta->'usage'->>'cost')::float8), 0)::float8
			FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation
			WHERE c.kind = '${TASK}' AND m.copied_from IS NULL AND m.meta->>'tag' IN ('reply', 'failed')
			  AND CASE WHEN $1::text IS NULL THEN m.created_at >= date_trunc('month', now()) ELSE c.id = $1 END`,
		task
	);
