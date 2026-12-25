// The workspace's own ledgers, newest first: `tools.runs`, `tools.logs` and `tools.audit`.
import { Effect, Option, Schema } from 'effect';
import type { AuditRecord, AuditSummary } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { actor_ref } from '../../access/actor.ts';
import type { Authority } from '../../contracts.ts';
import { readLog, runLog } from '../../log.ts';
import { RUN_VIEW_COLUMNS, RunViewRow, run_view, visible_run_names } from '../../runs/rows.ts';
import { given, isObj } from '../json.ts';
import { auditTool, logsTool, runsTool } from './definitions.ts';
import { err, type InputOf, ok } from './helpers.ts';
import type { AddTool, ToolContext } from './types.ts';

const decodeRunsAfter = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
);
const RunList = Schema.Struct({ ...RunViewRow.fields, finished: Schema.NullOr(Schema.String), matches: Schema.Int });

type RunRow = typeof RunList.Type;
type RunView = NonNullable<ReturnType<typeof run_view>>;

/** The runs of `rows` this caller may see, as they see them. */
const visibleRuns = (a: Authority, rows: readonly RunRow[]) =>
	rows.flatMap((row) => {
		const view = run_view(a, row);
		return view === null ? [] : [{ row, view }];
	});

const runHead = (row: RunRow, view: RunView) => ({
	id: view.id,
	automation: view.automation,
	status: view.status === 'stopped' ? 'cancelled' : view.status,
	cause: view.cause,
	due: view.due_at,
	alive_at: view.alive_at,
	finished: row.finished,
	attempt_count: view.attempt_count
});

const runError = (error: RunView['error']) => {
	if (error === null) return null;
	return {
		code: error.code,
		...given({ message: 'message' in error ? error.message : undefined })
	};
};

const runLines = (x: ToolContext, run: string) =>
	Effect.map(runLog({ logs: x.logs, db: x.engine.db }, run), (entries) =>
		typeof entries === 'string'
			? entries
			: entries.map(({ id, at, severity, event, attributes }): Json => ({
					id,
					at,
					severity,
					event,
					attributes
				}))
	);

/** One run whole: what it took and answered, its attempts and its log, for a caller who may see them. */
const runWhole = Effect.fnUntraced(function* (x: ToolContext, row: RunRow, view: RunView) {
	const full =
		view.detail === 'full'
			? {
					input: view.input,
					result: view.result ?? null,
					attempts: view.attempts,
					logs: yield* runLines(x, view.id)
				}
			: {};
	return { ...runHead(row, view), progress: view.progress, error: view.error, ...full };
});

/** `automation` as the statement matches it: a whole name, or with a trailing `*` what a name starts with. */
const automationMatch = (automation: string | undefined) => {
	if (automation === undefined) return { name: null, start: null };
	return automation.endsWith('*')
		? { name: null, start: automation.slice(0, -1) }
		: { name: automation, start: null };
};

const readRuns = Effect.fn('AgentTool.runs')(function* (x: ToolContext, i: InputOf<typeof runsTool>) {
	const a = x.authority;
	const after = Option.getOrNull(decodeRunsAfter(i.after ?? ''));
	if (i.after !== undefined && after === null)
		return err('after is a next a page answered.');
	const limit = Math.min(Math.max(1, i.limit ?? 20), 100),
		{ name, start } = automationMatch(i.automation);
	const rows = yield* x.engine.db.rows(RunList, {
		text: `WITH asked AS (
		SELECT * FROM sys_run
		WHERE ($1 OR actor = $2 OR automation IN (SELECT jsonb_array_elements_text($3::jsonb)))
			AND ($4::text IS NULL OR id = $4)
			AND ($5::text IS NULL OR automation = $5) AND ($6::text IS NULL OR starts_with(automation, $6))
			AND ($7::text IS NULL OR state = $7) AND ($8::text IS NULL OR cause = $8)
			AND ($9::timestamptz IS NULL OR due_at >= $9::timestamptz) AND ($10::timestamptz IS NULL OR due_at < $10::timestamptz)
	)
	SELECT ${RUN_VIEW_COLUMNS}, finished_at::text AS finished, (SELECT count(*)::int FROM asked) AS matches
	FROM asked
	WHERE $11::timestamptz IS NULL OR (due_at, id) < ($11::timestamptz, $12::text)
	ORDER BY due_at DESC, id DESC LIMIT ${limit + 1}`,
		params: [
			a.admin,
			actor_ref(a.actor),
			JSON.stringify(visible_run_names(a)),
			i.id ?? null,
			name,
			start,
			i.status === 'cancelled' ? 'stopped' : (i.status ?? null),
			i.cause ?? null,
			i.since ?? null,
			i.until ?? null,
			after?.[0] ?? null,
			after?.[1] ?? null
		]
	});
	const shown = visibleRuns(a, rows.slice(0, limit)),
		total = rows[0]?.matches ?? 0;
	// (a run is kept for a while, its lines in the log for longer: one gone is no row, as of any read)
	if (i.id !== undefined)
		return ok({ rows: yield* Effect.forEach(shown, ({ row, view }) => runWhole(x, row, view)), total, next: null });
	const last = rows.length > limit ? rows[limit - 1] : undefined;
	return ok({
		rows: shown.map(({ row, view }) => ({
			...runHead(row, view),
			error: runError(view.error),
			progress: view.progress
		})),
		total,
		next: last === undefined ? null : JSON.stringify([last.due_at, last.id])
	});
});

