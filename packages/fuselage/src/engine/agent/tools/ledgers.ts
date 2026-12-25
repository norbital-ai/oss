// What `read` answers beside records: the workspace's own ledgers ($runs, $approvals, $logs, $audit), newest first, and
// a record's $history and $approvals.
import { Effect, Option, Schema } from 'effect';
import { AuditQuery, type AuditRecord, type AuditSummary } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { actor_ref } from '../../access/actor.ts';
import type { Authority } from '../../contracts.ts';
import { MadeBy, readLog, runLog } from '../../log.ts';
import { lower_read, readableBy } from '../../query/engine.ts';
import { RUN_VIEW_COLUMNS, RunViewRow, run_view, visible_run_names } from '../../runs/rows.ts';
import type { ToolAnswer } from '../ai.ts';
import { given, isList, isObj } from '../json.ts';
import { HistoryRevisions } from './definitions.ts';
import { err, guard, ok } from './helpers.ts';
import { askedAsRecords } from './ledger-rows.ts';
import { CLOSED, type ToolContext } from './types.ts';

const decodeRunsAfter = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
);
const MemberLabelRow = Schema.Struct({
	id: Schema.String,
	label: Schema.NullOr(Schema.String)
});

const Instant = Schema.String.check(
	Schema.makeFilter((v) => !Number.isNaN(Date.parse(v)) || 'an ISO instant')
);
const Limit = Schema.Number.check(Schema.isInt());
const RunsNode = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
	automation: Schema.optionalKey(Schema.String),
	status: Schema.optionalKey(
		Schema.Literals(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped'])
	),
	cause: Schema.optionalKey(Schema.String),
	since: Schema.optionalKey(Instant),
	until: Schema.optionalKey(Instant),
	limit: Schema.optionalKey(Limit),
	after: Schema.optionalKey(Schema.String)
});
const LogsNode = Schema.Struct({
	level: Schema.optionalKey(Schema.Literals(['info', 'warn', 'error'])),
	text: Schema.optionalKey(Schema.String),
	...MadeBy.fields,
	run: Schema.optionalKey(Schema.String),
	conversation: Schema.optionalKey(Schema.String),
	since: Schema.optionalKey(Schema.String),
	until: Schema.optionalKey(Schema.String),
	limit: Schema.optionalKey(Limit),
	after: Schema.optionalKey(Schema.String)
});
const {
	actor_kind: _kind,
	invocation: _invocation,
	order: _order,
	after: _after,
	...AUDIT_FILTERS
} = AuditQuery.fields;
/** The most events one page holds, however many are asked, as of every ledger. */
const AUDIT_PAGE = 200;
const AuditNode = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
	after: Schema.optionalKey(Schema.NonEmptyString),
	...AUDIT_FILTERS
});
const ApprovalsNode = Schema.Struct({
	model: Schema.optionalKey(Schema.String),
	ids: Schema.optionalKey(Schema.Array(Schema.String)),
	all: Schema.optionalKey(Schema.Boolean),
	limit: Schema.optionalKey(Limit)
});
const RunList = Schema.Struct({ ...RunViewRow.fields, finished: Schema.NullOr(Schema.String), matches: Schema.Int });

const ledgerNode = <S extends Schema.Top & { readonly DecodingServices: never }>(
	schema: S,
	root: string,
	node: unknown
) =>
	Schema.decodeUnknownEffect(schema, CLOSED)(node).pipe(
		Effect.mapError((error) => FuselageError.make('invalid_input', 'decode', `${root}: ${error.message}`, error))
	);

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

