// The workspace's log as it is read back: each line with the names its ids have now, and who may read which of them.
import { Effect, Predicate, Schema } from 'effect';
import { LOG_INDEX, LOG_MAKERS, type LogQuery, type LogRow } from '@norbital-ai/host-api';
import type { LogLine, LogsRead } from '../decl/workspace-client.ts';
import { FuselageError } from '../protocol/errors.ts';
import { actor_id } from './access/actor.ts';
import { LIMITS, type Authority } from './contracts.ts';
import type { TenantDbShape } from './db/tenant-db.ts';
import type { EngineError } from './errors.ts';
import type { LogsShape } from './ports.ts';
import { runList } from './runs/rows.ts';

const attribute = (row: LogRow, name: string): string | undefined => {
	const value = Predicate.isObject(row.attributes) ? row.attributes[name] : undefined;
	return Predicate.isString(value) ? value : undefined;
};
const Named = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) });
/** The attributes that hold a row by its id, and the one its name is read into. */
const NAMES = {
	person: 'person_name',
	envoy: 'envoy_name',
	connection: 'connection_name'
} as const;
/** Each line with the names its ids have now; one whose row is gone keeps what it was written with. */
const named = Effect.fnUntraced(function* (
	db: Pick<TenantDbShape, 'rows'>,
	rows: readonly LogRow[]
) {
	const ids = new Set(
		rows.flatMap((row) => Object.keys(NAMES).map((name) => attribute(row, name) ?? [])).flat()
	);
	if (ids.size === 0) return rows;
	const found = yield* db.rows(Named, {
		text: `WITH asked AS (SELECT jsonb_array_elements_text($1::jsonb) AS id)
			SELECT u.id::text AS id, coalesce(nullif(u.name, ''), u.email) AS name FROM sys_user u JOIN asked ON asked.id = u.id::text
			UNION ALL SELECT e.id::text, e.name FROM sys_envoy e JOIN asked ON asked.id = e.id::text
			UNION ALL SELECT i.id::text, i.name FROM sys_integration i JOIN asked ON asked.id = i.id::text`,
		params: [JSON.stringify([...ids])]
	});
	const names = new Map(found.map(({ id, name }) => [id, name]));
	return rows.map((row): LogRow => {
		const known = Object.entries(NAMES).flatMap(([id, name]) => {
			const value = names.get(attribute(row, id) ?? '');
			return value == null ? [] : [[name, value] as const];
		});
		return known.length > 0 && Predicate.isObject(row.attributes)
			? { ...row, attributes: { ...row.attributes, ...Object.fromEntries(known) } }
			: row;
	});
});
/** A stored line with who and what it is of beside it, as it is asked for. */
const line = (row: LogRow): LogLine => {
	const {
		by,
		person: _p,
		automation: _a,
		envoy: _e,
		connection: _c,
		...attributes
	} = Predicate.isObject(row.attributes) ? row.attributes : {};
	return {
		id: row.id,
		at: row.at,
		level: row.severity,
		event: row.event,
		by: LOG_MAKERS.find((maker) => maker === by) ?? null,
		person: attribute(row, 'person') ?? null,
		automation: attribute(row, 'automation') ?? null,
		envoy: attribute(row, 'envoy') ?? null,
		connection: attribute(row, 'connection') ?? null,
		run: row.run,
		conversation: row.conversation,
		invocation: row.invocation,
		attributes
	};
};
const ConnectionRow = Schema.Struct({
	id: Schema.String,
	owner: Schema.NullOr(Schema.String)
});
type LogStore = {
	readonly logs: Pick<LogsShape, 'query'>;
	readonly db: Pick<TenantDbShape, 'rows'>;
};
/**
 * Lines of the host's store, newest first, with the names they hold by id; the caller has checked the reader may see them.
 * A line the query did not ask for is never shown, whatever the store answers.
 */
