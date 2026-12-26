// The workspace's runtime log, and who made each line of it. Where work enters the engine (a person's call, an
// automation's run, the assistant's turn, a connection's read, write or webhook) its `Origin` is set once, whole, and every
// line written inside carries it, a workspace's own `console` lines too: no writer names its maker, and none can claim
// another's. A line holds ids, never a person's name or address; `readLog` adds the names the workspace knows them by now.
import { Context, Effect, Predicate, Schema } from 'effect';
import { LOG_INDEX, LOG_MAKERS, type LogEvent, type LogLevel, type LogMaker, type LogQuery, type LogRow } from '@norbital-ai/host-api';
import type { Json } from '../decl/values.ts';
import type { LogLine, LogsRead } from '../decl/workspace-client.ts';
import { FuselageError } from '../protocol/errors.ts';
import { actor_id } from './access/actor.ts';
import type { Holder } from './access/authority.ts';
import { LIMITS, type Authority, type EngineActor, type RunTrigger } from './contracts.ts';
import type { TenantDbShape } from './db/tenant-db.ts';
import type { LogsShape } from './ports.ts';
import { runList } from './runs/rows.ts';

/** Who or what the lines written now are made by, and the work they belong to. */
export type Origin = {
	readonly by: LogMaker;
	/** The person behind it: who called, whom the assistant serves, whose run or own account it is. */
	readonly person?: string | null;
	readonly automation?: string;
	readonly envoy?: string;
	readonly connection?: Connection;
	readonly invocation?: string;
	readonly run?: string;
	readonly conversation?: string;
	readonly turn?: string;
};
/** A connection (a `sys_integration` row) as its lines name it. */
export type Connection = {
	readonly id: string;
	readonly name?: string;
	readonly integration?: string;
	/** Whose own account it is; null or absent for the workspace's. */
	readonly owner?: string | null;
};
export const Origin = Context.Reference<Origin>('fuselage/Origin', {
	defaultValue: () => ({ by: 'workspace' })
});

/** Every line `work` writes is `origin`'s. */
export const madeBy =
	(origin: Origin) =>
	<A, E, R>(work: Effect.Effect<A, E, R>) =>
		Effect.provideService(work, Origin, origin);
/** Every line `work` writes is this connection's, its owner's when it is a person's own account. */
export const madeByConnection = (
	connection: Connection,
	ids: Pick<Origin, 'automation' | 'invocation' | 'run' | 'conversation'> = {}
) => madeBy({ by: 'connection', connection, person: connection.owner ?? null, ...ids });

/** The origin an actor alone tells: what a call made outside any run, turn or connection is logged as. */
export const originOf = (actor: EngineActor): Origin => {
	const person = actor_id(actor);
	switch (actor.kind) {
		case 'member':
			return { by: 'person', person };
		case 'visitor':
			return { by: 'visitor', person };
		case 'api_key':
			return { by: 'api_key' };
		case 'envoy':
			return { by: 'envoy', envoy: actor.envoy, connection: { id: actor.instance }, person };
		case 'system':
			return 'automation' in actor.by
				? { by: 'automation', automation: actor.by.automation, run: actor.run }
				: 'sync' in actor.by
					? { by: 'connection', connection: { id: actor.by.instance }, automation: actor.by.sync, run: actor.run }
					: { by: 'workspace', run: actor.run };
	}
};
/** A run's lines. `authored` is the workspace's own automation or effect; a platform run's are the workspace's. */
export const originOfRun = (
	run: {
		readonly id: string;
		readonly automation: string;
		readonly trigger?: RunTrigger | null;
		readonly starter?: Holder | null;
	},
	authored: boolean
): Origin => {
	const person = run.trigger?.kind === 'person' ? run.trigger : undefined,
		who = person?.actor ?? run.starter?.actor;
	return {
		by: authored ? 'automation' : 'workspace',
		automation: run.automation,
		run: run.id,
		person: who === undefined ? null : actor_id(who),
		...(person?.agent === undefined ? {} : { conversation: person.agent.conversation })
	};
};
/** A conversation's lines: the assistant's for the person it serves, or an envoy's on its connection. */
export const originOfConversation = (conversation: {
	readonly id: string;
	readonly owner: string | null;
	readonly envoy: string | null;
	readonly integration: string | null;
}): Origin => ({
	by: conversation.envoy === null ? 'assistant' : 'envoy',
	person: conversation.owner,
	conversation: conversation.id,
	...(conversation.envoy === null ? {} : { envoy: conversation.envoy }),
	...(conversation.integration === null ? {} : { connection: { id: conversation.integration } })
});
/** A caller's lines: the run, turn or connection already at work keeps its own; a call nothing else made is its actor's. */
export const madeByCaller =
	(authority: Pick<Authority, 'actor' | 'agent' | 'preview'>, invocation: string) =>
	<A, E, R>(work: Effect.Effect<A, E, R>) =>
		Effect.flatMap(Origin, (outer) =>
			madeBy(
				outer.by !== 'workspace'
					? { ...outer, invocation }
					: {
							...originOf(authority.actor),
							...(authority.preview === undefined ? {} : { person: authority.preview.by }),
							...(authority.agent === undefined
								? {}
								: { by: 'assistant' as const, conversation: authority.agent.conversation }),
							invocation
						}
			)(work)
		);

