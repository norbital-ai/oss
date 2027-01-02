// Captured run-state mutations and authorized native commands.
import { Clock, Deferred, Effect, Option, PubSub, Schema } from 'effect';
import type { Authority } from '../contracts.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import { TenantDb } from '../db/tenant-db.ts';
import type { makeParking } from '../parking.ts';
import { Live, Manifest, RunEnds, Wake } from '../services.ts';
import { canInspectRun, RowSchema, RunViewRow, run_view } from './rows.ts';
import { iso } from './time.ts';
import { FailedRun, type makeRunsEnded } from './ended.ts';
import {
	bootCheckSql,
	bootCommit,
	claimCommit,
	inheritedCommit,
	nextSql,
	scopeSql,
	stopCommit,
	viewSql
} from './store.sql.ts';

const BootCheck = Schema.Struct({
	dirty: Schema.Boolean,
	next: Schema.NullOr(Schema.String),
	scope: Schema.NullOr(Schema.String)
});
const BootResult = Schema.Struct({
	...CapturedResult.fields,
	next: Schema.NullOr(Schema.String),
	failed: Schema.Array(FailedRun),
	stopped: Schema.Array(Schema.String),
	released: Schema.Array(Schema.String)
});
const ClaimResult = Schema.Struct({
	...CapturedResult.fields,
	runs: Schema.Array(RowSchema),
	failed: Schema.Array(FailedRun),
	stopped: Schema.Array(Schema.String),
	next: Schema.NullOr(Schema.String),
	more: Schema.Boolean
});
const StopResult = Schema.Struct({
	...CapturedResult.fields,
	rows: Schema.Array(RunViewRow)
});

export const makeRunStore = Effect.fn('Runs.store')(function* (
	parking: Pick<ReturnType<typeof makeParking>, 'parked'>,
	capacities: Readonly<Record<string, number>>,
	halts: Map<string, Deferred.Deferred<void>>,
	stopping: Set<string>,
	failed: Effect.Success<typeof makeRunsEnded>
) {
	const m = yield* Manifest,
		db = yield* TenantDb,
		live = yield* Live,
		wake = yield* Wake,
		ends = yield* RunEnds;
	const ended = Effect.fn('Runs.ended')(function* (runs: readonly FailedRun[]) {
		if (runs.length === 0) return;
		yield* PubSub.publish(
			ends,
			runs.map((run) => run.id)
		);
		yield* failed.lost(runs);
	});
	const boot = Effect.fn('Runs.boot')(function* (scope: string = '') {
		const nowIso = iso(yield* Clock.currentTimeMillis);
		const checked = yield* db.one(BootCheck, bootCheckSql(m, nowIso));
		const held = Option.isSome(checked) ? checked.value.scope : null,
			copied = scope !== '' && held !== null && held !== scope;
		if (scope !== '' && held !== scope) {
			if (copied)
				yield* nativeCommit(db.write, live.publish, inheritedCommit(nowIso).chain, CapturedResult);
			yield* db.write(scopeSql(scope));
		}
		if (Option.isSome(checked) && !checked.value.dirty && !copied) {
			yield* wake.settle(checked.value.next);
			return [];
		}
		const settled = bootCommit(m, nowIso);
		const result = yield* nativeCommit(
			db.write,
			live.publish,
			settled.chain,
			BootResult,
			settled.select
		);
		// before anything else is queued: what administrators are sent of a failure comes after what this read
		yield* wake.settle(result.next);
		yield* ended(result.failed);
		if (result.stopped.length > 0) yield* PubSub.publish(ends, result.stopped);
		return result.released;
	});
	const claim = Effect.fn('Runs.claim')(function* (now: number, pruned: boolean = false) {
		const empty: {
			readonly runs: readonly (typeof RowSchema.Type)[];
			readonly next: string | null | undefined;
			readonly more: boolean;
		} = {
			runs: [],
			next: undefined,
			more: false
		};
		if (parking.parked) return empty;
		const taken = claimCommit(m, capacities, now, pruned);
		const result = yield* nativeCommit(
			db.write,
			live.publish,
			taken.chain,
			ClaimResult,
			taken.select
		);
		yield* ended(result.failed);
		if (result.stopped.length > 0) yield* PubSub.publish(ends, result.stopped);
		const answer: {
			readonly runs: readonly (typeof RowSchema.Type)[];
			readonly next: string | null | undefined;
			readonly more: boolean;
		} = {
			runs: result.runs,
			next: result.next,
			more: result.more
		};
		return answer;
	});
	const next = Effect.suspend(() => db.value(Schema.NullOr(Schema.String), nextSql(capacities)));
	const view = (authority: Authority, id: string) =>
		db
			.one(RunViewRow, viewSql(id))
			.pipe(
				Effect.map((row) =>
					Option.flatMap(row, (value) => Option.fromNullishOr(run_view(authority, value)))
				)
			);
	const stop = Effect.fn('Runs.stop')(function* (authority: Authority, id: string) {
		const found = yield* db.one(RunViewRow, viewSql(id));
		if (Option.isNone(found) || !canInspectRun(authority, found.value)) return Option.none();
		const stopped = stopCommit(id, iso(yield* Clock.currentTimeMillis));
		const result = yield* nativeCommit(
			db.write,
			live.publish,
			stopped.chain,
			StopResult,
			stopped.select
		);
		if (result.rows.length > 0) {
			const halt = halts.get(id);
			if (halt !== undefined) {
				stopping.add(id);
				yield* Deferred.succeed(halt, undefined);
			}
			yield* PubSub.publish(ends, [id]);
		}
		return Option.fromNullishOr(run_view(authority, result.rows[0] ?? found.value));
	});
	return { boot, claim, next, view, stop };
});
