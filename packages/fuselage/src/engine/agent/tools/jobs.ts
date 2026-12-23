import { Deferred, Effect, FiberSet, Option } from 'effect';
import type { PortFailure, StudioRole, ToolBehavior } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import type { EngineError } from '../../errors.ts';
import { bound } from '../context.ts';
import { given, isObj } from '../json.ts';
import type { Meta } from '../schema.ts';

/** Long work: a host call past 30 s (at most 10 minutes), an ingest. */
export const JOBS = { inlineMs: 30000, hostMs: 60000, waitMs: 120000, ingestMs: 600000 } as const;

export const jobId = () => globalThis.crypto.randomUUID().slice(0, 8);

export const jobFailed = (result: Json): string | undefined =>
	isObj(result) && typeof result['error'] === 'string' ? result['error'] : undefined;

/** A finished job's line to the agent, as its note takes it: a job's cut line keeps the whole (`read_output` by its id). */
export type JobLine = { readonly text: string; readonly meta: Extract<Meta, { readonly tag: 'note' }> };

/** A failed call's answer: a host that could not serve it says so by code `unavailable`, as a host's refusal does. */
export const failedAnswer = (error: EngineError | PortFailure): Json =>
	error._tag === 'Unavailable'
		? { error: error.message, code: 'unavailable' }
		: { error: error.message };

/** A listed job runs, then has ended. `wait`, or the step that takes its line, collects it off the list. */
type Job = {
	readonly label: string;
	readonly result: Deferred.Deferred<Json>;
	/** A turn job holds its turn open and is cut short with it; a detached one does neither. */
	readonly life: 'turn' | 'detached';
	readonly alias: string | undefined;
	readonly studio: StudioRole | undefined;
	state: 'running' | 'ended';
};

type JobOptions = {
	readonly detach?: boolean;
	readonly done?: (job: string, result: Json) => string;
	/** The whole line to the agent whichever way the job ended (a failure is the result, not something to report). */
	readonly alert?: (job: string, result: Json) => string;
	/** Another id `wait` and `has` know the job by (a run's id). */
	readonly alias?: string;
	/** The job's id when its work had to know it first (`jobId`). */
	readonly id?: string;
	/** Where its whole result is read when its line is cut (a run's, by its id); none: its note keeps it. */
	readonly more?: string;
	/** The host reports the job's end itself (`HostTool.reports_end`): no record, and no line when it is cut short. */
	readonly reported?: true;
	readonly studio?: StudioRole;
	readonly behavior?: ToolBehavior;
};

/**
 * The durable record of a job no run stands for, open while it runs, so the next host reports one that died with
 * its host. Given the line of a job whose turn closed, `close` makes the record that line; it answers whether the
 * line is still the job's to deliver (not when a newer host already reported the job, or the record became it).
 */
type JobRecords = {
	readonly open: (job: string, label: string) => Effect.Effect<string | undefined, EngineError>;
	readonly close: (record: string, late: JobLine | undefined) => Effect.Effect<boolean, EngineError>;
};

/** A turn as its jobs know it. An ended job's line waits in `lines` while the turn is open, and goes to `late` once it closed. */
type Turn = {
	state: 'open' | 'closed';
	readonly all: Map<string, Job>;
	/** The steering lines not taken yet, in the order their jobs ended. */
	readonly lines: Map<string, JobLine>;
	readonly late: (lines: readonly JobLine[]) => Effect.Effect<void>;
	readonly attached: FiberSet.FiberSet<unknown, never>;
	readonly detached: FiberSet.FiberSet<unknown, never> | undefined;
	readonly watched: Set<string> | undefined;
	readonly records: JobRecords | undefined;
};

const takeLines = ({ lines }: Turn): readonly JobLine[] => {
	const waiting = [...lines.values()];
	lines.clear();
	return waiting;
};

/** An ended job's line as the transcript takes it: cut, the rest is read where `more` says, else its note keeps the whole. */
const boundedLine = (id: string, whole: string, more: string | undefined): JobLine => {
	const text = bound(
		whole,
		more ?? `Read it whole with tools.read_output({ call: ${JSON.stringify(id)} }) in run_js.`
	);
	const keeps = more === undefined && text !== whole;
	return { text, meta: keeps ? { tag: 'note', job: id, full: whole } : { tag: 'note' } };
};

const endText = (id: string, label: string, { alert, done }: JobOptions, result: Json): string => {
	if (alert !== undefined) return alert(id, result);
	const failed = jobFailed(result);
	if (failed !== undefined) return `[job ${id} failed] ${label}: ${failed}`;
	return done?.(id, result) ?? `[job ${id} done] ${label}: ${JSON.stringify(result)}`;
};

const deliver = (turn: Turn, id: string, line: JobLine) =>
	Effect.suspend(() => {
		if (turn.state === 'closed') return turn.late([line]);
		turn.lines.set(id, line);
		return Effect.void;
	});

const unrecorded = (_late: JobLine | undefined): Effect.Effect<boolean> => Effect.succeed(true);
/** Opens a job's record, where it keeps one: what closes it, answering whether the job's line is still to deliver. */
const openRecord = Effect.fnUntraced(function* (records: JobRecords | undefined, id: string, label: string) {
	if (records === undefined) return unrecorded;
	const record = yield* records.open(id, label);
	if (record === undefined) return unrecorded;
	return (late: JobLine | undefined) =>
		records.close(record, late).pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.orElseSucceed(() => true)
		);
});

