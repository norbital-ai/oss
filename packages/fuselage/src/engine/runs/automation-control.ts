// Admin-only runtime toggle (`setAutomationEnabled`) for declared `mode: 'job'` automations.
// Turning a job off atomically updates `sys_config 'automations.disabled'`, stops waiting `queued`
// runs, and deletes armed `fus_timer` rows in one single-CTE `nativeCommit` + `PubSub.publish(ends)`.
// Turning it back on removes the entry and calls `reconcileTimers` to re-arm future deadlines.
import { Clock, Effect, PubSub, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { EngineError } from '../errors.ts';
import type { EngineManifest } from '../manifest.ts';
import { CapturedResult, type CommitPublication, nativeCommit } from '../db/captured.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { DeadlinesShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { AUTOMATIONS_DISABLED_KEY, DISABLED_ERROR } from './disabled.ts';
import { runPiece } from './rows.ts';
import { iso } from './time.ts';
import { reconcileTimers } from './timers.ts';

export type SetAutomationEnabledPorts = {
	readonly manifest: EngineManifest;
	/** Primary write DB (may be wrapped by `guarded()` for confirmed Norbius tool calls). */
	readonly db: TenantDbShape;
	/** Underlying unguarded DB for post-commit timer reconciliation on re-enable. */
	readonly rawDb?: TenantDbShape | undefined;
	readonly publish: CommitPublication;
	readonly ends?: PubSub.PubSub<readonly string[]> | undefined;
	readonly deadlines?: DeadlinesShape | undefined;
};

/**
 * Turns a declared `mode: 'job'` automation on or off.
 * Rejects unknown names, `mode: 'call'` RPCs, model effects, and platform jobs.
 */
export const setAutomationEnabled = Effect.fn('Runs.setAutomationEnabled')(function* (
	ports: SetAutomationEnabledPorts,
	automation: string,
	enabled: boolean
): Effect.fn.Return<
	{ readonly automation: string; readonly enabled: boolean; readonly stopped: number },
	EngineError
> {
	const spec = Object.hasOwn(ports.manifest.automations, automation)
		? ports.manifest.automations[automation]
		: undefined;
	if (spec === undefined)
		return yield* Effect.fail(
			FuselageError.make('not_found', 'admission', `'${automation}' is not a declared automation.`)
		);
	if (spec.mode === 'call')
		return yield* Effect.fail(
			FuselageError.make(
				'invalid_input',
				'admission',
				`Call-mode automation '${automation}' cannot be turned off.`
			)
		);
	const nowIso = iso(yield* Clock.currentTimeMillis);
	if (!enabled) {
		const c = new Chain();
		const name = c.p(automation);
		const at = c.p(nowIso);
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
		c.cte(
			'dropped_timers',
			`DELETE FROM fus_timer WHERE automation = ${name}::text RETURNING kind`
		);
		const result = yield* nativeCommit(
			ports.db.write,
			ports.publish,
			c,
			Schema.Struct({
				...CapturedResult.fields,
				stopped_ids: Schema.Array(Schema.String),
				dropped_timers: Schema.Int,
				next_due: Schema.NullOr(Schema.String)
			}),
			`(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM stopped_runs) AS stopped_ids,
			 (SELECT count(*)::int FROM dropped_timers) AS dropped_timers,
			 least(
				(SELECT min(due_at) FROM sys_run WHERE state = 'queued' AND id NOT IN (SELECT id FROM stopped_runs)),
				(SELECT min(due_at) FROM fus_timer WHERE automation <> ${name}::text)
			 )::text AS next_due`
		);
		if (result.stopped_ids.length > 0 && ports.ends !== undefined)
			yield* PubSub.publish(ports.ends, result.stopped_ids);
		if (
			(result.stopped_ids.length > 0 || result.dropped_timers > 0) &&
			ports.deadlines !== undefined
		)
			yield* ports.deadlines.settle(result.next_due);
		return { automation, enabled: false, stopped: result.stopped_ids.length };
	}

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
	yield* nativeCommit(ports.db.write, ports.publish, c, CapturedResult);
	const next = yield* reconcileTimers(ports.manifest, ports.rawDb ?? ports.db, nowIso);
	if (next !== null && ports.deadlines !== undefined) yield* ports.deadlines.announce(next);
	return { automation, enabled: true, stopped: 0 };
});
