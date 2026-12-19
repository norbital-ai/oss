import { Clock, Effect, Option, PubSub, Result, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { applyWorkspaceSettings, WorkspaceSettingsOp } from '../../../shell/settings/data.ts';
import { Audit } from '../../audit.ts';
import { audited, auditContext } from '../../audit-operation.ts';
import { exposed } from '../../access/authority.ts';
import { decode_acts } from '../../callables/parse.ts';
import type { Authority } from '../../contracts.ts';
import { layers } from '../../manifest.ts';
import { lower_read } from '../../query/engine.ts';
import { DbError } from '@norbital-ai/host-api';
import { SIGNUP_KEY } from '../../identity/session.ts';
import { ACCESS_KEY, accessSettings } from '../../identity/settings.ts';
import { RETENTION_KEY, retentionState } from '../../runs/retention.ts';
import { RUN_VIEW_COLUMNS, RunViewRow, run_view, runPending } from '../../runs/rows.ts';
import { iso, schedule_due_at } from '../../runs/time.ts';
import { isList, isObj } from '../json.ts';
import { AGENT_KEY, agentSettings } from '../settings.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { callablesFor, outputLayers, readOutputs, receipt, requestId } from './helpers.ts';
import type { Jobs } from './jobs.ts';
import { readAs, StoredReadBack } from './read.ts';
import {
	AUTOMATION,
	CLOSED,
	type RunInput,
	WHOLE_ROWS,
	type AdminSetting,
	type ToolContext
} from './types.ts';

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
	const failed = rows.filter((row) => row.state === 'failed' || row.state === 'stopped');
	const later = rows.filter((row) => row.later);
	return {
		runs: rows.length,
		...Object.fromEntries(
			Object.entries(Object.groupBy(rows, (row) => (row.later ? 'later' : row.state))).map(
				([state, of]) => [state, of?.length ?? 0]
			)
		),
		...(failed.length === 0
			? {}
			: {
					failures: failed.slice(0, 10).map((row) => ({
						run: row.id,
						automation: row.automation,
						error: row.error ?? `the run ${row.state}`
					}))
				}),
		...(later.length === 0
			? {}
			: { next_due: later[0]?.due ?? null, follow: 'read { request: { $runs: { automation } } }' })
	};
};

/**
 * A run's end, once it and the runs it scheduled to start at once (theirs in turn) have ended: a run that fans its work
 * out ends with that work. Runs scheduled for a later time are counted, not waited for.
 */
