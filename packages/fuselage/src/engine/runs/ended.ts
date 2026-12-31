// How a run's attempt ended, wherever its end is written (its settlement, or the sweep of lost leases). An authored run's
// is a workspace log line; one that failed for good (an automation's, a model effect's, a sync's read) the workspace's
// administrators hear of.
import { Effect, Schema } from 'effect';
import type { GuestOutcome } from '../contracts.ts';
import { madeBy, originOfRun } from '../log.ts';
import type { EngineManifest } from '../manifest.ts';
import { NOTICE_DELIVER, NOTICE_MAIL, NOTICE_SMS } from '../notifications/queue.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { Logs } from '../ports.ts';
import { Manifest } from '../services.ts';
import { connections_read, sync_fault, sync_pass, syncs_of } from '../sync/index.ts';
import { effectOf } from './queue.ts';
import type { Row } from './rows.ts';
import { iso } from './time.ts';

export const FailedRun = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	message: Schema.NullOr(Schema.String)
});
export type FailedRun = typeof FailedRun.Type;

/** What a notice's delivery run sends on, as people read it; one run carries its notices on every connection switched on. */
const CHANNELS = new Map<string, string>([
	[NOTICE_MAIL, 'Email'],
	[NOTICE_SMS, 'SMS'],
	[NOTICE_DELIVER, 'Connections']
]);

/** Whether the workspace wrote what runs (an automation, a model's effect), and not the platform. */
export const authored = (m: EngineManifest, automation: string): boolean =>
	Object.hasOwn(m.automations, automation) || effectOf(m, automation) !== undefined;
/**
 * An authored refusal (its words the workspace's own, by their catalogue key) of a run a person or their agent started
 * is its answer, not a failure: whoever started it reads why.
 */
const answered = ({ trigger }: Pick<Row, 'trigger'>, outcome: GuestOutcome): boolean =>
	trigger?.kind === 'person' && outcome.kind === 'refused' && outcome.key !== undefined;

export const makeRunsEnded = Effect.gen(function* () {
	const m = yield* Manifest,
		logs = yield* Logs,
		notices = yield* WorkspaceNotices,
		/** What a sync's own run or its connection's timer reads through. */
		definitions = new Map([
			...[...syncs_of(m).values()].map((s) => [s.name, s.definition] as const),
			...connections_read(m).map((definition) => [sync_pass(definition), definition] as const)
		]),
		own = syncs_of(m);
	const tell = ({ id, automation: name, message }: FailedRun) => {
		const definition = definitions.get(name);
		if (definition !== undefined)
			return notices.failed(
				sync_fault({ definition }, id, `${own.has(name) ? `${name}: ` : ''}${message ?? ''}`)
			);
		if (authored(m, name))
			return notices.failed({ kind: 'automation', name, run: id, error: message ?? '' });
		// a member's channel that stayed unreachable through every retry: said, and nothing sent elsewhere
		const channel = CHANNELS.get(name);
		return channel === undefined ? Effect.void : notices.undelivered(channel, message ?? '');
	};
	return {
		/** A job the pace guard holds back (`LIMITS.wakeSpin`), the one brake on a job that continues itself: administrators hear of it. */
		paced: ({ id, automation }: Pick<Row, 'id' | 'automation'>) => notices.paced(automation, id),
		/** An attempt that settled, inside its run's origin. `due` is when the next one starts; null ends the run. */
		settled: Effect.fn('Runs.ended')(function* (
			row: Pick<Row, 'id' | 'automation' | 'trigger' | 'attempts' | 'cause'>,
			outcome: GuestOutcome,
			{ due, ms }: { readonly due: number | null; readonly ms: number }
		) {
			const trigger =
					row.trigger?.kind === 'system' ? row.trigger.cause : (row.trigger?.kind ?? row.cause),
				took = { trigger, attempt: row.attempts, ms };
			if (outcome.kind === 'ok') {
				// a person's start is answered here; the rest, done on its own, has its row in the queue
				if (trigger === 'person') yield* logs.write({ event: 'run.finished', attributes: took });
				return;
			}
			const message = outcome.kind === 'refused' ? outcome.message : outcome.error.message;
			if (authored(m, row.automation))
				yield* logs.write({
					event: due === null ? 'run.failed' : 'run.retried',
					severity: due === null && !answered(row, outcome) ? 'error' : 'warn',
					attributes: {
						...took,
						message: message.slice(0, 500),
						...(due === null ? {} : { retry_at: iso(due) })
					}
				});
			if (due === null && !answered(row, outcome))
				yield* tell({ id: row.id, automation: row.automation, message });
		}),
		/** Runs whose host was lost too often. */
		lost: (runs: readonly FailedRun[]) =>
			Effect.forEach(
				runs,
				(run) =>
					Effect.gen(function* () {
						if (authored(m, run.automation))
							yield* logs.write({
								event: 'run.failed',
								severity: 'error',
								attributes: { message: (run.message ?? '').slice(0, 500) }
							});
						yield* tell(run);
					}).pipe(madeBy(originOfRun({ ...run, trigger: null }, authored(m, run.automation)))),
				{ concurrency: 'unbounded', discard: true }
			)
	};
});
