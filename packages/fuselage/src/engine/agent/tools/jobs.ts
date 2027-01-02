import { isJsonObject } from '@norbital-ai/store';
import { Deferred, Effect, FiberSet, Option } from 'effect';
import type { PortFailure, StudioRole, ToolBehavior } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import type { EngineError } from '../../errors.ts';
import { bound, restOf } from '../context.ts';
import { given } from '../json.ts';
import type { Meta } from '../schema.ts';
import { closed, collected, lineGoes, takeLines, tells, type Board } from './jobs.kernel.ts';

/** Long work: a host call past 30 s (at most 10 minutes), an ingest. */
export const JOBS = { inlineMs: 30000, hostMs: 60000, waitMs: 120000, ingestMs: 600000 } as const;

export const jobId = () => globalThis.crypto.randomUUID().slice(0, 8);

export const jobFailed = (result: Json): string | undefined =>
	isJsonObject(result) && typeof result['error'] === 'string' ? result['error'] : undefined;

/**
 * A finished job's line to the agent, as its note takes it: a job's cut line keeps the whole (`read_output` by its id).
 * `record`: the job's durable record, which goes as the line is told and not before; with it gone, the line was told.
 */
export type JobLine = {
	readonly text: string;
	readonly meta: Extract<Meta, { readonly tag: 'note' }>;
	readonly record?: string;
};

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
	readonly runs: readonly string[];
	readonly record: string | undefined;
	readonly studio: StudioRole | undefined;
	state: 'running' | 'ended';
};

type JobOptions = {
	readonly detach?: boolean;
	readonly done?: (job: string, result: Json) => string;
	/** The whole line to the agent whichever way the job ended (a failure is the result, not something to report). */
	readonly alert?: (job: string, result: Json) => string;
	/** The runs the job follows: each is watched here while it runs, and `wait` and `has` know the job by its id. */
	readonly runs?: readonly string[];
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
 * The durable record of a job whose end its host does not report, open until that end is told, so the next host tells of
 * one that died with its host: that it died, or how each of the `runs` it followed ended.
 */
type JobRecords = {
	readonly open: (
		job: string,
		label: string,
		runs: readonly string[]
	) => Effect.Effect<string | undefined, EngineError>;
	readonly drop: (record: string) => Effect.Effect<void, EngineError>;
};

/** A turn as its jobs know it. An ended job's line waits in `lines` while the turn is open, and goes to `late` once it closed. */
type Turn = Board<Job, JobLine> & {
	readonly late: (lines: readonly JobLine[]) => Effect.Effect<void>;
	readonly attached: FiberSet.FiberSet<unknown, never>;
	readonly detached: FiberSet.FiberSet<unknown, never> | undefined;
	readonly watched: Set<string> | undefined;
	readonly records: JobRecords | undefined;
};

/** An ended job's line as the transcript takes it: cut, the rest is read where `more` says, else its note keeps the whole. */
const boundedLine = (
	id: string,
	whole: string,
	more: string | undefined,
	record: string | undefined
): JobLine => {
	const text = bound(whole, more ?? restOf(id));
	const keeps = more === undefined && text !== whole;
	return {
		text,
		meta: keeps ? { tag: 'note', job: id, full: whole } : { tag: 'note' },
		...given({ record })
	};
};

const endText = (id: string, label: string, { alert, done }: JobOptions, result: Json): string => {
	if (alert !== undefined) return alert(id, result);
	const failed = jobFailed(result);
	if (failed !== undefined) return `[job ${id} failed] ${label}: ${failed}`;
	return done?.(id, result) ?? `[job ${id} done] ${label}: ${JSON.stringify(result)}`;
};

const addJob = Effect.fn('AgentTool.jobAdd')(function* (
	turn: Turn,
	label: string,
	work: Effect.Effect<Json, EngineError | PortFailure>,
	o: JobOptions
) {
	const id = o.id ?? jobId(),
		{ runs = [] } = o,
		detached = o.detach === true ? turn.detached : undefined,
		records = o.reported === true ? undefined : turn.records;
	for (const run of runs) turn.watched?.add(run);
	const opened = records?.open(id, label, runs) ?? Effect.undefined,
		// (runs that started are followed whether or not their job's record could be written)
		record = yield* runs.length === 0
			? opened
			: opened.pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.orElseSucceed(() => undefined)
				);
	const job: Job = {
		label,
		result: yield* Deferred.make<Json>(),
		life: detached === undefined ? 'turn' : 'detached',
		runs,
		record,
		studio: o.studio,
		state: 'running'
	};
	turn.all.set(id, job);
	// a run goes on by itself, a host may report its job's end, and the record of a job cut with its host is the next one's
	const elsewhere =
		o.reported === true || runs.length > 0 || (job.life === 'detached' && record !== undefined);
	const say = (whole: string) => {
		const line = boundedLine(id, whole, o.more, record);
		return lineGoes(turn, id, line) === 'conversation' ? turn.late([line]) : Effect.void;
	};
	/** Told whole once it began: an interruption meanwhile finds a job that has ended. */
	const end = (how: 'finished' | 'cut', whole: () => string) =>
		Effect.uninterruptible(
			Effect.suspend(() => {
				const says = tells(job.state, how, elsewhere);
				job.state = 'ended';
				return says ? say(whole()) : Effect.void;
			})
		);
	const run = work.pipe(
		Effect.catch((error) => Effect.succeed(failedAnswer(error))),
		Effect.tap((value) => end('finished', () => endText(id, label, o, value))),
		Effect.tap((value) => Deferred.succeed(job.result, value)),
		Effect.onInterrupt(() =>
			Effect.suspend(() => {
				// a run ends by itself, and its end reaches the conversation once nothing here watches it
				for (const one of runs) turn.watched?.delete(one);
				return end('cut', () => `[job ${id} stopped] ${label}: cut short before it finished`);
			})
		)
	);
	yield* FiberSet.run(detached ?? turn.attached, run);
	return id;
});

