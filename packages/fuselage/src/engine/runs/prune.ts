import { DateTime, Effect, Schema } from 'effect';
import { madeBy } from '../log.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import type { EngineError } from '../errors.ts';
import { Logs } from '../ports.ts';
import { prune_history } from '../query/history.ts';
import { Live, Manifest } from '../services.ts';
import { continuePruneCommit, pruneCommit } from './prune.sql.ts';
import { iso } from './time.ts';
import { RETENTION_HOUR, retentionState, type Retention } from './retention.ts';

/**
 * The built-in retention pass: a platform job in every workspace, never an authored automation, so no app, automation
 * list or assistant can start it. It runs while the database is awake for other work and never wakes it.
 */
export const PRUNE = 'fuselage.prune';
/** How many messages one pass clears of their hint. */
export const HINT_BATCH = 32;
const DAY = 86_400_000;

/** Retention and its continuation belong to the run generation that admits the pass. */
export const makePruner = Effect.fn('Runs.pruning')(function* () {
	const m = yield* Manifest,
		db = yield* TenantDb,
		live = yield* Live,
		logs = yield* Logs;
	/** The workspace-zone date of `now` with its day starting at `03:00`: a pass belongs to that quiet boundary's day. */
	const dayOf = (now: number) =>
		DateTime.formatIsoDate(
			DateTime.makeZonedUnsafe(now - RETENTION_HOUR * 3_600_000, { timeZone: m.workspace.tz })
		);
	/** The day this generation last checked whether a pass was due. */
	let checked: string | undefined;
	const prune = Effect.fn('Runs.prune')(function* (
		now: number,
		retention?: Retention
	): Effect.fn.Return<{ deleted: number; continued?: number }, EngineError> {
		const r = retention ?? (yield* retentionState(db)).settings;
		const pass = pruneCommit(m, iso(now), r, dayOf(now));
		const { selected, deleted, more, expired } = yield* nativeCommit(
			db.write,
			live.publish,
			pass.chain,
			Schema.Struct({
				...CapturedResult.fields,
				selected: Schema.Number,
				deleted: Schema.Number,
				more: Schema.Boolean,
				expired: Schema.Number
			}),
			pass.select
		);
		// the history horizon: 256 revisions per row, never an open restore point or an erased revision; a capped batch of
		// records per pass, as the tables above
		const pruned = yield* prune_history(db);
		if (selected > 0 && deleted === 0)
			return yield* Effect.fail(
				FuselageError.make(
					'no_progress',
					'commit',
					`fuselage.prune: a pass selected ${selected} rows and deleted 0; it stops`
				)
			);
		if (!more && !pruned.more && expired < HINT_BATCH) return { deleted: deleted + pruned.deleted };
		yield* nativeCommit(
			db.write,
			live.publish,
			continuePruneCommit(iso(now)).chain,
			CapturedResult
		);
		return { deleted: deleted + pruned.deleted, continued: now };
	});
	/**
	 * The first tick of each workspace-zone day (from the fixed 03:00 quiet boundary) reads retention settings and runs
	 * the daily cleanup pass; `undefined` when today's pass already ran or made no progress. Ticks run only while the
	 * database is awake for other work, so retention never wakes it, and system hygiene is never delayed.
	 */
	const daily = Effect.fn('Runs.daily')(function* (
		now: number
	): Effect.fn.Return<{ deleted: number; continued?: number } | undefined, EngineError> {
		const today = dayOf(now);
		if (checked === today) return undefined;
		const { settings, pass } = yield* retentionState(db);
		checked = today;
		if (pass !== null && Date.parse(today) - Date.parse(pass) < DAY) return undefined;
		return yield* prune(now, settings).pipe(
			Effect.catchTag('FuselageError', (error): Effect.Effect<undefined, EngineError> =>
				error.code !== 'no_progress'
					? Effect.fail(error)
					: logs
							.write({
								severity: 'warn',
								event: 'prune.no_progress',
								attributes: { code: error.code, message: error.message }
							})
							.pipe(madeBy({ by: 'workspace', automation: PRUNE }), Effect.as(undefined))
			)
		);
	});
	return { prune, daily };
});
