import { actor_ref } from '../access/actor.ts';
// Native run rows share one stored projection, caller visibility and captured image shape.
import { Effect, Schema } from 'effect';
import { canonical } from '@norbital-ai/store';
import { EngineActorSchema, RunTriggerSchema } from '../../protocol/schema.ts';
import type { Json } from '../../decl/values.ts';
import type { Authority, RunTriggerView } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { capturePiece } from '../db/captured.ts';
import { storedInstant } from '@norbital-ai/host-api';

import type { Chain } from '../write/sql.ts';
import { RunAttempt, RunError } from './attempt.ts';

/** A queued or running run still owns work; only its eventual settlement completes a watcher. */
export const runPending = (state: string): boolean =>
	state === 'queued' || state === 'running';

/**
 * Native run captures include the same timestamp and trigger-name projection as an authorized read, without the input:
 * an effect's input holds its write's whole images, and one statement over many runs would hold each twice in one
 * value. A runs view reads a run its image cannot show again (`fetch`).
 */
export const runPiece = (c: Chain, name: string, statement: string, options: { readonly returning?: string } = {}): string =>
	capturePiece(c, name, 'sys_run', statement, { ...options, image: (alias) =>
		`(to_jsonb(${alias}) - 'input') || jsonb_build_object('due_at', ${alias}.due_at::text, 'alive_at', ${alias}.started_at::text,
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
import { RunCause, RunState } from '../../protocol/shell-schemas.ts';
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
export const RunViewRow = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	cause: RunCause,
	state: RunState,
	due_at: Schema.String,
	/** `started_at`, the running attempt's lease stamp: its claim, then each renewal. */
	alive_at: Schema.NullOr(Schema.String),
	progress: Schema.Json,
	output: Schema.Json,
	error: Schema.NullOr(RunError),
	attempts: Schema.Number,
	results: Schema.Array(RunAttempt),
	input: Schema.Json,
	actor: Schema.NullOr(Schema.String),
	starter: Schema.NullOr(HolderSchema),
	trigger: Schema.NullOr(RunTriggerSchema),
	trigger_name: Schema.NullOr(Schema.String)
});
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
	readonly progress: Json;
	readonly attempt_count: number;
};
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
	  })
	| (RunViewBase & {
			readonly detail: 'summary';
			readonly error: { readonly code: string } | null;
	  });
export const RUN_VIEW_COLUMNS = `id, automation, cause, state, due_at::text AS due_at, started_at::text AS alive_at, progress, output, error, attempts, results, input, actor, starter, trigger,
	(SELECT coalesce(u.name, u.email) FROM sys_user u WHERE u.id::text = coalesce(trigger->'actor'->>'id', trigger->'actor'->>'member')) AS trigger_name`;
const triggerView = (row: RunViewRow): RunTriggerView | null => {
	if (row.trigger?.kind === 'person')
		return {
			kind: 'person',
			ref: actor_ref(row.trigger.actor),
			name: row.trigger_name,
			...(row.trigger.agent === undefined ? {} : { agent: row.trigger.agent })
		};
	if (
		row.trigger === null &&
		row.automation === 'agent.turn' &&
		typeof row.input === 'object' &&
		row.input !== null &&
		!Array.isArray(row.input) &&
		'conversation' in row.input &&
		typeof row.input.conversation === 'string'
	)
		return {
			kind: 'system',
			cause: 'schedule',
			key: null,
			at: storedInstant(row.due_at),
			by: { conversation: row.input.conversation }
		};
	return row.trigger;
};
export function run_view(authority: Authority, row: RunViewRow, brief = false): RunView | null {
	const base: RunViewBase = {
		id: row.id,
		automation: row.automation,
		cause: row.cause,
		trigger: triggerView(row),
		status: row.state,
		due_at: storedInstant(row.due_at),
		alive_at: row.state === 'running' && row.alive_at !== null ? storedInstant(row.alive_at) : null,
		progress: (() => {
			const p = row.progress;
			if (typeof p !== 'object' || p === null || Array.isArray(p) || !Object.hasOwn(p, '$scan'))
				return p;
			const entries = Object.entries(p).filter(([k]) => k !== '$scan');
			return entries.length === 0 ? null : Object.fromEntries(entries);
		})(),
		attempt_count: row.attempts
	};
	if (canInspectRun(authority, row))
		return brief
			? { ...base, detail: 'brief', error: row.error }
			: {
					...base,
					detail: 'full',
					error: row.error,
					...(row.output === null ? {} : { result: row.output }),
					input: row.input,
					attempts: row.results
				};
	return row.actor === actor_ref(authority.actor)
		? { ...base, detail: 'summary', error: row.error === null ? null : { code: row.error.code } }
		: null;
}
/** The list's admission matches its SQL head before applying per-row result visibility. */
export function listedRun(authority: Authority, row: RunViewRow, brief = false): RunView | null {
	if (
		authority.actor.kind !== 'member' ||
		(!authority.admin &&
			row.actor !== actor_ref(authority.actor) &&
			!visible_run_names(authority).includes(row.automation))
	)
		return null;
	return run_view(authority, row, brief);
}
/**
 * The runs list (the `runs` read: the command center's Automations, `fuselage.runs`): an administrator sees every run; a
 * member (staff or external) the runs of automations they hold and the runs they caused, each as their run grants let them read
 * it (status, progress and the error code only for a run they merely caused). `automation` narrows the list to one
 * automation; `id` to one run.
 */
export const runList = Effect.fn('Runs.list')(function* (
	db: TenantDbShape,
	auth: Authority,
	limit: number = 100,
	automation?: string,
	id?: string,
	brief: boolean = false
) {
	const a = auth.actor;
	if (a.kind !== 'member') return [];
	const rows = yield* db.rows(RunViewRow, {
		text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run
		WHERE ($1 OR actor = $2 OR automation IN (SELECT jsonb_array_elements_text($3::jsonb))) AND ($4::text IS NULL OR automation = $4) AND ($5::text IS NULL OR id = $5)
		ORDER BY due_at DESC, id COLLATE "C" DESC LIMIT ${Math.min(Math.max(1, limit), 500)}`,
		params: [
			auth.admin,
			actor_ref(a),
			JSON.stringify(visible_run_names(auth)),
			automation ?? null,
			id ?? null
		]
	});
	return rows.flatMap((row) => listedRun(auth, row, brief) ?? []);
});
