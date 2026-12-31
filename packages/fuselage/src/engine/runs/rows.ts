import { actor_ref } from '../access/actor.ts';
// Native run rows share one stored projection, caller visibility and captured image shape.
import { Effect, Schema, Struct } from 'effect';
import { canonical } from '@norbital-ai/store';
import { EngineActorSchema, RunTriggerSchema } from '../../protocol/schema.ts';
import type { Json } from '../../decl/values.ts';
import type { Authority, RunTriggerView } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { capturePiece } from '../db/captured.ts';
import { storedInstant } from '@norbital-ai/host-api';

import type { Chain } from '../write/sql.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { RunsRead, type ReadIR } from '../../protocol/reads.ts';
import { RunAttempt, RunError } from './attempt.ts';

/** SQL: whether a run is in one of `states` (`TAKES`); `alias` is its row's, with the dot. */
export const inState = (states: readonly RunState[], alias = ''): string =>
	`${alias}state IN (${states.map((state) => `'${state}'`).join(', ')})`;

/** A queued or running run still owns work; only its eventual settlement completes a watcher. */
export const runPending = (state: string): boolean => state === 'queued' || state === 'running';

/**
 * Native run captures include the same timestamp and trigger-name projection as an authorized read, without the input:
 * an effect's input holds its write's whole images, and one statement over many runs would hold each twice in one
 * value. A runs view shows a run's brief or summary view from its image (`RunImageRow`) and reads a full one, which shows
 * the input, again (`fetch`).
 */
export const runPiece = (
	c: Chain,
	name: string,
	statement: string,
	options: { readonly returning?: string } = {}
): string =>
	capturePiece(c, name, 'sys_run', statement, {
		...options,
		image: (alias) =>
			`(to_jsonb(${alias}) - 'input') || jsonb_build_object('due_at', ${alias}.due_at::text, 'alive_at', ${alias}.started_at::text, 'finished_at', ${alias}.finished_at::text,
		'trigger_name', (SELECT coalesce(u.name, u.email) FROM sys_user u
		WHERE u.id::text = coalesce(${alias}.trigger->'actor'->>'id', ${alias}.trigger->'actor'->>'member')))`
	});