const runEnd = (e: Engine, a: Authority, run: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const ends = e.runEnds;
			if (ends === undefined)
				return yield* FuselageError.make('unavailable', 'facility', 'this host does not follow runs');
			const subscription = yield* PubSub.subscribe(ends);
			for (;;) {
				const row = yield* e.db.one(RunViewRow, {
					text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = $1`,
					params: [run]
				});
				if (Option.isNone(row))
					return yield* FuselageError.make('invalid_input', 'admission', `run ${run} is gone`);
				const state = row.value.state;
				if (state === 'succeeded' || state === 'skipped') {
					// a run scheduled to start at once is due at the next whole second (`schedule_due_at`), not later
					const now = yield* Clock.currentTimeMillis;
					const tree = yield* scheduledBy(e, run, iso(schedule_due_at(now, now)));
					const open = new Set(
						tree.filter((one) => runPending(one.state) && !one.later).map((one) => one.id)
					);
					if (open.size > 0) {
						while (!(yield* PubSub.take(subscription)).some((id) => open.has(id)));
						continue;
					}
					const view = run_view(a, row.value);
					return {
						status: state,
						...(view?.detail === 'full' && view.result !== undefined ? { result: view.result } : {}),
						...(tree.length === 0 ? {} : { scheduled: scheduledSummary(tree) })
					};
				}
				if (!runPending(state))
					return yield* Effect.fail(
						FuselageError.make(
							'guest_error',
							'guest',
							state === 'stopped'
								? 'the run was stopped'
								: (row.value.error?.message ?? `the run ${state}`)
						)
					);
				while (!(yield* PubSub.take(subscription)).includes(run));
			}
		})
	);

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
	if (!isObj(answer) || typeof answer['run'] !== 'string') return answer;
	const run = answer['run'],
		outcome = answer['outcome'],
		kind = isObj(outcome) ? outcome['kind'] : undefined;
	if (kind !== undefined && kind !== 'committed' && kind !== 'pending_approval') return answer;
	const name = callable.startsWith(`${AUTOMATION}.`)
		? callable.slice(AUTOMATION.length + 1)
		: callable;
	const sync_at = name.indexOf('.sync.');
	const label =
		sync_at < 0
			? `automation ${name}`
			: `sync ${name.slice(0, sync_at)}.${name.slice(sync_at + 6)}`;
	const held =
		kind === 'pending_approval' && isObj(outcome)
			? String(outcome['request_id'] ?? '')
			: undefined;
	const job = yield* jobs.add(
		label,
		held === undefined
			? runEnd(e, a, run)
			: Effect.succeed<Json>({ status: 'held', request: held }),
		{
			detach: true,
			alias: run,
			...(jobs.has(run) ? {} : { id: run }),
			done: (id, result) => {
				const r = isObj(result) ? result : {};
				const said =
					r['status'] === 'held'
						? `held for approval (request ${String(r['request'])})`
						: `${String(r['status'] ?? 'succeeded')}${r['result'] === undefined ? '' : `: ${JSON.stringify(r['result'])}`}${r['scheduled'] === undefined ? '' : `; the runs it scheduled: ${JSON.stringify(r['scheduled'])}`}`;
				return `[job ${id} done] ${label} run ${run} → ${said}`;
			},
			more: `Read the run whole with tools.read({ request: { $runs: { id: ${JSON.stringify(run)} } } }) in run_js.`
		}
	);
	return {
		job,
		...answer,
		note: 'Its end, after the runs it schedules to start at once, arrives by itself or wakes this conversation.'
	};
});

const ConnectionRow = Schema.Struct({
	id: Schema.String,
	integration: Schema.String,
	owner: Schema.NullOr(Schema.String),
	active: Schema.Boolean,
	state: Schema.NullOr(Schema.String),
	error: Schema.NullOr(Schema.String)
});

/**
 * A pairing card can outlive the actor's grant or the account it named. Resolve both on each use.
 * An inaccessible account and an absent one have the same result.
 */
export const connectionFact = Effect.fnUntraced(function* (
	e: Pick<Engine, 'db' | 'manifest'>,
	a: Authority,
	id: string,
	integration?: string
) {
	if (a.actor.kind !== 'member') return;
	const [row] = yield* e.db.rows(ConnectionRow, {
		text: `SELECT id, integration, owner, active, status->>'state' AS state, status->>'error' AS error
			FROM sys_integration WHERE id = $1 AND (owner = $2 OR (owner IS NULL AND $3))
			AND ($4::text IS NULL OR integration = $4)`,
		params: [id, a.actor.id, callablesFor(e.manifest, a).has('sys_integration.update'), integration ?? null]
	});
	if (!row) return;
	return {
		instance: row.id,
		integration: row.integration,
		owner: row.owner ?? 'workspace',
		state: !row.active ? 'paused' : (row.state ?? 'unpaired'),
		...(row.active && row.state === 'error' && row.error !== null ? { error: row.error } : {})
	};
});

/** Why `set_agent` refuses a spending limit: the administrator alone sets one. */
const SPENDING = 'Spending limits are set by an administrator in Settings → Organization → Assistant, never here.';

/**
 * The Settings page's operation a `settings` call of `ADMIN_SETTINGS` makes. `set_agent`, `set_retention` and
 * `set_access` take only the keys they change, the rest kept as stored; `set_agent` takes no spending limit.
 */
export const settingsOp = Effect.fn('AgentTool.settingsOp')(function* (
	db: Engine['db'],
	op: AdminSetting,
	input: Json
) {
	const names = (keys: readonly string[], given: Json | undefined) =>
		isObj(given) && keys.some((key) => Object.hasOwn(given, key));
	if (
		op === 'set_agent' &&
		isObj(input) &&
		(names(['monthly', 'member', 'policies'], input) || names(['monthly', 'task'], input['system']))
	)
		return yield* Effect.fail(FuselageError.make('invalid_input', 'decode', SPENDING));
	const merged: Json = !isObj(input)
		? input
		: op === 'set_agent'
			? yield* Effect.map(agentSettings(db), (stored) => ({
					...stored,
					...input,
					system: { ...stored.system, ...(isObj(input['system']) ? input['system'] : {}) }
				}))
			: op === 'set_retention'
				? yield* Effect.map(retentionState(db), ({ settings }) => ({ ...settings, ...input }))
				: op === 'set_access'
					? yield* Effect.map(accessSettings(db), (stored) => ({ ...stored, ...input }))
					: input;
	return yield* Schema.decodeUnknownEffect(
		WorkspaceSettingsOp,
		CLOSED
	)({ op, input: merged }).pipe(
		Effect.mapError((error) => FuselageError.make('invalid_input', 'decode', error.message))
	);
});

// Rebuild the target from the validated operation. The card stores only the revision, never SQL.
export function settingsTarget(change: WorkspaceSettingsOp) {
	const row = (table: 'sys_invitation', id: string) =>
		({ id, table, version: `SELECT revision::text FROM ${table} WHERE id = $1` });
	const config = (id: string) =>
		({ id, table: 'sys_config', version: 'SELECT xmin::text FROM sys_config WHERE key = $1' });
	switch (change.op) {
		case 'set_agent': return config(AGENT_KEY);
		case 'set_retention': return config(RETENTION_KEY);
		case 'set_access': return config(ACCESS_KEY);
		case 'setSignup': return config(SIGNUP_KEY);
		case 'revokeInvitation':
		case 'resendInvitation':
			return row('sys_invitation', change.input.id);
		default: return undefined;
	}
}

const STALE = 'The target changed while approval was pending. Review the current settings and request a new confirmation.';

export const commitSettings = Effect.fn('AgentTool.commitSettings')(function* (
	x: ToolContext,
	change: WorkspaceSettingsOp,
	target: ReturnType<typeof settingsTarget>
) {
	const identity = x.engine.identity;
	if (identity === undefined || !x.authority.admin || x.authority.actor.kind !== 'member' || x.authority.actor.external)
		return { error: 'Only an active workspace administrator changes workspace settings.' };
	const db = identity.db, revision = x.reviewedRevision;
	if (target !== undefined && (revision === undefined || (revision === '-' && target.table !== 'sys_config')))
		return { error: STALE };
	// Lock the reviewed row until the audited write commits. Only a missing config row needs a table lock.
	const guarded = target === undefined ? identity : {
		...identity,
		db: {
			...db,
			write: (statement, lock) => db.transaction({
				...(revision === '-' ? { lock: { ...lock, tables: [...(lock?.tables ?? []), target.table] } }
					: lock === undefined ? {} : { lock }),
				statements: [{
					text: `SELECT fus_assert(coalesce((${target.version} FOR UPDATE), '-') = $2, 'stale_settings', NULL)`,
					params: [target.id, revision ?? null]
				}, statement]
			}).pipe(Effect.flatMap(([, row]) => row === undefined
				? Effect.fail(DbError.make('08P01', 'Missing settings write result.'))
				: Effect.succeed(row)))
		}
	} satisfies typeof identity;
	const authority = { ...x.authority, agent: { conversation: x.conv.id } };
	// audited as the Settings page's own operation (`POST /settings`): one event, the identity writes inside it
	const output = yield* audited(
		identity.db,
		{ category: 'identity', action: change.op, ...auditContext(authority, change) },
		applyWorkspaceSettings(guarded, x.engine.manifest, authority, change).pipe(
			Effect.mapError((error) => error instanceof DbError && error.sqlstate === 'BA001' && error.message.startsWith('stale_settings')
				? FuselageError.make('conflict', 'commit', STALE) : error)
		)
	).pipe(Effect.provideService(Audit, identity.audit ?? (yield* Audit)));
	if (output === null || !('ids' in output)) return { kind: 'committed', output };
	const records = output.ids.map((id) => ({ model: 'sys_invitation', id }));
	x.receipts.push({ outcome: 'committed', callable: 'sys_invitation.create', records });
	return { kind: 'committed', records, output };
});

export const startAutomation = Effect.fn('AgentTool.startAutomation')(function* (
	x: ToolContext,
	input: typeof RunInput.Type,
	callId: string
) {
	const automation = input.automation,
		callable = `${AUTOMATION}.${automation}`,
		args = input.input ?? {},
		agent = x.inApp ? { agent: { conversation: x.conv.id } } : {};
	if (x.engine.manifest.automations[automation]?.mode === 'call')
		return yield* x.engine.automations.call({
			automation,
			input: args,
			authority: x.authority,
			bindings: x.bindings,
			...agent
		});
	const run = requestId(x, callId, input.key);
	const outcome = yield* x.engine.calls.start({
		automation,
		runs: [{ id: run, input: args }],
		authority: x.authority,
		bindings: x.bindings,
		...agent
	});
	receipt(x.receipts, callable, outcome);
	return { run, outcome };
});

export const commitActs = Effect.fn('AgentTool.commitActs')(function* (
	x: ToolContext,
	write: { readonly acts: Readonly<Record<string, Json>>; readonly key?: string },
	callId: string
) {
	const common = {
		authority: { ...x.authority, agent: { conversation: x.conv.id } },
		bindings: x.bindings,
		invocationId: `${x.turn}:${callId}`,
		key: requestId(x, callId, write.key),
		issuedAt: x.bindings.now
	};
	const decoded = yield* decode_acts(x.engine.manifest, write.acts);
	const r = yield* x.engine.calls.acts({
		...common,
		name: 'act',
		from: 'Client',
		acts: decoded.acts,
		outputs: decoded.outputs
	});
	receipt(
		x.receipts,
		decoded.outputs.length === 1 ? (decoded.outputs[0] ?? 'act') : 'act',
		r.outcome
	);
	if (r.outcome.kind !== 'committed') return r.outcome;
	const reads = Object.entries(
		Object.groupBy(
			r.outcome.records.filter((c) => c.model in x.engine.manifest.exposures),
			(c) => c.model
		)
	);
	const supplied = new Map<string, Json[]>();
	for (const { model, verb, input } of decoded.acts) {
		const rows = verb === 'import' && isObj(input) ? input['rows'] : input;
		if (verb !== 'delete' && isList(rows))
			supplied.set(model, [...(supplied.get(model) ?? []), ...rows]);
	}
	const written = (rows: readonly Json[]) => {
		const own = new Set<string>(),
			lists = new Map<string, Set<string>>();
		for (const row of rows) {
			const fields = isObj(row) ? (isObj(row['set']) ? row['set'] : row) : {};
			for (const [key, value] of Object.entries(fields)) {
				if (isList(value) && value.every(isObj)) {
					const cols = lists.get(key) ?? new Set<string>();
					for (const v of value) if (isObj(v)) for (const k of Object.keys(v)) cols.add(k);
					lists.set(key, cols);
				} else if (key !== 'target') own.add(key);
			}
		}
		return { own: [...own], lists, count: rows.length };
	};
	const wroteByModel = new Map([...supplied].map(([model, rows]) => [model, written(rows)]));
	const references = (model: string) =>
		Object.entries(x.engine.manifest.relationships)
			.filter(([key]) => key.startsWith(`${model}.`))
			.map(([key, relation]) => ({ field: key.slice(model.length + 1), to: relation.to }));
	const layersOf = (root: string, output: string) =>
		Object.keys(outputLayers(x.engine.manifest, root, output)).filter(
			(path) =>
				path.startsWith(`${root}.`) &&
				!path.slice(root.length + 1).includes('.') &&
				wroteByModel.get(root)?.lists.has(path.slice(root.length + 1)) === true
		);
	const readBack =
		reads.length === 0
			? Result.succeed<typeof StoredReadBack.Type>({})
			: yield* lower_read(x.engine.manifest, 'query', [
					Object.fromEntries(
						reads.map(([c, rows]) => {
							const wrote = wroteByModel.get(c) ?? written([]);
							const output = readOutputs(x.engine.manifest, x.authority, c)[0] ?? 'default';
							return [
								c,
								{
									where: { id: { in: (rows ?? []).slice(0, 20).map((row) => row.id) } },
									...(output === 'default' ? {} : { output }),
									...(wrote.own.length > 0 && wrote.count > WHOLE_ROWS
										? {
												fields: [
													...new Set([...wrote.own, ...references(c).map((ref) => ref.field)])
												].filter((f) => exposed(x.engine.manifest, c, c, c, output).includes(f))
											}
										: {}),
									...Object.fromEntries(
										layersOf(c, output).map((path) => [
											path.slice(c.length + 1),
											{
												fields: [
													...new Set([
														...(wrote.lists.get(path.slice(c.length + 1)) ?? []),
														...references(layers(x.engine.manifest)[c]?.[path] ?? c).map(
															(ref) => ref.field
														)
													])
												].filter((f) =>
													exposed(
														x.engine.manifest,
														c,
														path,
														layers(x.engine.manifest)[c]?.[path] ?? c,
														output
													).includes(f)
												)
											}
										])
									)
								}
							];
						})
					)
				]).pipe(
					Effect.mapError((cause) =>
						FuselageError.make('internal', 'decode', 'Could not decode this read.', cause)
					),
					Effect.flatMap(readAs(x)),
					Effect.flatMap(Schema.decodeUnknownEffect(StoredReadBack)),
					Effect.tapCause(Effect.logWarning),
					Effect.result
				);
	const stored: typeof StoredReadBack.Type = Result.isSuccess(readBack) ? readBack.success : {};
	const writtenById = new Map(r.outcome.records.map((row) => [`${row.model}:${row.id}`, row]));
	const fieldMap = new Map<string, Json>();
	for (const [path, layer] of Object.entries(stored)) {
		const root = path.split('.')[0] ?? path;
		const model = layers(x.engine.manifest)[root]?.[path] ?? root;
		for (const row of layer.rows)
			for (const reference of references(model)) {
				const value = row[reference.field];
				if (typeof value !== 'string') continue;
				const target = writtenById.get(`${reference.to}:${value}`);
				const field = `${model}.${reference.field}`;
				fieldMap.set(`${row.id}:${field}`, {
					model,
					row: row.id,
					field,
					targetModel: reference.to,
					value,
					decision: target === undefined ? 'LINK' : target.revision === 1 ? 'CREATE' : 'UPDATE'
				});
			}
	}
	const ids = r.outcome.records.map((c) => c.id);
	const queued =
		ids.length === 0
			? Result.succeed([])
			: yield* x.engine.db
					.rows(Schema.Struct({ id: Schema.String, automation: Schema.String }), {
						text: `SELECT id, automation FROM sys_run
		WHERE state IN ('queued', 'running') AND cause = 'effect'
		AND input -> 'ids' ?| ARRAY(SELECT jsonb_array_elements_text($1::jsonb))`,
						params: [JSON.stringify(ids)]
					})
					.pipe(Effect.tapCause(Effect.logWarning), Effect.result);
	const runs = Result.isFailure(queued)
		? []
		: queued.success.map(({ id, automation }) => ({ run: id, automation }));
	return {
		...r.outcome,
		...(fieldMap.size === 0 ? {} : { fieldMap: [...fieldMap.values()] }),
		...(Result.isFailure(readBack)
			? {
					read_back_error: `The write committed. Stored rows could not be read: ${readBack.failure.message}`
				}
			: { stored }),
		...(Result.isFailure(queued)
			? {
					runs_lookup_error: `The write committed. Queued runs could not be read: ${queued.failure.message}`
				}
			: {}),
		...(runs.length === 0 ? {} : { runs }),
		...(r.outcome.unchanged === undefined
			? {}
			: {
					note: r.outcome.unchanged
						.map(
							({ model, id }) =>
								`no change: ${model} ${id} already holds these values (a write callback may derive them)`
						)
						.join('; ')
				})
	};
});
