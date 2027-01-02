// The automation switch's statements (`automation-control.ts`), described against the schema by
// `automation-control.verify.sql.ts`.
import type { Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { Chain } from '../write/sql.ts';
import { AUTOMATIONS_DISABLED_KEY, DISABLED_ERROR } from './disabled.ts';
import { runPiece } from './rows.ts';
import type { CompiledTimers } from './timers.ts';
import { armTurnedOn } from './timers.sql.ts';

/** An automation turned off: its name kept in the setting, its queued runs stopped and its timers dropped. */
export const disableCommit = (automation: string, now: string): Commit => {
	const c = new Chain();
	const name = c.p(automation);
	const at = c.p(now);
	const errJson = c.p(DISABLED_ERROR);
	c.cte(
		'disabled_cfg',
		`INSERT INTO sys_config (key, value) VALUES ('${AUTOMATIONS_DISABLED_KEY}', jsonb_build_array(${name}::text)::text)
			ON CONFLICT (key) DO UPDATE SET value = (
				CASE
					WHEN coalesce(sys_config.value::jsonb, '[]'::jsonb) ? ${name}::text
					THEN sys_config.value::jsonb
					ELSE coalesce(sys_config.value::jsonb, '[]'::jsonb) || jsonb_build_array(${name}::text)
				END
			)::text
			RETURNING key`
	);
	runPiece(
		c,
		'stopped_runs',
		`UPDATE sys_run SET state = 'stopped', key = NULL, finished_at = ${at}::timestamptz, error = ${errJson}::jsonb
			WHERE automation = ${name}::text AND state = 'queued'`,
		{ returning: 'id' }
	);
	c.cte('dropped_timers', `DELETE FROM fus_timer WHERE automation = ${name}::text RETURNING kind`);
	return {
		chain: c,
		select: `(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM stopped_runs) AS stopped_ids,
			 (SELECT count(*)::int FROM dropped_timers) AS dropped_timers,
			 least(
				(SELECT min(due_at) FROM sys_run WHERE state = 'queued' AND id NOT IN (SELECT id FROM stopped_runs)),
				(SELECT min(due_at) FROM fus_timer WHERE automation <> ${name}::text)
			 )::text AS next_due`
	};
};

/**
 * An automation turned back on: its name leaves the setting and its own timers (`compiled`, with each cron's `zones`) are
 * armed, in one statement, so it never shows as on without them.
 */
export const enableCommit = (
	m: EngineManifest,
	automation: string,
	compiled: Pick<CompiledTimers, 'time' | 'dynamicCrons'>,
	zones: readonly (readonly { readonly zone: string }[])[],
	now: string
): Commit => {
	const c = new Chain();
	const name = c.p(automation);
	c.cte(
		'enabled_cfg',
		`UPDATE sys_config
		SET value = coalesce((
			SELECT jsonb_agg(elem)
			FROM jsonb_array_elements_text(coalesce(sys_config.value::jsonb, '[]'::jsonb)) elem
			WHERE elem <> ${name}::text
		), '[]'::jsonb)::text
		WHERE key = '${AUTOMATIONS_DISABLED_KEY}'
		RETURNING key`
	);
	const dues = armTurnedOn(c, m, compiled, zones, now).map(
		(name) => `(SELECT min(due_at) FROM ${name})`
	);
	return {
		chain: c,
		select: `least(${[`(SELECT min(due_at) FROM sys_run WHERE state = 'queued')`, '(SELECT min(due_at) FROM fus_timer)', ...dues].join(', ')})::text AS next_due`
	};
};