const HolderSchema = Schema.Struct({
	actor: EngineActorSchema,
	policies: Schema.Array(Schema.String),
	admin: Schema.Boolean,
	platform: Schema.optionalKey(Schema.Boolean),
	teamTree: Schema.optionalKey(Schema.Array(Schema.String))
});
import {
	RunCause,
	RunState,
	type QueueAutomationItem,
	type QueueAutomationsAnswer,
	type QueueAutomationTrigger
} from '../../protocol/shell-schemas.ts';
import type { EngineManifest } from '../manifest.ts';
import { AUTOMATIONS_DISABLED_KEY, DisabledAutomationsSchema } from './disabled.ts';
export { RunCause, RunState };
export const RowSchema = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	input: Schema.Json,
	due_at: Schema.String,
	run_key: Schema.NullOr(Schema.String),
	cause: RunCause,
	depth: Schema.Number,
	attempts: Schema.Number,
	leases: Schema.Number,
	actor: Schema.NullOr(Schema.String),
	starter: Schema.NullOr(HolderSchema),
	trigger: Schema.NullOr(RunTriggerSchema),
	progress: Schema.optionalKey(Schema.Json)
});
export type Row = typeof RowSchema.Type;
/** A run as its captured image holds it (`runPiece`): every column a runs view shows but its input. */
export const RunImageRow = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	cause: RunCause,
	state: RunState,
	due_at: Schema.String,
	/** `started_at`, the running attempt's lease stamp: its claim, then each renewal. */
	alive_at: Schema.NullOr(Schema.String),
	finished_at: Schema.NullOr(Schema.String),
	progress: Schema.Json,
	output: Schema.Json,
	error: Schema.NullOr(RunError),
	attempts: Schema.Number,
	results: Schema.Array(RunAttempt),
	actor: Schema.NullOr(Schema.String),
	starter: Schema.NullOr(HolderSchema),
	trigger: Schema.NullOr(RunTriggerSchema),
	trigger_name: Schema.NullOr(Schema.String)
});
export type RunImageRow = typeof RunImageRow.Type;
/** A run as a runs read selects it (`RUN_VIEW_COLUMNS`): its image and its input. */
export const RunViewRow = Schema.Struct({ ...RunImageRow.fields, input: Schema.Json });
export type RunViewRow = typeof RunViewRow.Type;
/** Actual output and authorization columns for a stored automation-file candidate. */
export const RunOutputRow = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	output: Schema.Json,
	starter: Schema.NullOr(HolderSchema)
});
/** Run visibility follows held automations and native remote refresh capabilities; neither grants a new start path. */
export const visible_run_names = (authority: Authority): readonly string[] => [
	...authority.automations,
	...authority.capabilities.syncs.flatMap((key) => {
		const dot = key.lastIndexOf('.');
		return dot > 0 && dot < key.length - 1
			? [`${key.slice(0, dot)}.sync.${key.slice(dot + 1)}`]
			: [];
	})
];
export function readsRunResult(
	authority: Authority,
	row: Pick<typeof RunOutputRow.Type, 'automation' | 'starter'>
): boolean {
	const starter = row.starter?.actor;
	return (
		authority.admin ||
		visible_run_names(authority).includes(row.automation) ||
		(starter !== undefined && canonical(starter) === canonical(authority.actor))
	);
}
/** Whether `authority` may inspect full details (input, result, attempts, logs) or stop `row`. */
export function canInspectRun(
	authority: Authority,
	row: Pick<RunViewRow, 'automation' | 'starter' | 'cause' | 'actor'>
): boolean {
	// a run the person started by hand answers them with its declared result, whatever policies it ran under; an
	// effect's input holds the write's whole images, so its writer sees what any causing actor does
	return (
		(readsRunResult(authority, row) && (row.cause !== 'effect' || authority.admin)) ||
		(row.cause === 'start' && row.actor === actor_ref(authority.actor))
	);
}
type RunViewBase = {
	readonly id: string;
	readonly automation: string;
	readonly cause: RunCause;
	readonly trigger: RunTriggerView | null;
	readonly status: RunState;
	readonly due_at: string;
	/** While it runs: when its host last renewed its hold on it (every 10 minutes); null once it ends. Never its start. */
	readonly alive_at: string | null;
	readonly finished_at: string | null;
	readonly progress: Json;
	readonly attempt_count: number;
};
/** What only a full view holds, so that a reader may ask any run for it. */
type Unshown = { readonly input?: never; readonly result?: never; readonly attempts?: never };
export type RunView =
	| (RunViewBase & {
			readonly detail: 'full';
			readonly error: RunViewRow['error'];
			readonly result?: Json;
			readonly input: Json;
			readonly attempts: readonly RunAttempt[];
	  })
	| (RunViewBase & {
			readonly detail: 'brief';
			readonly error: RunViewRow['error'];
	  } & Unshown)
	| (RunViewBase & {
			readonly detail: 'summary';
			readonly error: { readonly code: string; readonly message?: never } | null;
	  } & Unshown);
export const RUN_VIEW_COLUMNS = `id, automation, cause, state, due_at::text AS due_at, started_at::text AS alive_at, finished_at::text AS finished_at, progress, output, error, attempts, results, input, actor, starter, trigger,
	(SELECT coalesce(u.name, u.email) FROM sys_user u WHERE u.id::text = coalesce(trigger->'actor'->>'id', trigger->'actor'->>'member')) AS trigger_name`;
const triggerView = (
	{ admin }: Authority,
	{ trigger, trigger_name }: RunImageRow
): RunTriggerView | null => {
	if (trigger?.kind === 'person')
		return {
			kind: 'person',
			ref: actor_ref(trigger.actor),
			name: trigger_name,
			...(trigger.agent === undefined ? {} : { agent: trigger.agent })
		};
	if (admin || trigger === null) return trigger;
	switch (trigger.cause) {
		case 'effect':
			return Struct.omit(trigger, ['records']);
		case 'time':
			return Struct.omit(trigger, ['records']);
		case 'write':
			return { ...trigger, changes: trigger.changes.map(Struct.pick(['model', 'verb'])) };
		default:
			return trigger;
	}
};
const viewBase = (authority: Authority, row: RunImageRow): RunViewBase => ({
	id: row.id,
	automation: row.automation,
	cause: row.cause,
	trigger: triggerView(authority, row),
	status: row.state,
	due_at: storedInstant(row.due_at),
	alive_at: row.state === 'running' && row.alive_at !== null ? storedInstant(row.alive_at) : null,
	finished_at: row.finished_at === null ? null : storedInstant(row.finished_at),
	progress: (() => {
		const p = row.progress;
		if (typeof p !== 'object' || p === null || Array.isArray(p) || !Object.hasOwn(p, '$scan'))
			return p;
		const entries = Object.entries(p).filter(([k]) => k !== '$scan');
		return entries.length === 0 ? null : Object.fromEntries(entries);
	})(),
	attempt_count: row.attempts
});
/**
 * What `authority` sees of `row` short of its input: `full` when its full view is theirs (that shows the input), else the
 * brief or summary view, or `null` when they see nothing of it.
 */
