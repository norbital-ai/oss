// Admin-only runtime toggle (`setAutomationEnabled`) for declared `mode: 'job'` automations.
// Turning a job off atomically updates `sys_config 'automations.disabled'`, stops waiting `queued`
// runs, and deletes armed `fus_timer` rows in one single-CTE `nativeCommit` + `PubSub.publish(ends)`.
// Turning it back on removes the entry and arms its future deadlines, in one statement as well.
import { Clock, Effect, PubSub, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { EngineError } from '../errors.ts';
import type { EngineManifest } from '../manifest.ts';
import { CapturedResult, type CommitPublication, nativeCommit } from '../db/captured.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { WakeShape } from '../services.ts';
import { afterOff, afterOn, refusesSwitch, type WakeWord } from './automation-control.kernel.ts';
import { disableCommit, enableCommit } from './automation-control.sql.ts';
import { settleWake } from './deadlines.ts';
import { iso } from './time.ts';
import { boot_timers, cronZones } from './timers.ts';

export type SetAutomationEnabledPorts = {
	readonly manifest: EngineManifest;
	/** Primary write DB (may be wrapped by `guarded()` for confirmed Norbius tool calls). */
	readonly db: TenantDbShape;
	/** The DB under it, for what a switch reads. */
	readonly rawDb?: TenantDbShape | undefined;
	readonly publish: CommitPublication;
	readonly ends?: PubSub.PubSub<readonly string[]> | undefined;
	readonly wake: WakeShape;
};

const tell = (wake: WakeShape, db: TenantDbShape, word: WakeWord) => {
	switch (word.tag) {
		case 'settle':
			return settleWake(wake, db, word.due);
		case 'at':
			return wake.at(word.due);
		case 'nothing':
			return Effect.void;
	}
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
	const refusal = refusesSwitch(spec);
	if (refusal === 'undeclared')
		return yield* Effect.fail(
			FuselageError.make('not_found', 'admission', `'${automation}' is not a declared automation.`)
		);
	if (refusal === 'called')
		return yield* Effect.fail(
			FuselageError.make(
				'invalid_input',
				'admission',
				`Call-mode automation '${automation}' cannot be turned off.`
			)
		);
	const nowIso = iso(yield* Clock.currentTimeMillis),
		reads = ports.rawDb ?? ports.db;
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
		const told = afterOff({
			stopped: result.stopped_ids.length,
			droppedTimers: result.dropped_timers,
			next: result.next_due
		});
		if (told.ends && ports.ends !== undefined)
			yield* PubSub.publish(ports.ends, result.stopped_ids);
		yield* tell(ports.wake, reads, told.wake);
		return { automation, enabled: false, stopped: result.stopped_ids.length };
	}

	const compiled = yield* boot_timers(ports.manifest),
		own = {
			time: compiled.time.filter((trigger) => trigger.automation === automation),
			dynamicCrons: compiled.dynamicCrons.filter((cron) => cron.automation === automation)
		};
	const on = enableCommit(
		ports.manifest,
		automation,
		own,
		yield* cronZones(reads, own.dynamicCrons),
		nowIso
	);
	const { next_due } = yield* nativeCommit(
		ports.db.write,
		ports.publish,
		on.chain,
		Schema.Struct({ ...CapturedResult.fields, next_due: Schema.NullOr(Schema.String) }),
		on.select
	);
	yield* tell(ports.wake, reads, afterOn(next_due));
	return { automation, enabled: true, stopped: 0 };
});