/** A line as its writer gives it; the rest is the origin's and the clock's. */
export type WrittenLine = {
	readonly event: string;
	readonly severity?: LogLevel;
	readonly attributes?: { readonly [key: string]: Json };
};
/** The event the host is handed: the writer's values under the origin's stamp. */
export const stamped = (line: WrittenLine, origin: Origin, at: string, invocation: string): LogEvent => ({
	at,
	severity: line.severity ?? 'info',
	event: line.event,
	invocation: origin.invocation ?? invocation,
	run: origin.run ?? null,
	conversation: origin.conversation ?? null,
	turn: origin.turn ?? null,
	attributes: {
		...line.attributes,
		by: origin.by,
		...(origin.person == null ? {} : { person: origin.person }),
		...(origin.automation === undefined ? {} : { automation: origin.automation }),
		...(origin.envoy === undefined ? {} : { envoy: origin.envoy }),
		...(origin.connection === undefined
			? {}
			: {
					connection: origin.connection.id,
					...(origin.connection.name === undefined ? {} : { connection_name: origin.connection.name }),
					...(origin.connection.integration === undefined
						? {}
						: { integration: origin.connection.integration })
				})
	}
});

const attribute = (row: LogRow, name: string): string | undefined => {
	const value = Predicate.isObject(row.attributes) ? row.attributes[name] : undefined;
	return Predicate.isString(value) ? value : undefined;
};
const Named = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) });
/** The attributes that hold a row by its id, and the one its name is read into. */
const NAMES = { person: 'person_name', envoy: 'envoy_name', connection: 'connection_name' } as const;
/** Each line with the names its ids have now; one whose row is gone keeps what it was written with. */
const named = Effect.fnUntraced(function* (db: Pick<TenantDbShape, 'rows'>, rows: readonly LogRow[]) {
	const ids = new Set(rows.flatMap((row) => Object.keys(NAMES).map((name) => attribute(row, name) ?? [])).flat());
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
	const { by, person: _p, automation: _a, envoy: _e, connection: _c, ...attributes } = Predicate.isObject(row.attributes)
		? row.attributes
		: {};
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
type LogStore = { readonly logs: Pick<LogsShape, 'query'>; readonly db: Pick<TenantDbShape, 'rows'> };
/**
 * Lines of the host's store, newest first, with the names they hold by id; the caller has checked the reader may see them.
 * A line the query did not ask for is never shown, whatever the store answers.
 */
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
		rows.filter((row) =>
			LOG_INDEX.every((name) => query[name] === undefined || query[name] === attribute(row, name))
		)
	);
	return shown.map(line);
});
/**
 * `ctx.logs.list`: a page of the log as `authority` may read it, an administrator every line, a member those of their own
 * connection or of a run they see in full. A connection is named by its id or its name.
 */
export const logPage = Effect.fn('Logs.page')(function* (
	from: LogStore,
	authority: Authority,
	{ level, after, limit = 50, connection: asked, ...read }: LogsRead
) {
	const { actor, admin } = authority;
	const inspected =
		admin || read.run === undefined
			? admin
			: (yield* runList(from.db, authority, { id: read.run, limit: 1 })).rows[0]?.detail === 'full';
	const connections =
		asked === undefined
			? []
			: yield* from.db.rows(Schema.Struct({ id: Schema.String, owner: Schema.NullOr(Schema.String) }), {
					text: `SELECT id::text AS id, owner::text AS owner FROM sys_integration
						WHERE (id::text = $1 OR lower(name) = lower($1) OR integration = $1) AND ($2 OR owner::text = $3) ORDER BY id LIMIT 21`,
					params: [asked, admin, actor_id(actor)]
				});
	if (actor.kind !== 'member' || (!inspected && connections.length === 0))
		return yield* FuselageError.make(
			'forbidden',
			'admission',
			'Only an administrator reads the log; anyone else that of their own connection, or of a run they see in full.'
		);
	if (connections.length > 1)
		return yield* FuselageError.make(
			'invalid_input',
			'decode',
			`${connections.length} connections are called '${asked}'. Give one's id: ${connections.map(({ id }) => id).join(', ')}`
		);
	// a line outlives its connection, whose id still finds it
	const connection = connections[0]?.id ?? asked;
	const rows = yield* readLog(from, {
		...read,
		...(connection === undefined ? {} : { connection }),
		...(level === undefined ? {} : { min: level }),
		...(after === undefined || after === null ? {} : { before: after }),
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
