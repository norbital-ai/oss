// The workspace's runtime log, and who made each line of it. Where work enters the engine (a person's call, an
// automation's run, the assistant's turn, a connection's read, write or webhook) its `Origin` is set once, whole, and every
// line written inside carries it, a workspace's own `console` lines too: no writer names its maker, and none can claim
// another's. A line holds ids, never a person's name or address; `log-read.ts` adds the names the workspace knows them by now.
import { Context, Effect } from 'effect';
import type { LogEvent, LogLevel, LogMaker } from '@norbital-ai/host-api';
import type { Json } from '../decl/values.ts';
import { actor_id } from './access/actor.ts';
import type { Holder } from './access/authority.ts';
import type { EngineActor, RunTrigger } from './contracts.ts';
import type { Logs } from './ports.ts';
import type { EventCaller, InvocationEvents } from './services.ts';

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
					? {
							by: 'connection',
							connection: { id: actor.by.instance },
							automation: actor.by.sync,
							run: actor.run
						}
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
	(authority: EventCaller, invocation: string) =>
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

/** One invocation's events, each written to the workspace's log as it happens, as its caller's or the work's it runs in. */
export const invocationEvents = (
	logs: Pick<Logs['Service'], 'write'>,
	invocation: string,
	caller: EventCaller
): InvocationEvents => ({
	emit: (severity, event, attributes) =>
		logs.write({ severity, event, attributes }).pipe(madeByCaller(caller, invocation))
});

/** A line as its writer gives it; the rest is the origin's and the clock's. */
export type WrittenLine = {
	readonly event: string;
	readonly severity?: LogLevel;
	readonly attributes?: { readonly [key: string]: Json };
};
/** The event the host is handed: the writer's values under the origin's stamp. */
export const stamped = (
	line: WrittenLine,
	origin: Origin,
	at: string,
	invocation: string
): LogEvent => ({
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
					...(origin.connection.name === undefined
						? {}
						: { connection_name: origin.connection.name }),
					...(origin.connection.integration === undefined
						? {}
						: { integration: origin.connection.integration })
				})
	}
});
