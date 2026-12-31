// The runs reads' statements (`rows.ts`), described against the schema by `rows.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { actor_ref } from '../access/actor.ts';
import type { Authority } from '../contracts.ts';
import { AUTOMATIONS_DISABLED_KEY } from './disabled.ts';
import { RUN_VIEW_COLUMNS, visible_run_names, type RunsIR } from './rows.ts';

/** One page of the runs `auth` may list, newest first, and one run past it; `after` is the last run of the page before. */
export const runListSql = (
	auth: Authority,
	read: Partial<RunsIR>,
	after: readonly [due_at: string, id: string] | null,
	limit: number
): Sql => {
	const a = auth.actor,
		{ match } = read;
	return {
		// an input condition holds only where `canInspectRun` shows the input: the same test over the row's columns
		text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run
		WHERE ($1 OR actor = $2 OR automation IN (SELECT jsonb_array_elements_text($3::jsonb))) AND ($4::text IS NULL OR automation = $4) AND ($5::text IS NULL OR id = $5)
		AND ($6::text IS NULL OR id = $6) AND ($7::text IS NULL OR state = $7)
		AND ($8::jsonb IS NULL OR (input = $8::jsonb AND (
			($1 OR automation IN (SELECT jsonb_array_elements_text($3::jsonb)) OR starter->'actor' = $9::jsonb) AND (cause <> 'effect' OR $1)
			OR (cause = 'start' AND actor = $2))))
		AND ($10::text IS NULL OR cause = $10) AND ($11::timestamptz IS NULL OR due_at >= $11::timestamptz) AND ($12::timestamptz IS NULL OR due_at < $12::timestamptz)
		AND ($13::timestamptz IS NULL OR (due_at, id COLLATE "C") < ($13::timestamptz, $14::text COLLATE "C"))
		ORDER BY sys_run.due_at DESC, id COLLATE "C" DESC LIMIT ${limit + 1}`,
		params: [
			auth.admin,
			actor_ref(a),
			JSON.stringify(visible_run_names(auth)),
			read.automation ?? null,
			read.id ?? null,
			match?.id?.eq ?? null,
			match?.status?.eq ?? null,
			match?.input === undefined ? null : JSON.stringify(match.input.eq),
			JSON.stringify(a),
			match?.cause?.eq ?? null,
			match?.due_at?.gte ?? null,
			match?.due_at?.lt ?? null,
			after?.[0] ?? null,
			after?.[1] ?? null
		]
	};
};

/** The automations turned off, how many runs of each of `names` wait and run, and the last run of each. */
export const queueAutomationsSql = (names: readonly string[]): readonly Sql[] => [
	{
		text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${AUTOMATIONS_DISABLED_KEY}'), '[]') AS value`,
		params: []
	},
	{
		text: `SELECT automation,
				count(*) FILTER (WHERE state = 'queued')::int AS waiting,
				count(*) FILTER (WHERE state = 'running')::int AS running
			FROM sys_run
			WHERE state IN ('queued', 'running')
				AND automation = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
			GROUP BY automation`,
		params: [JSON.stringify(names)]
	},
	{
		text: `SELECT DISTINCT ON (automation)
				automation, id, state, cause, due_at::text AS due_at, finished_at::text AS finished_at, error->>'code' AS error_code
			FROM sys_run
			WHERE automation = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
			ORDER BY automation, due_at DESC, id COLLATE "C" DESC`,
		params: [JSON.stringify(names)]
	}
];
