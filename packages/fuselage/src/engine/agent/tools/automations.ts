// Automations an agent starts: `run` and a model's file `sync`, each a job until the run and what it scheduled has ended.
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import { Clock, Effect, Option, PubSub, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { SYSTEM } from '../../../system/index.ts';
import { exposed } from '../../access/authority.ts';
import type { Authority } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import { layered } from '../../manifest.ts';
import { RUN_VIEW_COLUMNS, RunViewRow, run_view, runPending } from '../../runs/rows.ts';
import { iso, schedule_due_at } from '../../runs/time.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { given, isList, isObj } from '../json.ts';
import type { Consent } from './consent.ts';
import { runAutomationTool, syncTool } from './definitions.ts';
import { inputOfFile } from './files.ts';
import {
	err,
	type FileSync,
	type Handling,
	type InputOf,
	ok,
	receipt,
	requestId
} from './helpers.ts';
import type { Jobs } from './jobs.ts';
import { labelledBy } from './labels.ts';
import { readStored } from './read.ts';
import type { AddTool, RunInput, ToolContext } from './types.ts';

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

/** The runs `run` scheduled and theirs: `later` when one is still queued for after `at`. */
const scheduledBy = (e: Engine, run: string, at: string) =>
	e.db.rows(ScheduledRow, {
		text: `WITH RECURSIVE tree AS (
			SELECT r.id::text AS id, r.automation, r.state, r.error->>'message' AS error, r.due_at, r.attempts, 1 AS depth
			FROM sys_run r WHERE r.trigger->'by'->>'run' = $1
			UNION ALL
			SELECT r.id::text, r.automation, r.state, r.error->>'message', r.due_at, r.attempts, t.depth + 1
			FROM sys_run r JOIN tree t ON r.trigger->'by'->>'run' = t.id WHERE t.depth < 8
		)
		SELECT id, automation, state, error, due_at::text AS due,
			(state = 'queued' AND attempts = 0 AND due_at > $2::timestamptz) AS later
		FROM tree ORDER BY due_at, id LIMIT 1000`,
		params: [run, at]
	});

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
		...(next === undefined
			? {}
			: { next_due: next.due, follow: 'read { request: { $runs: { automation } } }' })
	};
};

/** Where a run stands: ended, or waiting for `open` (itself, or runs it scheduled to start at once, theirs in turn). */
type Standing =
	| { readonly kind: 'waiting'; readonly open: ReadonlySet<string> }
	| { readonly kind: 'ended'; readonly end: Json };