const waitJob = Effect.fn('AgentTool.jobWait')(function* (
	turn: Turn,
	ids: readonly string[],
	ms: number
) {
	const open = [...turn.all].filter(
		([id, { runs }]) =>
			ids.length === 0 || ids.includes(id) || runs.some((run) => ids.includes(run))
	);
	if (open.length === 0) return null;
	const got = yield* Effect.raceAll(
		open.map(([id, { result }]) =>
			Effect.map(Deferred.await(result), (value) => [id, value] as const)
		)
	).pipe(Effect.timeoutOption(ms));
	if (Option.isNone(got)) return null;
	const [job, result] = got.value,
		listed = collected(turn, job);
	if (listed === undefined) return null;
	const { record } = listed;
	// (the waiter has the result: its record goes meanwhile, and before the turn closes)
	if (record !== undefined && turn.records !== undefined)
		yield* FiberSet.run(
			turn.attached,
			turn.records.drop(record).pipe(Effect.ignoreCause({ log: 'Warn' }), Effect.uninterruptible)
		);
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
		/** The runs this turn's jobs watch: their ends reach the agent here, never twice. */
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
			const left = closed(turn);
			return left.length === 0 ? Effect.void : late(left);
		})
	);
	const running = () =>
		[...all.values()].filter((job) => job.life === 'turn' && job.state === 'running');
	return {
		add: (
			label: string,
			work: Effect.Effect<Json, EngineError | PortFailure>,
			o: JobOptions = {}
		) => addJob(turn, label, work, o),
		/** The first of `ids` (every job when none) to settle, collected: its steering line is not sent. */
		wait: (ids: readonly string[], ms: number) => waitJob(turn, ids, ms),
		/** The finished jobs' steering lines, each once: the next step's input. */
		take: () => takeLines(turn),
		/** Whether every job of the turn (not a detached one) has finished, waiting at most `ms`. */
		settled: Effect.fn('AgentTool.jobsSettled')(function* (ms: number) {
			const ended = running().map((job) => Deferred.await(job.result));
			return Option.isSome(yield* Effect.all(ended).pipe(Effect.timeoutOption(ms)));
		}),
		pending: () =>
			[...all].map(([job, { label, state }]) => ({ job, label, done: state === 'ended' })),
		/** Steering lines waiting for the next step. */
		ready: () => lines.size,
		/** Turn jobs still running: a reply meanwhile is interim. */
		running: () => running().length,
		has: (id: string) => all.has(id) || [...all.values()].some(({ runs }) => runs.includes(id))
	};
});

export type Jobs = Effect.Success<ReturnType<typeof jobs>>;
