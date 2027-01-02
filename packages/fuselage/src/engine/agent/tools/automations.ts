// The runs a script's `ctx` starts, `run` and `sync_control`: each a job until it and what it scheduled have ended.
import { isJsonList, isJsonObject } from '@norbital-ai/store';
import { FacilityFailure } from '@norbital-ai/host-api';
import { Clock, Effect, Option, PubSub, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import type { Authority, Outcome } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import { RunViewRow, run_view, runPending } from '../../runs/rows.ts';
import { iso, schedule_due_at } from '../../runs/time.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { given } from '../json.ts';
import { runSql, scheduledBySql } from './automations.sql.ts';
import type { Consent } from './consent.ts';
import { runAutomationTool, syncTool } from './definitions.ts';
import {
	err,
	type Handling,
	type InputOf,
	ok,
	receipt,
	requestId,
	settled,
	type Sync
} from './helpers.ts';
import type { Jobs } from './jobs.ts';
import type { AddTool, ToolContext } from './types.ts';

const AUTOMATION = 'automation.';
const withoutPrefix = (callable: string) =>
	callable.startsWith(AUTOMATION) ? callable.slice(AUTOMATION.length) : callable;

/** A run a run scheduled (`ctx.schedule`), and theirs in turn: `later` when it waits for a time still to come. */
const ScheduledRow = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	state: Schema.String,
	error: Schema.NullOr(Schema.String),
	due: Schema.String,
	later: Schema.Boolean
});

/** The ledger of runs, and the word of each end. */
type Ledger = Pick<Engine, 'db' | 'runEnds'>;

/** The runs `run` scheduled and theirs: `later` when one is still queued for after `at`. */
const scheduledBy = (e: Ledger, run: string, at: string) =>
	e.db.rows(ScheduledRow, scheduledBySql(run, at));

/** What the runs a run scheduled came to: counts by state, each failure, and those waiting for a later time. */
const scheduledSummary = (rows: readonly (typeof ScheduledRow.Type)[]): Json => {
	const failed = rows.filter(({ state }) => state === 'failed' || state === 'stopped'),
		next = rows.find(({ later }) => later),
		byState = Object.groupBy(rows, ({ later, state }) => (later ? 'later' : state));
	return {
		runs: rows.length,
		...Object.fromEntries(Object.entries(byState).map(([state, of]) => [state, of?.length ?? 0])),
		...(failed.length === 0
			? {}
			: {
					failures: failed.slice(0, 10).map(({ id, automation, state, error }) => ({
						run: id,
						automation,
						error: error ?? `the run ${state}`
					}))
				}),
		...(next === undefined ? {} : { next_due: next.due, follow: 'ctx.runs.list({ automation })' })
	};
};

/** Where a run stands: ended, or waiting for `open` (itself, or runs it scheduled to start at once, theirs in turn). */
type Standing =
	| { readonly kind: 'waiting'; readonly open: ReadonlySet<string> }
	| { readonly kind: 'ended'; readonly end: Json };

const standingOf = Effect.fnUntraced(function* (
	e: Ledger,
	a: Authority,
	run: string
): Effect.gen.Return<Standing, EngineError> {
	const row = yield* e.db.one(RunViewRow, runSql(run));
	if (Option.isNone(row))
		return yield* FuselageError.make('invalid_input', 'admission', `run ${run} is gone`);
	const { state, error } = row.value;
	if (runPending(state)) return { kind: 'waiting', open: new Set([run]) };
	if (state === 'stopped')
		return yield* FuselageError.make('guest_error', 'guest', 'the run was stopped');
	if (state !== 'succeeded' && state !== 'skipped')
		return yield* FuselageError.make('guest_error', 'guest', error?.message ?? `the run ${state}`);
	// a run scheduled to start at once is due at the next whole second (`schedule_due_at`), not later
	const now = yield* Clock.currentTimeMillis,
		tree = yield* scheduledBy(e, run, iso(schedule_due_at(now, now))),
		open = tree.filter((one) => runPending(one.state) && !one.later);
	if (open.length > 0) return { kind: 'waiting', open: new Set(open.map(({ id }) => id)) };
	const view = run_view(a, row.value),
		result = view?.detail === 'full' ? view.result : undefined,
		scheduled = tree.length === 0 ? undefined : scheduledSummary(tree);
	return { kind: 'ended', end: { status: state, ...given({ result, scheduled }) } };
});

/**
 * A run's end, once it and the runs it scheduled to start at once (theirs in turn) have ended: a run that fans its work
 * out ends with that work. Runs scheduled for a later time are counted, not waited for.
 */
const runEnd = Effect.fnUntraced(function* (e: Ledger, a: Authority, run: string) {
	if (e.runEnds === undefined)
		return yield* FuselageError.make('unavailable', 'facility', 'this host does not follow runs');
	const ended = yield* PubSub.subscribe(e.runEnds);
	for (;;) {
		const standing = yield* standingOf(e, a, run);
		if (standing.kind === 'ended') return standing.end;
		while (!(yield* PubSub.take(ended)).some((id) => standing.open.has(id)));
	}
}, Effect.scoped);

/** How a run's end reads in its job's line. */
const endOf = (result: Json): string => {
	const end = isJsonObject(result) ? result : {};
	return [
		String(end['status'] ?? 'succeeded'),
		end['result'] === undefined ? '' : `: ${JSON.stringify(end['result'])}`,
		end['scheduled'] === undefined
			? ''
			: `; the runs it scheduled: ${JSON.stringify(end['scheduled'])}`
	].join('');
};

const ENDS =
	'Its end, after the runs it schedules to start at once, arrives by itself or wakes this conversation.';
