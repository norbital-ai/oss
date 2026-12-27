// The runtime log: events a release writes as they happen, held and queried by the host, never the tenant database.
import type { Json } from '@norbital-ai/store';

/** A runtime event's severity. */
export type LogLevel = 'info' | 'warn' | 'error';
/** Who or what made a line. `workspace` is the platform's own work on no one's behalf: a sweep, a delivery, a wake. */
export const LOG_MAKERS = [
	'person',
	'visitor',
	'api_key',
	'assistant',
	'envoy',
	'automation',
	'connection',
	'workspace'
] as const;
/** One of `LOG_MAKERS`. */
export type LogMaker = (typeof LOG_MAKERS)[number];
/**
 * The attributes the platform stamps on every line, over anything its writer gave: who made it (`by`), and the person,
 * automation, envoy and connection behind it by id. A host indexes them; a `LogQuery` filters by them.
 */
export const LOG_INDEX = ['by', 'person', 'automation', 'envoy', 'connection'] as const;
/** One runtime event as it happens: the host writes it to its log pipe, never to the workspace's database. */
export type LogEvent = {
	readonly at: string;
	readonly severity: LogLevel;
	readonly event: string;
	readonly invocation: string;
	readonly run: string | null;
	readonly conversation: string | null;
	readonly turn: string | null;
	readonly attributes: { readonly [key: string]: Json };
};
/** A stored event as the host's log store answers it; `id` is the store's own cursor. */
export type LogRow = Omit<LogEvent, 'attributes'> & {
	readonly id: string;
	readonly attributes: Json;
};
type LogCursorFilter =
	| {
			/** rows older than this id */
			readonly before?: string;
			readonly after?: never;
	  }
	| {
			/** rows newer than this id (the tail) */
			readonly after: string;
			readonly before?: never;
	  };
type LogSeverityFilter =
	| {
			/** exactly this severity */
			readonly level?: LogLevel;
			readonly min?: never;
			readonly levels?: never;
	  }
	| {
			/** this severity or worse */
			readonly min: LogLevel;
			readonly level?: never;
			readonly levels?: never;
	  }
	| {
			/** any of these severities */
			readonly levels: readonly LogLevel[];
			readonly level?: never;
			readonly min?: never;
	  };
/** A filter over the tenant's stored log events; every given condition must hold. */
export type LogQuery = LogCursorFilter &
	LogSeverityFilter & {
		/** the event name or its attributes */
		readonly text?: string;
		/** one event name or any of several */
		readonly event?: string | readonly string[];
		/** exclude lines with any of these event names (e.g. technical events) */
		readonly exclude_events?: readonly string[];
		readonly invocation?: string;
		readonly conversation?: string;
		readonly run?: string;
		/** lines one or more kinds of maker wrote */
		readonly by?: LogMaker | readonly LogMaker[];
		/** lines made by or for this person (a `sys_user` id) */
		readonly person?: string;
		/** lines of this automation's runs */
		readonly automation?: string;
		/** lines of this envoy (a `sys_envoy` id) */
		readonly envoy?: string;
		/** lines of this connection (a `sys_integration` id) */
		readonly connection?: string;
		/** instants bounding `at`: `since` inclusive, `until` exclusive */
		readonly since?: string;
		readonly until?: string;
		/** rows per page, 1 to 200 (default 200) */
		readonly limit?: number;
	};
/**
 * The workspace's log facility, held by the host: each event written as it happens, and pages queried back newest first.
 * The host owns identity, time, caps and scope: an event names no tenant, and a query reads only this workspace's log.
 */
export interface LogPort {
	write(event: LogEvent): void;
	query(query: LogQuery, signal: AbortSignal): Promise<readonly LogRow[]>;
}