const matchesFilter = (
	asked: string | readonly string[] | undefined,
	value: string | undefined
): boolean => {
	if (asked === undefined) return true;
	if (value === undefined) return false;
	return Array.isArray(asked) ? asked.includes(value) : asked === value;
};
const readLog = Effect.fn('Logs.read')(function* ({ logs, db }: LogStore, query: LogQuery) {
	const rows = yield* logs
		.query(query)
		.pipe(
			Effect.mapError((error) =>
				FuselageError.make(
					error._tag === 'Unavailable' ? 'unavailable' : 'upstream',
					'facility',
					error.message
				)
			)
		);
	const shown = yield* named(
		db,
		rows.filter(
			(row) =>
				LOG_INDEX.every((name) => matchesFilter(query[name], attribute(row, name))) &&
				(query.levels === undefined ||
					query.levels.length === 0 ||
					query.levels.includes(row.severity)) &&
				matchesFilter(query.event, row.event) &&
				(query.exclude_events === undefined ||
					query.exclude_events.length === 0 ||
					!query.exclude_events.includes(row.event)) &&
				(query.invocation === undefined || row.invocation === query.invocation)
		)
	);
	return shown.map(line);
});
/**
 * `ctx.logs.list`: a page of the log as `authority` may read it: an administrator every line, a member those of their own
 * connection or of a run they see in full, and a run those of a workspace connection it `manages` (its policies may
 * update it). A connection is named by its id or its name.
 */
export const logPage = Effect.fn('Logs.page')(function* (
	from: LogStore & {
		readonly manages?: (connection: string) => Effect.Effect<boolean, EngineError>;
	},
	authority: Authority,
	{ level, after, limit = 50, connection: asked, ...read }: LogsRead
) {
	const { actor, admin } = authority;
	const person = actor.kind === 'member',
		inspected =
			person &&
			(admin ||
				(read.run !== undefined &&
					(yield* runList(from.db, authority, { id: read.run, limit: 1 })).rows[0]?.detail ===
						'full'));
	const found =
		asked === undefined
			? []
			: yield* from.db.rows(ConnectionRow, {
					text: `SELECT i.id::text AS id, i.owner::text AS owner FROM sys_integration i
						WHERE i.id::text = $1 OR lower(i.name) = lower($1) OR i.integration = $1 ORDER BY i.id`,
					params: [asked]
				});
	const connections = yield* Effect.filter(found, ({ id, owner }) => {
		if (person && (admin || owner === actor_id(actor))) return Effect.succeed(true);
		return owner === null && from.manages !== undefined ? from.manages(id) : Effect.succeed(false);
	});
	if (!inspected && connections.length === 0)
		return yield* FuselageError.make(
			'forbidden',
			'admission',
			'Only an administrator reads the log; anyone else that of their own connection, or of a run they see in full, and an automation that of a connection its policies may update.'
		);
	if (connections.length > 1)
		return yield* FuselageError.make(
			'invalid_input',
			'decode',
			`${connections.length} connections are called '${asked}'. Give one's id: ${connections.map(({ id }) => id).join(', ')}`
		);
	// a line outlives its connection, whose id still finds it
	const connection = connections[0]?.id ?? asked;
	const { levels, ...restRead } = read;
	const levelFilter = levels !== undefined ? { levels } : level !== undefined ? { min: level } : {};
	const cursorFilter = after !== undefined && after !== null ? { before: after } : {};
	const rows = yield* readLog(from, {
		...restRead,
		...(connection === undefined ? {} : { connection }),
		...levelFilter,
		...cursorFilter,
		limit
	});
	return { rows, next: rows.length === limit ? (rows.at(-1)?.id ?? null) : null };
});
/** A run's latest lines, oldest first; a store that cannot answer says so in place of the lines, never as an empty log. */
export const runLog = (from: LogStore, run: string, after?: string) =>
	readLog(
		from,
		after === undefined
			? { run, limit: LIMITS.runLog.lines }
			: { run, limit: LIMITS.runLog.lines, after }
	).pipe(
		Effect.map((lines) => lines.toReversed()),
		Effect.catch((error) => Effect.succeed(error.message))
	);
