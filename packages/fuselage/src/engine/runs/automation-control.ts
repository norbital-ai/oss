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
import { disableCommit, enableCommit } from './automation-control.sql.ts';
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
		const disabled = disableCommit(automation, nowIso);
		const result = yield* nativeCommit(
			ports.db.write,
			ports.publish,
			disabled.chain,
			Schema.Struct({
				...CapturedResult.fields,
				stopped_ids: Schema.Array(Schema.String),
				dropped_timers: Schema.Int,
				next_due: Schema.NullOr(Schema.String)
			}),
			disabled.select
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

	yield* nativeCommit(
		ports.db.write,
		ports.publish,
		enableCommit(automation).chain,
		CapturedResult
	);
	const next = yield* reconcileTimers(ports.manifest, ports.rawDb ?? ports.db, nowIso);
	if (next !== null && ports.deadlines !== undefined) yield* ports.deadlines.announce(next);
	return { automation, enabled: true, stopped: 0 };
});