/**
 * The runs of one start as a job (like an ingest): their end (succeeded, failed or stopped; a success once the runs they
 * scheduled to start at once ended too) steers the next step once, or wakes the conversation.
 */
export const runJob = Effect.fn('AgentTool.runJob')(function* (
	jobs: Jobs,
	e: Ledger,
	a: Authority,
	callable: string,
	runs: readonly string[]
) {
	const [run = ''] = runs,
		[name, sync] = withoutPrefix(callable).split('.sync.'),
		label = sync === undefined ? `automation ${name}` : `sync ${name}.${sync}`,
		of = runs.length === 1 ? `run ${run}` : `${runs.length} runs`;
	const each = (one: string) =>
		runEnd(e, a, one).pipe(
			Effect.catch((error) => Effect.succeed({ status: 'failed', run: one, error: error.message }))
		);
	const end =
		runs.length === 1
			? runEnd(e, a, run)
			: Effect.map(Effect.forEach(runs, each, { concurrency: 'unbounded' }), (ends) => {
					const failed = ends.filter((one) => isJsonObject(one) && one['status'] === 'failed');
					return {
						status: `${ends.length - failed.length} succeeded, ${failed.length} failed`,
						...(failed.length === 0 ? {} : { result: failed.slice(0, 10) })
					};
				});
	const job = yield* jobs.add(label, end, {
		detach: true,
		runs,
		...(jobs.has(run) ? {} : { id: run }),
		done: (id, result) => `[job ${id} done] ${label} ${of} → ${endOf(result)}`,
		more: `Read the run whole with ctx.runs.list({ where: { id: { eq: ${JSON.stringify(run)} } } }) in run_js.`
	});
	return { job, note: ENDS };
});

/** A start records the app conversation that made it, from a script too, so the run nests under it. */
const startedHere = ({ inApp, conv }: ToolContext) =>
	inApp ? { agent: { conversation: conv.id } } : {};

/** What the client answers of runs queued as `name`: their receipt. */
const queued = (name: string, ids: readonly string[], outcome: Outcome) =>
	Effect.flatMap(settled(outcome), (receipt) =>
		receipt.kind === 'committed'
			? Effect.succeed({ ...receipt, output: { id: ids[0] ?? null, ids, automation: name } })
			: FacilityFailure.invalid(`The start is held for approval (request ${receipt.request_id}).`)
	);

/** Starts a run for each of `inputs` as the caller, or answers what a `call` automation answers its one. */
const startAutomation = Effect.fn('AgentTool.startAutomation')(function* (
	x: ToolContext,
	automation: string,
	inputs: readonly Json[],
	callId: string
) {
	const { automations, calls, manifest } = x.engine;
	const caller = { authority: x.authority, bindings: x.bindings, ...startedHere(x) };
	if (manifest.automations[automation]?.mode === 'call')
		return ok(yield* automations.call({ automation, input: inputs[0] ?? {}, ...caller }));
	const runs = inputs.map((input, n) => ({
			id: requestId(x, n === 0 ? callId : `${callId}:${n}`),
			input
		})),
		ids = runs.map(({ id }) => id),
		outcome = yield* calls.start({ automation, runs, ...caller }),
		callable = `${AUTOMATION}${automation}`;
	receipt(x.receipts, callable, outcome);
	const result = yield* queued(automation, ids, outcome);
	return { ...ok(result), more: yield* runJob(x.jobs, x.engine, x.authority, callable, ids) };
});

function* startRun(
	x: ToolContext,
	consent: Consent,
	automations: readonly string[],
	i: InputOf<typeof runAutomationTool>,
	callId: string
): Handling {
	const { automation, input } = i;
	if (!automations.includes(automation))
		return err(`You may not run '${automation}'. Yours: ${automations.join(', ')}`);
	// (a list is one run for each of its inputs, which a call takes none of)
	const each =
		isJsonList(input) && x.engine.manifest.automations[automation]?.mode !== 'call'
			? input
			: [input];
	if (each.length === 0)
		return err(`'${automation}' was given no inputs: there is nothing to start.`);
	const held = consent.ask('run', i, 'start an automation');
	return held ?? (yield* startAutomation(x, automation, each, callId));
}

export function bindRun(
	x: ToolContext,
	add: AddTool,
	consent: Consent,
	automations: readonly string[]
): void {
	add(runAutomationTool, (i, callId) => startRun(x, consent, automations, i, callId));
}

export function bindSync(
	x: ToolContext,
	add: AddTool,
	consent: Consent,
	syncs: readonly Sync[]
): void {
	add(syncTool, function* ({ model, sync, input }, callId) {
		const one = syncs.find((held) => held.model === model && held.sync === sync);
		if (one === undefined)
			return err(
				`You may not run ${model}.${sync}. Your syncs: ${syncs.map((held) => `${held.model}.${held.sync}`).join(', ')}`
			);
		// (a file's rows come back as the person's own import; a refresh reads another system now)
		const held =
			one.modes.length > 0
				? undefined
				: consent.ask('sync', { model, sync, input }, 'refresh a connection');
		if (held !== undefined) return held;
		const run = requestId(x, callId),
			callable = `${model}.sync.${sync}`;
		const outcome = yield* x.engine.calls.sync_control({
			model,
			sync,
			id: run,
			input,
			authority: x.authority,
			bindings: x.bindings,
			...startedHere(x)
		});
		receipt(x.receipts, callable, outcome);
		const result = yield* queued(callable, [run], outcome);
		return { ...ok(result), more: yield* runJob(x.jobs, x.engine, x.authority, callable, [run]) };
	});
}