function shortView(
	authority: Authority,
	row: RunImageRow,
	brief: boolean
): RunView | 'full' | null {
	if (canInspectRun(authority, row))
		return brief ? { ...viewBase(authority, row), detail: 'brief', error: row.error } : 'full';
	return row.actor === actor_ref(authority.actor)
		? {
				...viewBase(authority, row),
				detail: 'summary',
				error: row.error === null ? null : { code: row.error.code }
			}
		: null;
}
export function run_view(authority: Authority, row: RunViewRow, brief = false): RunView | null {
	const view = shortView(authority, row, brief);
	return view !== 'full'
		? view
		: {
				...viewBase(authority, row),
				detail: 'full',
				error: row.error,
				...(row.output === null ? {} : { result: row.output }),
				input: row.input,
				attempts: row.results
			};
}
type RunsIR = Extract<ReadIR, { readonly kind: 'runs' }>;
/** A page's `next`: where its last run stands, newest first. */
export const runsCursor = ({
	due_at,
	id
}: {
	readonly [key: string]: unknown;
}): string | undefined =>
	typeof due_at === 'string' && typeof id === 'string' ? JSON.stringify([due_at, id]) : undefined;
const decodeAfter = Schema.decodeUnknownEffect(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
);
/** The list's admission matches its SQL head before applying per-row result visibility. */
const listable = (authority: Authority, row: RunImageRow): boolean =>
	authority.actor.kind === 'member' &&
	(authority.admin ||
		row.actor === actor_ref(authority.actor) ||
		visible_run_names(authority).includes(row.automation));
export function listedRun(authority: Authority, row: RunViewRow, brief = false): RunView | null {
	return listable(authority, row) ? run_view(authority, row, brief) : null;
}
/**
 * A runs list's row from a run's captured image: `undefined` when only a read of the run shows it to `authority` (its
 * full view holds the input, which no image does).
 */
export function listedImage(
	authority: Authority,
	row: RunImageRow,
	brief: boolean
): RunView | null | undefined {
	if (!listable(authority, row)) return null;
	const view = shortView(authority, row, brief);
	return view === 'full' ? undefined : view;
}
/** A runs read as `authority` may ask it, from a page or a script (`ctx.runs.list`) or the shell. */
export const lowerRuns = Effect.fn('Runs.lower')(function* (
	authority: Authority,
	asked: Json
): Effect.fn.Return<RunsIR, FuselageError> {
	const {
		where: match,
		limit = 100,
		automation,
		id,
		...read
	} = yield* Schema.decodeUnknownEffect(RunsRead, {
		onExcessProperty: 'error'
	})(asked).pipe(
		Effect.mapError((error) =>
			FuselageError.make(
				'invalid',
				'decode',
				`runs.list takes { automation?, where?, limit?, after? }, where { id | status | cause | input: { eq } } or { due_at: { gte, lt } }: ${error.message}`
			)
		)
	);
	// every run is staff's; a holder of an automation (external included) reads its runs; one run by id (or a
	// `where` on its id) is answered as `run_view` lets the caller read it
	if (
		authority.actor.kind !== 'member' ||
		(authority.actor.external &&
			id === undefined &&
			match?.id === undefined &&
			(automation === undefined || !visible_run_names(authority).includes(automation)))
	)
		return yield* FuselageError.make('forbidden', 'admission', 'No runs for this member.');
	return {
		kind: 'runs',
		model: 'sys_run',
		limit,
		...read,
		...(automation === undefined ? {} : { automation }),
		...(id === undefined ? {} : { id }),
		...(match === undefined ? {} : { match })
	};
});
/**
 * The runs list (the `runs` read: `ctx.runs.list`, the command center's Automations): an administrator sees every run; a
 * member (staff or external) the runs of automations they hold and the runs they caused, each as their run grants let them read
 * it (status, progress and the error code only for a run they merely caused). `automation` narrows the list to one
 * automation; `id` to one run; `match` to the runs it matches, before `limit` counts them (`by_automation_due` walks one
 * automation's runs newest first and stops at the `limit`th match); `after` goes on from the page whose `next` it is.
 */