const readLogs = Effect.fn('AgentTool.logs')(function* (
	x: ToolContext,
	{ level, after, limit: asked, ...rest }: InputOf<typeof logsTool>
) {
	const limit = Math.min(Math.max(1, asked ?? 50), 200);
	// (a line keeps its connection's id, which a script seldom has: its name finds it)
	const named =
		rest.connection === undefined
			? []
			: yield* x.engine.db.rows(Schema.Struct({ id: Schema.String }), {
					text: 'SELECT id::text AS id FROM sys_integration WHERE lower(name) = lower($1) OR integration = $1 ORDER BY id LIMIT 21',
					params: [rest.connection]
				});
	if (named.length > 1)
		return err(`${named.length} connections are called '${rest.connection}'. Give one's id: ${named.map(({ id }) => id).join(', ')}`);
	const rows = yield* readLog(
		{ logs: x.logs, db: x.engine.db },
		{ ...rest, ...given({ connection: named[0]?.id ?? rest.connection, min: level, before: after }), limit }
	);
	const last = rows.length === limit ? rows.at(-1) : undefined;
	return ok({
		rows: rows.map((row) => {
			const { by = null, person = null, automation = null, envoy = null, connection = null, ...attributes } = isObj(row.attributes) ? row.attributes : {};
			return {
				id: row.id,
				at: row.at,
				level: row.severity,
				event: row.event,
				by,
				person,
				automation,
				envoy,
				connection,
				run: row.run,
				conversation: row.conversation,
				invocation: row.invocation,
				attributes
			};
		}),
		next: last?.id ?? null
	});
});

/** An event as its filters name it: the record it is of beside it, by `model` and `record`. */
const auditRow = ({ subject, ...event }: AuditSummary | AuditRecord) => ({
	...event,
	model: subject?.model ?? null,
	record: subject?.id ?? null,
	revision: subject?.revision ?? null
});

const readAudit = Effect.fn('AgentTool.audit')(function* (
	audit: NonNullable<ToolContext['engine']['audit']>,
	{ id, limit = 50, ...query }: InputOf<typeof auditTool>
) {
	if (id === undefined) {
		const { rows, next } = yield* audit.query({ order: 'newest', limit: Math.min(Math.max(1, limit), 200), ...query });
		return ok({ rows: rows.map(auditRow), next });
	}
	const event = yield* audit.detail(id);
	return event === null ? err(`no event ${id}.`) : ok({ rows: [auditRow(event)], next: null });
});

export function bindLedgers(x: ToolContext, add: AddTool): void {
	const { actor, admin } = x.authority,
		{ audit } = x.engine;
	if (actor.kind !== 'member') return;
	add(runsTool, function* (asked) {
		return yield* readRuns(x, asked);
	});
	if (!admin) return;
	add(logsTool, function* (asked) {
		return yield* readLogs(x, asked);
	});
	if (audit === undefined || actor.external) return;
	add(auditTool, function* (asked) {
		return yield* readAudit(audit, asked);
	});
}
