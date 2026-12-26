// How a run the person started ended, told wherever in the app they are by then.
import { Array as Arr, Effect, Predicate, Stream } from 'effect';
import { fuselage_of } from '../client/context.js';
import type { RunHandle, RunRow, UiContext, ViewFuselage } from '../client/contract.js';
import { fork } from '../effect/index.js';
import { catalogText, msg } from '../text/messages.js';
import { toast } from '../toast/toast.svelte.js';
import { automationLabel } from './facts.js';

/** What following a start needs of its handle: the automation, and every run it queued. */
type Start = Pick<RunHandle, 'automation' | 'ids'>;

/** Whether an effect is a job's start (`ctx.run`, `ctx.sync_control`), which answers when its runs are queued, not ended. */
export const starts_run = <T extends Effect.Effect<unknown, unknown>>(
	effect: T
): effect is T & RunHandle => Predicate.hasProperty(effect, 'mode') && effect.mode === 'job';

/** A `RunStatus` shows this run on screen now. */
const on_screen = ({ id }: RunRow) =>
	[...document.querySelectorAll(`[data-run="${CSS.escape(id)}"]`)].some((shown) =>
		shown.checkVisibility()
	);

/** The run's row once it has ended, from its live read. */
const ended = (fuselage: ViewFuselage, automation: string, id: string) =>
	(fuselage.runs?.list({ automation, where: { id: { eq: id } }, limit: 1 }) ?? Stream.empty).pipe(
		Stream.flatMap((page) => Stream.fromIterable(page.rows)),
		Stream.filter(({ status }) => status !== 'queued' && status !== 'running'),
		Stream.runHead
	);

function tell(fuselage: ViewFuselage, automation: string, rows: readonly RunRow[]): void {
	if (rows.every(on_screen)) return;
	const label = automationLabel(fuselage, automation);
	const unfinished = rows.filter(({ status }) => status !== 'succeeded');
	const first = unfinished[0];
	const many = rows.length > 1;
	if (first === undefined) {
		const text = many
			? msg(fuselage, 'run.done_all', { n: rows.length })
			: msg(fuselage, 'run.done');
		toast.success(text, { description: label });
		return;
	}
	const why =
		first.error?.message !== undefined
			? fuselage.t(first.error.message)
			: first.error?.code !== undefined
				? fuselage.t(first.error.code)
				: catalogText(fuselage, `run.status.${first.status}`, first.status);
	const [text, description] = many
		? [
				msg(fuselage, 'run.done_some', { done: rows.length - unfinished.length, n: rows.length }),
				`${label}: ${why}`
			]
		: [why, label];
	// a stop is somebody's choice, not a failure
	const say = unfinished.some(({ status }) => status === 'failed') ? toast.error : toast.info;
	say(text, { description });
}

/**
 * Tells the person, in a toast, how a run they started ended: done, or its refusal or failure in its own words; the
 * runs of one start (a bulk action) end in one summary. `use_act`, a `Form` on an automation and a view's actions
 * already call it; an effect that yields `ctx.run` itself calls it once the start is admitted. The wait belongs to the
 * app, so the sheet or page that started the run may close; nothing is said where a `RunStatus` shows the run.
 */
export function follow_run(ctx: UiContext, { automation, ids }: Start): void {
	const fuselage = fuselage_of(ctx);
	fork(
		// in turn: the runs of one start end together, so one open read at a time finds them all
		Effect.forEach(ids, (id) => ended(fuselage, automation, id)).pipe(
			Effect.map((rows) => tell(fuselage, automation, Arr.getSomes(rows))),
			Effect.catch((error) =>
				Effect.logWarning(`The end of ${automation} could not be followed.`, error)
			)
		)
	);
}