export const runList = Effect.fn('Runs.list')(function* (
	db: Pick<TenantDbShape, 'rows'>,
	auth: Authority,
	read: Partial<RunsIR>
) {
	const a = auth.actor,
		{ match, limit: asked = 100 } = read;
	if (a.kind !== 'member') return { rows: [], next: null };
	const after =
		read.after === undefined
			? null
			: yield* decodeAfter(read.after).pipe(
					Effect.mapError(() =>
						FuselageError.make('invalid', 'decode', 'runs.list: after is the next a page answered.')
					)
				);
	const limit = Math.min(Math.max(1, asked), 500);
	// an input condition holds only where `canInspectRun` shows the input: the same test over the row's columns
	const rows = yield* db.rows(RunViewRow, {
		text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run
		WHERE ($1 OR actor = $2 OR automation IN (SELECT jsonb_array_elements_text($3::jsonb))) AND ($4::text IS NULL OR automation = $4) AND ($5::text IS NULL OR id = $5)
		AND ($6::text IS NULL OR id = $6) AND ($7::text IS NULL OR state = $7)
		AND ($8::jsonb IS NULL OR (input = $8::jsonb AND (
			($1 OR automation IN (SELECT jsonb_array_elements_text($3::jsonb)) OR starter->'actor' = $9::jsonb) AND (cause <> 'effect' OR $1)
			OR (cause = 'start' AND actor = $2))))
		AND ($10::text IS NULL OR cause = $10) AND ($11::timestamptz IS NULL OR due_at >= $11::timestamptz) AND ($12::timestamptz IS NULL OR due_at < $12::timestamptz)
		AND ($13::timestamptz IS NULL OR (due_at, id COLLATE "C") < ($13::timestamptz, $14::text COLLATE "C"))
		ORDER BY sys_run.due_at DESC, id COLLATE "C" DESC LIMIT ${limit + 1}`,
		params: [
			auth.admin,
			actor_ref(a),
			JSON.stringify(visible_run_names(auth)),
			read.automation ?? null,
			read.id ?? null,
			match?.id?.eq ?? null,
			match?.status?.eq ?? null,
			match?.input === undefined ? null : JSON.stringify(match.input.eq),
			JSON.stringify(a),
			match?.cause?.eq ?? null,
			match?.due_at?.gte ?? null,
			match?.due_at?.lt ?? null,
			after?.[0] ?? null,
			after?.[1] ?? null
		]
	});
	const last = rows.length > limit ? rows[limit - 1] : undefined;
	return {
		rows: rows.slice(0, limit).flatMap((row) => listedRun(auth, row, read.brief === true) ?? []),
		next:
			last === undefined
				? null
				: (runsCursor({ ...last, due_at: storedInstant(last.due_at) }) ?? null)
	};
});

const AutomationCountsRow = Schema.Struct({
	automation: Schema.String,
	waiting: Schema.Int,
	running: Schema.Int
});
const AutomationLastRunRow = Schema.Struct({
	automation: Schema.String,
	id: Schema.String,
	state: RunState,
	cause: RunCause,
	due_at: Schema.String,
	finished_at: Schema.NullOr(Schema.String),
	error_code: Schema.NullOr(Schema.String)
});

/**
 * Declared `mode: 'job'` automations for Command Center -> Queue -> Automations: triggers,
 * waiting/running counts, last run, enabled/disabled state, and admin toggleability.
 * Filtered by `visible_run_names(authority)` for non-admin staff so Queue reads never 403.
 */
export const queueAutomations = Effect.fn('Runs.queueAutomations')(function* (
	db: Pick<TenantDbShape, 'read'>,
	m: EngineManifest,
	auth: Authority
): Effect.fn.Return<QueueAutomationsAnswer, import('../errors.ts').EngineError> {
	if (auth.actor.kind !== 'member') return { automations: [], disabled_count: 0 };
	const visible = auth.admin ? null : new Set(visible_run_names(auth));
	const jobs = Object.entries(m.automations)
		.filter(([name, spec]) => spec.mode !== 'call' && (visible === null || visible.has(name)))
		.sort(([a], [b]) => a.localeCompare(b));
	if (jobs.length === 0) return { automations: [], disabled_count: 0 };
	const names = jobs.map(([name]) => name);
	const [disabledRes, countsRes, lastRes] = yield* db.read([
		{
			text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${AUTOMATIONS_DISABLED_KEY}'), '[]') AS value`,
			params: []
		},
		{
			text: `SELECT automation,
				count(*) FILTER (WHERE state = 'queued')::int AS waiting,
				count(*) FILTER (WHERE state = 'running')::int AS running
			FROM sys_run
			WHERE state IN ('queued', 'running')
				AND automation = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
			GROUP BY automation`,
			params: [JSON.stringify(names)]
		},
		{
			text: `SELECT DISTINCT ON (automation)
				automation, id, state, cause, due_at::text AS due_at, finished_at::text AS finished_at, error->>'code' AS error_code
			FROM sys_run
			WHERE automation = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
			ORDER BY automation, due_at DESC, id COLLATE "C" DESC`,
			params: [JSON.stringify(names)]
		}
	]);
	const decodeList = <A>(schema: Schema.Decoder<A>, rows: unknown) =>
		Schema.decodeUnknownEffect(Schema.Array(schema))(rows).pipe(
			Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message, error))
		);
	const disabledRows = yield* decodeList(
		Schema.Struct({ value: Schema.fromJsonString(DisabledAutomationsSchema) }),
		disabledRes?.rows ?? []
	);
	const disabled = new Set(disabledRows[0]?.value ?? []);
	const counts = new Map(
		(yield* decodeList(AutomationCountsRow, countsRes?.rows ?? [])).map((row) => [
			row.automation,
			row
		])
	);
	const latest = new Map(
		(yield* decodeList(AutomationLastRunRow, lastRes?.rows ?? [])).map((row) => [
			row.automation,
			row
		])
	);
	const automations: QueueAutomationItem[] = jobs.map(([name, spec]) => {
		const count = counts.get(name);
		const last = latest.get(name);
		const triggers: QueueAutomationTrigger[] = (spec.on ?? []).map((trigger) => {
			if ('cron' in trigger)
				return {
					kind: 'cron',
					cron: trigger.cron,
					zone: trigger.zone ?? m.workspace.tz,
					...(trigger.rest === undefined ? {} : { rest: trigger.rest })
				};
			if ('at' in trigger)
				return {
					kind: 'time',
					model: trigger.model,
					at: trigger.at,
					...(trigger.offset === undefined ? {} : { offset: trigger.offset }),
					...(trigger.every === undefined ? {} : { every: trigger.every }),
					...(trigger.time === undefined ? {} : { time: trigger.time }),
					...(trigger.zone === undefined ? {} : { zone: trigger.zone })
				};
			return {
				kind: 'write',
				model: trigger.model,
				verbs: trigger.verbs ?? ['create', 'update', 'delete'],
				...(trigger.changed === undefined ? {} : { changed: trigger.changed }),
				...(trigger.enters === true ? { enters: true } : {})
			};
		});
		return {
			name,
			description: spec.description,
			policies: [...spec.policies],
			enabled: !disabled.has(name),
			can_toggle: auth.admin,
			can_run: auth.admin || auth.automations.includes(name),
			needs_input: Object.values(spec.input ?? {}).some((field) => field.optional !== true),
			triggers,
			waiting_count: count?.waiting ?? 0,
			running_count: count?.running ?? 0,
			last_run:
				last === undefined
					? null
					: {
							id: last.id,
							status: last.state,
							cause: last.cause,
							due_at: storedInstant(last.due_at),
							finished_at: last.finished_at === null ? null : storedInstant(last.finished_at),
							error_code: last.error_code
						}
		};
	});
	return {
		automations,
		disabled_count: automations.filter((item) => !item.enabled).length
	};
});