const addJob = Effect.fn('AgentTool.jobAdd')(function* (
	turn: Turn,
	label: string,
	work: Effect.Effect<Json, EngineError | PortFailure>,
	o: JobOptions
) {
	const id = o.id ?? jobId(),
		detached = o.detach === true ? turn.detached : undefined,
		// a run stands for itself, and a host may report its job's end: neither keeps a record or says it was cut short
		reported = o.alias !== undefined || o.reported === true;
	const job: Job = {
		label,
		result: yield* Deferred.make<Json>(),
		life: detached === undefined ? 'turn' : 'detached',
		alias: o.alias,
		studio: o.studio,
		state: 'running'
	};
	turn.all.set(id, job);
	if (o.alias !== undefined) turn.watched?.add(o.alias);
	const close = yield* openRecord(reported ? undefined : turn.records, id, label);
	const say = Effect.fnUntraced(function* (whole: string) {
		const line = boundedLine(id, whole, o.more);
		if (yield* close(turn.state === 'closed' ? line : undefined)) yield* deliver(turn, id, line);
	});
	const run = work.pipe(
		Effect.catch((error) => Effect.succeed(failedAnswer(error))),
		Effect.tap((value) =>
			Effect.suspend(() => {
				job.state = 'ended';
				return say(endText(id, label, o, value));
			})
		),
		Effect.tap((value) => Deferred.succeed(job.result, value)),
		Effect.onInterrupt(() =>
			Effect.suspend(() => {
				job.state = 'ended';
				// a run ends by itself, and its end reaches the conversation once nothing here watches it
				if (o.alias !== undefined) turn.watched?.delete(o.alias);
				return reported ? Effect.void : say(`[job ${id} stopped] ${label}: cut short before it finished`);
			})
		)
	);
	yield* FiberSet.run(detached ?? turn.attached, run);
	return id;
});

const waitJob = Effect.fn('AgentTool.jobWait')(function* (
	{ all, lines }: Turn,
	ids: readonly string[],
	ms: number
) {
	const open = [...all].filter(
		([id, { alias = id }]) => ids.length === 0 || ids.includes(id) || ids.includes(alias)
	);
	if (open.length === 0) return null;
	const got = yield* Effect.raceAll(
		open.map(([id, { result }]) => Effect.map(Deferred.await(result), (value) => [id, value] as const))
	).pipe(Effect.timeoutOption(ms));
	if (Option.isNone(got)) return null;
	const [job, result] = got.value,
		listed = all.get(job);
	if (listed === undefined) return null;
	all.delete(job);
	lines.delete(job);
	return { job, label: listed.label, result, ...given({ studio: listed.studio }) };
});

/**
 * A turn's jobs. Each finished job leaves one steering line, taken once at the start of the turn's next step (`take`)
 * unless `wait` collected it first. A turn job is a child of the turn scope; a `detach`ed one (an ingest) runs on
 * `detached` and outlives the turn: what finishes after the turn closed, and what the turn left untaken, goes to `late`
 * (the agent queues it in the conversation and wakes it).
 */
export const jobs = Effect.fn('AgentTool.jobs')(function* (
	options: {
		readonly detached?: FiberSet.FiberSet<unknown, never>;
		readonly late?: (lines: readonly JobLine[]) => Effect.Effect<void>;
		/** The runs this turn's jobs watch (by `alias`): their ends reach the agent here, never twice. */
		readonly watched?: Set<string>;
		readonly record?: JobRecords;
	} = {}
) {
	const { late = () => Effect.void, detached, watched, record } = options;
	const all = new Map<string, Job>(),
		lines = new Map<string, JobLine>();
	const turn: Turn = {
		state: 'open',
		all,
		lines,
		late,
		attached: yield* FiberSet.make<unknown, never>(),
		detached,
		watched,
		records: record
	};
	yield* Effect.addFinalizer(() =>
		Effect.suspend(() => {
			turn.state = 'closed';
			return lines.size === 0 ? Effect.void : late(takeLines(turn));
		})
	);
	const running = () =>
		[...all.values()].filter((job) => job.life === 'turn' && job.state === 'running');
	return {
		add: (label: string, work: Effect.Effect<Json, EngineError | PortFailure>, o: JobOptions = {}) =>
			addJob(turn, label, work, o),
		/** The first of `ids` (every job when none) to settle, collected: its steering line is not sent. */
		wait: (ids: readonly string[], ms: number) => waitJob(turn, ids, ms),
		/** The finished jobs' steering lines, each once: the next step's input. */
		take: () => {
			for (const id of lines.keys()) all.delete(id);
			return takeLines(turn);
		},
		/** Whether every job of the turn (not a detached one) has finished, waiting at most `ms`. */
		settled: Effect.fn('AgentTool.jobsSettled')(function* (ms: number) {
			const ended = running().map((job) => Deferred.await(job.result));
			return Option.isSome(yield* Effect.all(ended).pipe(Effect.timeoutOption(ms)));
		}),
		pending: () => [...all].map(([job, { label, state }]) => ({ job, label, done: state === 'ended' })),
		/** Steering lines waiting for the next step. */
		ready: () => lines.size,
		/** Turn jobs still running: a reply meanwhile is interim. */
		running: () => running().length,
		has: (id: string) => all.has(id) || [...all.values()].some(({ alias }) => alias === id)
	};
});

export type Jobs = Effect.Success<ReturnType<typeof jobs>>;