const readRuns = Effect.fn('AgentTool.runs')(function* (x: ToolContext, node: unknown) {
	const a = x.authority,
		i = yield* ledgerNode(RunsNode, '$runs', node);
	const after = Option.getOrNull(decodeRunsAfter(i.after ?? ''));
	if (i.after !== undefined && after === null)
		return err('$runs: after is a next a page answered.');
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

const readableTo = ({ authority, bindings, engine: e }: ToolContext) =>
	readableBy(e.read, e.manifest, authority, bindings);

const readApprovals = Effect.fn('AgentTool.approvals')(function* (x: ToolContext, node: unknown) {
	const { limit, ...filter } = yield* ledgerNode(ApprovalsNode, '$approvals', node);
	const rows = yield* x.engine.approvals.list(filter, x.authority, readableTo(x));
	return ok({ rows: rows.slice(0, limit), total: rows.length, next: null });
});

const readLogs = Effect.fn('AgentTool.logs')(function* (x: ToolContext, node: unknown) {
	const { level, after, limit: asked, ...rest } = yield* ledgerNode(LogsNode, '$logs', node);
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
		return err(`$logs: ${named.length} connections are called '${rest.connection}'. Give one's id: ${named.map(({ id }) => id).join(', ')}`);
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
	node: unknown
) {
	const asked = isObj(node) && typeof node['limit'] === 'number' ? { ...node, limit: Math.min(node['limit'], AUDIT_PAGE) } : node,
		{ id, ...query } = yield* ledgerNode(AuditNode, '$audit', asked);
	if (id === undefined) {
		const { rows, next } = yield* audit.query({ order: 'newest', ...query });
		return ok({ rows: rows.map(auditRow), next });
	}
	const event = yield* audit.detail(id);
	return event === null ? err(`$audit: no event ${id}.`) : ok({ rows: [auditRow(event)], next: null });
});

export function ledgerRoots(x: ToolContext): {
	readonly [root: string]: (node: Json) => Effect.Effect<ToolAnswer>;
} {
	const a = x.authority,
		{ audit } = x.engine,
		{ tz } = x.engine.manifest.workspace;
	if (a.actor.kind !== 'member') return {};
	return {
		$runs: askedAsRecords('$runs', tz, (node) => guard(readRuns(x, node))),
		$approvals: askedAsRecords('$approvals', tz, (node) => guard(readApprovals(x, node))),
		...(a.admin ? { $logs: askedAsRecords('$logs', tz, (node) => guard(readLogs(x, node))) } : {}),
		...(audit !== undefined && a.admin && !a.actor.external
			? { $audit: askedAsRecords('$audit', tz, (node) => guard(readAudit(audit, node))) }
			: {})
	};
}

/** Each record's revisions as the caller may read them, all in one read. */
const recordHistories = Effect.fn('AgentTool.recordHistories')(function* (
	x: ToolContext,
	model: string,
	ids: readonly string[],
	output: string | undefined
) {
	const irs = yield* Effect.forEach(ids, (id) =>
		lower_read(x.engine.manifest, 'history', [model, id, output === undefined ? {} : { output }])
	);
	return yield* Schema.decodeUnknownEffect(Schema.Array(HistoryRevisions))(
		yield* x.engine.read(irs, { as: 'caller', authority: x.authority }, x.bindings)
	).pipe(
		Effect.mapError((error) => FuselageError.make('internal', 'decode', error.message, error))
	);
});

const memberLabels = Effect.fnUntraced(function* (x: ToolContext, ids: readonly string[]) {
	if (ids.length === 0) return new Map<string, string | null>();
	const rows = yield* x.engine.db.rows(MemberLabelRow, {
		text: 'SELECT id, coalesce(name, email, phone) AS label FROM sys_user WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))',
		params: [JSON.stringify(ids)]
	});
	return new Map(rows.map(({ id, label }) => [id, label] as const));
});

/** Who made a revision, as the caller reads it: a member by their label, else the kind of actor. */
const madeBy = (
	actor: { readonly kind: string; readonly id: string } | null,
	labels: ReadonlyMap<string, string | null>
) => {
	if (actor === null) return null;
	return actor.kind === 'member' ? (labels.get(actor.id) ?? 'a member') : actor.kind;
};

/** Each record's revisions with who made them: every member they name, read in one statement. */
const namedHistories = Effect.fn('AgentTool.namedHistories')(function* (
	x: ToolContext,
	histories: readonly (typeof HistoryRevisions.Type)[]
) {
	const people = histories
		.flat()
		.flatMap(({ actor }) => (actor?.kind === 'member' ? [actor.id] : []));
	const labels = yield* memberLabels(x, [...new Set(people)]);
	return histories.map((revisions) =>
		revisions.map(({ actor, ...revision }): Json => ({ ...revision, by: madeBy(actor, labels) }))
	);
});

/** What a read asked of a root's rows beside their fields. */
type Extras = {
	readonly history: boolean;
	readonly approvals: boolean;
	readonly output: string | undefined;
};

const rowId = (row: Json): string | undefined =>
	isObj(row) && typeof row['id'] === 'string' ? row['id'] : undefined;

/** Each record's approval requests, by its id. */
const approvalsOf = Effect.fnUntraced(function* (
	x: ToolContext,
	model: string,
	ids: readonly string[]
) {
	const requests = yield* x.engine.approvals.list(
		{ model, records: ids, all: true },
		x.authority,
		readableTo(x)
	);
	const naming = (id: string) =>
		requests.filter(({ records }) => records.some((r) => r.model === model && r.id === id));
	return new Map(ids.map((id) => [id, naming(id)] as const));
});

/** Each record's revisions, by its id. */
const historiesOf = Effect.fnUntraced(function* (
	x: ToolContext,
	model: string,
	ids: readonly string[],
	output: string | undefined
) {
	const named = yield* namedHistories(x, yield* recordHistories(x, model, ids, output));
	return new Map(ids.map((id, n) => [id, named[n] ?? []] as const));
});

const pageWithExtras = Effect.fnUntraced(function* (
	x: ToolContext,
	root: string,
	page: Json,
	want: Extras | undefined
) {
	if (want === undefined || !isObj(page) || !isList(page['rows'])) return page;
	const rows = page['rows'],
		ids = rows.flatMap((row) => rowId(row) ?? []);
	const approvals = want.approvals ? yield* approvalsOf(x, root, ids) : undefined;
	const histories = want.history ? yield* historiesOf(x, root, ids, want.output) : undefined;
	return {
		...page,
		rows: rows.map((row) => {
			const id = rowId(row);
			if (id === undefined || !isObj(row)) return row;
			return { ...row, ...given({ $history: histories?.get(id), $approvals: approvals?.get(id) }) };
		})
	};
});

export const withExtras = Effect.fn('AgentTool.readExtras')(function* (
	x: ToolContext,
	full: Json,
	extras: { readonly [root: string]: Extras }
) {
	if (Object.keys(extras).length === 0) return full;
	const pages: { readonly [root: string]: Json } = isObj(full) ? full : {};
	const out: { [root: string]: Json } = {};
	for (const [root, page] of Object.entries(pages))
		out[root] = yield* pageWithExtras(x, root, page, extras[root]);
	return out;
});