const standingOf = Effect.fnUntraced(function* (
	e: Engine,
	a: Authority,
	run: string
): Effect.gen.Return<Standing, EngineError> {
	const row = yield* e.db.one(RunViewRow, {
		text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = $1`,
		params: [run]
	});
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
const runEnd = Effect.fnUntraced(function* (e: Engine, a: Authority, run: string) {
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
	const end = isObj(result) ? result : {};
	if (end['status'] === 'held') return `held for approval (request ${String(end['request'])})`;
	return [
		String(end['status'] ?? 'succeeded'),
		end['result'] === undefined ? '' : `: ${JSON.stringify(end['result'])}`,
		end['scheduled'] === undefined
			? ''
			: `; the runs it scheduled: ${JSON.stringify(end['scheduled'])}`
	].join('');
};

/**
 * A run the agent started is always a job (like an ingest): `run` and `sync` answer at once with `{ job, run }`, and the run's end
 * (succeeded, failed, stopped, or the start held for approval; a success once the runs it scheduled to start at once ended
 * too) steers the next step once, or wakes the conversation.
 */
export const runJob = Effect.fn('AgentTool.runJob')(function* (
	jobs: Jobs,
	e: Engine,
	a: Authority,
	callable: string,
	answer: Json
) {
	if (!isObj(answer)) return answer;
	const run = answer['run'],
		outcome = isObj(answer['outcome']) ? answer['outcome'] : {},
		kind = outcome['kind'];
	if (typeof run !== 'string') return answer;
	if (kind !== undefined && kind !== 'committed' && kind !== 'pending_approval') return answer;
	const [name, sync] = withoutPrefix(callable).split('.sync.'),
		label = sync === undefined ? `automation ${name}` : `sync ${name}.${sync}`;
	const end =
		kind === 'pending_approval'
			? Effect.succeed({ status: 'held', request: String(outcome['request_id'] ?? '') })
			: runEnd(e, a, run);
	const job = yield* jobs.add(label, end, {
		detach: true,
		alias: run,
		...(jobs.has(run) ? {} : { id: run }),
		done: (id, result) => `[job ${id} done] ${label} run ${run} → ${endOf(result)}`,
		more: `Read the run whole with tools.read({ request: { $runs: { id: ${JSON.stringify(run)} } } }) in run_js.`
	});
	return {
		job,
		...answer,
		note: 'Its end, after the runs it schedules to start at once, arrives by itself or wakes this conversation.'
	};
});

/** A start records the app conversation that made it, from a script too, so the run nests under it. */
const startedHere = ({ inApp, conv }: ToolContext) =>
	inApp ? { agent: { conversation: conv.id } } : {};

/** Starts a run of an automation as the caller, or answers what a `call` automation answers. */
const startAutomation = Effect.fn('AgentTool.startAutomation')(function* (
	x: ToolContext,
	{ automation, input = {}, key }: Pick<typeof RunInput.Type, 'automation' | 'input' | 'key'>,
	callId: string
) {
	const { automations, calls, manifest } = x.engine;
	const caller = { authority: x.authority, bindings: x.bindings, ...startedHere(x) };
	if (manifest.automations[automation]?.mode === 'call')
		return yield* automations.call({ automation, input, ...caller });
	const run = requestId(x, callId, key);
	const outcome = yield* calls.start({ automation, runs: [{ id: run, input }], ...caller });
	receipt(x.receipts, `${AUTOMATION}${automation}`, outcome);
	return { run, outcome };
});

/** `names` as the ids of the `model` records they call, by a text of its label or its number, as this caller reads them. */
const called = Effect.fnUntraced(function* (
	x: ToolContext,
	model: string,
	names: readonly string[]
) {
	const { manifest } = x.engine,
		label = labelledBy(manifest, x.authority, model),
		output = label?.output ?? 'default',
		kinds = layered(manifest).models[model]?.fields ?? {},
		fields = exposed(manifest, model, model, model, output).filter((name) => {
			const kind = kinds[name];
			return (
				kind !== undefined &&
				!kind.many &&
				((kind.kind === 'text' && label?.fields.includes(name) === true) ||
					(kind.kind === 'seq' && kind.pattern !== undefined))
			);
		});
	const same = (value: Json | undefined, name: string) =>
		typeof value === 'string' && value.trim().toLowerCase() === name.trim().toLowerCase();
	const rows =
		fields.length === 0
			? []
			: ((yield* readStored(x, {
					[model]: {
						output,
						fields,
						where: {
							or: names.flatMap((name) =>
								fields.map((field) => ({
									[field]: { like: name.trim().replaceAll(/[%_\\]/g, '_') }
								}))
							)
						},
						limit: 100
					}
				}))[model]?.rows ?? []);
	return names.map((name) => ({
		name,
		ids: rows.filter((row) => fields.some((field) => same(row[field], name))).map(({ id }) => id)
	}));
});

/** An automation's `input` with each record it takes by its id: one named by what it alone is called is that record. */
const withIds = Effect.fnUntraced(function* (
	x: ToolContext,
	automation: string,
	input: Json | undefined
) {
	const notes: string[] = [],
		wrong: string[] = [];
	if (!isObj(input)) return { input, notes, wrong };
	const held: { [name: string]: Json } = { ...input };
	for (const [name, kind] of Object.entries(
		x.engine.manifest.automations[automation]?.input ?? {}
	)) {
		const model = kind.kind === 'rows' ? kind.of : kind.kind === 'ref' ? kind.to : undefined,
			given = input[name];
		if (typeof model !== 'string' || Object.hasOwn(SYSTEM.models, model) || given === undefined)
			continue;
		const names = [...new Set([given].flat())]
			.filter((one) => typeof one === 'string' && !UUID_PATTERN.test(one))
			.map(String);
		if (names.length === 0) continue;
		const found = yield* called(x, model, names),
			idOf = new Map(
				found.flatMap(({ name: said, ids }) =>
					ids.length === 1 && ids[0] !== undefined ? [[said, ids[0]] as const] : []
				)
			);
		for (const { name: said, ids } of found)
			if (ids.length === 1) notes.push(`${name}: ${JSON.stringify(said)} is ${ids[0]} of ${model}`);
			else
				wrong.push(
					`${name} takes ids of ${model}: ${ids.length === 0 ? 'none you may read is' : `${ids.length} are`} called ${JSON.stringify(said)}${ids.length === 0 ? '' : ` (${ids.join(', ')})`}`
				);
		const each = (one: Json): Json => (typeof one === 'string' ? (idOf.get(one) ?? one) : one);
		held[name] = isList(given) ? given.map(each) : each(given);
	}
	return { input: held, notes, wrong };
});

function* startRun(
	x: ToolContext,
	consent: Consent,
	automations: readonly string[],
	i: InputOf<typeof runAutomationTool>,
	callId: string
): Handling {
	const automation = withoutPrefix(i.automation);
	if (!automations.includes(automation))
		return err(`You may not run '${i.automation}'. Yours: ${automations.join(', ')}`);
	if (i.input !== undefined && i.input_file !== undefined)
		return err('Give input or input_file, not both.');
	const { input, notes, wrong } = yield* withIds(
		x,
		automation,
		i.input_file === undefined ? i.input : yield* inputOfFile(x, i.input_file)
	);
	if (wrong.length > 0) return err(wrong.join('\n'));
	const start = { automation, ...given({ input, key: i.key }) };
	const held = consent.ask('run', start, 'start an automation');
	if (held !== undefined) return held;
	const answer = yield* startAutomation(x, start, callId);
	return {
		...ok(yield* runJob(x.jobs, x.engine, x.authority, `${AUTOMATION}${automation}`, answer)),
		...(notes.length === 0 ? {} : { notes })
	};
}

export function bindRun(
	x: ToolContext,
	add: AddTool,
	consent: Consent,
	automations: readonly string[]
): void {
	add(runAutomationTool, (i, callId) => startRun(x, consent, automations, i, callId));
}

export function bindSync(x: ToolContext, add: AddTool, syncs: readonly FileSync[]): void {
	add(syncTool, function* ({ model, sync, input, key }, id) {
		if (!syncs.some((one) => one.model === model && one.sync === sync))
			return err(
				`You may not run ${model}.${sync}. Your file syncs: ${syncs.map((one) => `${one.model}.${one.sync}`).join(', ')}`
			);
		const run = requestId(x, id, key);
		const outcome = yield* x.engine.calls.sync_control({
			model,
			sync,
			id: run,
			input,
			authority: x.authority,
			bindings: x.bindings,
			...startedHere(x)
		});
		const callable = `${model}.sync.${sync}`;
		receipt(x.receipts, callable, outcome);
		return ok(yield* runJob(x.jobs, x.engine, x.authority, callable, { run, outcome }));
	});
}
