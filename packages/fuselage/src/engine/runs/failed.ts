// A run that ended failed, wherever its end is written (its settlement, or the sweep of lost leases): an automation's is
// a workspace log line, and it and a sync's read are failures the host and the workspace's administrators hear of.
import { Clock, Effect, Schema } from 'effect';
import type { GuestOutcome } from '../contracts.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { Logs } from '../ports.ts';
import { Manifest } from '../services.ts';
import { sync_fault, syncs_of } from '../sync/index.ts';
import type { Row } from './rows.ts';

export const FailedRun = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	message: Schema.NullOr(Schema.String)
});
export type FailedRun = typeof FailedRun.Type;

/**
 * An authored refusal (its words the workspace's own, by their catalogue key) of a run a person or their agent started
 * is its answer, not a failure: whoever started it reads why.
 */
const answered = ({ trigger }: Pick<Row, 'trigger'>, outcome: GuestOutcome): boolean =>
	trigger?.kind === 'person' && outcome.kind === 'refused' && outcome.key !== undefined;

export const makeRunsFailed = Effect.gen(function* () {
	const m = yield* Manifest,
		logs = yield* Logs,
		notices = yield* WorkspaceNotices,
		syncs = syncs_of(m);
	const log = Effect.fnUntraced(function* ({ id, automation, message }: FailedRun) {
		if (!(automation in m.automations)) return;
		logs.write({
			at: new Date(yield* Clock.currentTimeMillis).toISOString(),
			severity: 'error',
			event: 'run.failed',
			invocation: id,
			run: id,
			conversation: null,
			turn: null,
			attributes: { automation, message: (message ?? '').slice(0, 500) }
		});
	});
	const tell = ({ id, automation: name, message }: FailedRun) => {
		const sync = syncs.get(name);
		if (sync !== undefined) return notices.failed(sync_fault(sync, id, `${name}: ${message ?? ''}`));
		return name in m.automations
			? notices.failed({ kind: 'automation', name, run: id, error: message ?? '' })
			: Effect.void;
	};
	return {
		/** A run whose attempts are spent. */
		settled: Effect.fn('Runs.failed')(function* (
			row: Pick<Row, 'id' | 'automation' | 'trigger'>,
			outcome: Exclude<GuestOutcome, { kind: 'ok' }>
		) {
			const message = outcome.kind === 'refused' ? outcome.message : outcome.error.message,
				run = { id: row.id, automation: row.automation, message };
			yield* log(run);
			if (!answered(row, outcome)) yield* tell(run);
		}),
		/** Runs whose host was lost too often. */
		lost: (runs: readonly FailedRun[]) =>
			Effect.forEach(runs, (run) => Effect.andThen(log(run), tell(run)), {
				concurrency: 'unbounded',
				discard: true
			})
	};
});
