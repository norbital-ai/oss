// An integration instance's Effects and status Stream, decoded at the browser boundary.
import { Cause, Effect, Option, Queue, Schema, Stream } from 'effect';
import { ActRefused, ProtocolFailed } from '../decl/errors.ts';
import type { Json } from '../decl/values.ts';
import {
	type ImportStartInput,
	type InstanceStatus,
	McpLinkSignIn,
	McpLinkTools
} from '@norbital-ai/host-api';
import { decode_status } from '../protocol/instance-status.ts';
import { InstanceMessage, IntegrationOffer, WireError } from '../protocol/schema.ts';
import { browserTransport } from '../protocol/client.ts';

type Options = { fetch?: typeof fetch; base?: string };
const BASE = '/__fuselage/integrations/';
const decodeWireError = Schema.decodeUnknownOption(WireError);
const decodeValueEnvelope = Schema.decodeUnknownEffect(Schema.Struct({ value: Schema.Json }));
const decodeIntegrationOffers = Schema.decodeUnknownEffect(Schema.Array(IntegrationOffer));
const decodeIntegrationResources = Schema.decodeUnknownEffect(
	Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String }))
);
const decodeIntegrationThreads = Schema.decodeUnknownEffect(
	Schema.Struct({
		groups: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				label: Schema.String,
				last_at: Schema.optionalKey(Schema.String)
			})
		),
		dms: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				handle: Schema.String,
				label: Schema.String,
				last_at: Schema.optionalKey(Schema.String)
			})
		)
	})
);
const decodeInstanceMessages = Schema.decodeUnknownEffect(Schema.Array(InstanceMessage));
const decodeMcpTools = Schema.decodeUnknownEffect(McpLinkTools);
const decodeMcpSignIn = Schema.decodeUnknownEffect(McpLinkSignIn);
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
/** The list's path: a canonical path keeps no trailing slash. */
const list = (options: Options) => (options.base ?? BASE).slice(0, -1);
/** One integration route's `value`, its refusal as `ActRefused`. */
const answer = (options: Options, method: 'GET' | 'POST', url: string, body?: Json) =>
	browserTransport(options.fetch === undefined ? {} : { fetch: options.fetch })
		.request(method, url, body)
		.pipe(
			Effect.flatMap((response): Effect.Effect<Json, ActRefused | ProtocolFailed> => {
				const refusal = decodeWireError(response.body);
				if (response.status >= 400)
					return Effect.fail(
						new ActRefused({
							code: Option.isSome(refusal) ? refusal.value.error.code : 'refused',
							message:
								response.status === 401
									? 'Sign in to manage this integration.'
									: response.status === 403
										? 'You do not have access to this integration.'
										: Option.isSome(refusal)
											? refusal.value.error.message
											: 'The integration request failed. Try again.'
						})
					);
				return decodeValueEnvelope(response.body).pipe(
					Effect.map((answer) => answer.value),
					Effect.mapError(
						() =>
							new ProtocolFailed({ message: 'The host returned an invalid integration answer.' })
					)
				);
			})
		);

/**
 * Every definition with the providers this host offers for it, personal and workspace (`GET /__fuselage/integrations`); a
 * provider whose sign-in needs an OAuth client is offered only where the definition or the host configures one. It
 * never carries secret values.
 */
export const integration_offers = (options: Options = {}) =>
	answer(options, 'GET', list(options)).pipe(
		Effect.flatMap((value) =>
			decodeIntegrationOffers(value).pipe(
				Effect.mapError(
					() => new ProtocolFailed({ message: 'The host returned invalid integrations.' })
				)
			)
		)
	);

export function integration_client(instance: string, options: Options = {}) {
	const url = (verb: string) =>
		`${options.base ?? BASE}${encodeURIComponent(instance)}${verb === '' ? '' : `/${verb}`}`;
	const call = (method: 'GET' | 'POST', verb: string, body?: Json) =>
		answer(options, method, url(verb), body);
	const status = (value: Json) => {
		const decoded = decode_status(value);
		return decoded !== null && decoded.instance === instance
			? Effect.succeed(decoded)
			: Effect.fail(
					new ProtocolFailed({
						message: 'The host answered something that is not this integration’s status.'
					})
				);
	};
	const mcpTools = (value: Json) =>
		decodeMcpTools(value).pipe(
			Effect.mapError(() => new ProtocolFailed({ message: 'The host returned invalid MCP tools.' }))
		);
	return {
		instance,
		status: () => call('GET', '').pipe(Effect.flatMap(status)),
		pair: (input: Json = {}) => call('POST', 'pair', input).pipe(Effect.flatMap(status)),
		import_start: (input: ImportStartInput) =>
			call('POST', 'import-start', input).pipe(Effect.flatMap(status)),
		unpair: () => call('POST', 'unpair', {}).pipe(Effect.flatMap(status)),
		test: (input: Json = {}) => call('POST', 'test', input).pipe(Effect.flatMap(status)),
		discover: () =>
			call('GET', 'discover').pipe(
				Effect.flatMap((value) =>
					decodeIntegrationResources(value).pipe(
						Effect.mapError(
							() =>
								new ProtocolFailed({ message: 'The host returned invalid integration resources.' })
						)
					)
				)
			),
		/** An MCP server's tools as its administrator is shown them. */
		tools: () => call('GET', 'tools').pipe(Effect.flatMap(mcpTools)),
		/** The administrator has seen these tools as the server defines them now. */
		approve_tools: (names: readonly string[]) =>
			call('POST', 'tools', { approve: [...names] }).pipe(Effect.flatMap(mcpTools)),
		/** Reads the server's tools again now. */
		refresh_tools: () => call('POST', 'tools', { refresh: true }).pipe(Effect.flatMap(mcpTools)),
		/** The viewer's own sign-in to a server whose account is each person's own: where to make it, or that it stands. */
		sign_in: () =>
			call('POST', 'sign-in', {}).pipe(
				Effect.flatMap((value) =>
					decodeMcpSignIn(value).pipe(
						Effect.mapError(
							() => new ProtocolFailed({ message: 'The host returned an invalid sign-in.' })
						)
					)
				)
			),
		threads: () =>
			call('GET', 'threads').pipe(
				Effect.flatMap((value) =>
					decodeIntegrationThreads(value).pipe(
						Effect.mapError(
							() =>
								new ProtocolFailed({ message: 'The host returned invalid integration threads.' })
						)
					)
				)
			),
		messages: (before?: string) =>
			call('GET', before === undefined ? 'messages' : `messages?before=${encodeURIComponent(before)}`).pipe(
				Effect.flatMap((value) =>
					decodeInstanceMessages(value).pipe(
						Effect.mapError(
							() =>
								new ProtocolFailed({ message: 'The host returned invalid integration messages.' })
						)
					)
				)
			),
		watch: (): Stream.Stream<InstanceStatus, ProtocolFailed> =>
			Stream.callback((queue) =>
				Effect.acquireRelease(
					Effect.try({
						try: () => new EventSource(url('stream')),
						catch: () =>
							new ProtocolFailed({ message: 'The integration status stream could not be opened.' })
					}),
					(source) => Effect.sync(() => source.close())
				).pipe(
					Effect.flatMap((source) =>
						Effect.sync(() => {
							source.onmessage = (event: MessageEvent<unknown>) => {
								const parsed = decodeJsonString(event.data);
								const decoded = Option.isSome(parsed) ? decode_status(parsed.value) : null;
								if (decoded !== null && decoded.instance === instance)
									Queue.offerUnsafe(queue, decoded);
								else
									Queue.failCauseUnsafe(
										queue,
										Cause.fail(
											new ProtocolFailed({
												message: 'The integration status stream returned an invalid frame.'
											})
										)
									);
							};
							source.onerror = () =>
								Queue.failCauseUnsafe(
									queue,
									Cause.fail(
										new ProtocolFailed({
											message: 'The integration status stream was interrupted.'
										})
									)
								);
						})
					)
				)
			)
	};
}
export type IntegrationClient = ReturnType<typeof integration_client>;

/** One shell's instance watchers share a status socket; the last watcher closes it. */
export function integration_clients(options: Options = {}) {
	type Subscriber = {
		readonly instance: string;
		readonly send: (status: InstanceStatus) => void;
		readonly fail: (error: ProtocolFailed) => void;
	};
	const subscribers = new Set<Subscriber>();
	const clients = new Map<string, IntegrationClient>();
	let source: EventSource | null = null;
	const open = () => {
		const opened = new EventSource(`${list(options)}?stream=1`);
		opened.onmessage = (event: MessageEvent<unknown>) => {
			const parsed = decodeJsonString(event.data);
			const status = Option.isSome(parsed) ? decode_status(parsed.value) : null;
			if (status === null) {
				const error = new ProtocolFailed({
					message: 'The integration status stream returned an invalid frame.'
				});
				for (const subscriber of subscribers) subscriber.fail(error);
			} else
				for (const subscriber of subscribers)
					if (subscriber.instance === status.instance) subscriber.send(status);
		};
		opened.onerror = () => {
			// Native EventSource fires `onerror` while transparently reconnecting (readyState === CONNECTING);
			// only fail mounted subscribers when the stream is closed and will not recover on its own.
			if (typeof EventSource !== 'undefined' && opened.readyState === EventSource.CONNECTING)
				return;
			if (source === opened) source = null;
			const error = new ProtocolFailed({
				message: 'The integration status stream was interrupted.'
			});
			for (const subscriber of subscribers) subscriber.fail(error);
		};
		return opened;
	};
	return (instance: string): IntegrationClient => {
		const cached = clients.get(instance);
		if (cached !== undefined) return cached;
		const created: IntegrationClient = {
			...integration_client(instance, options),
			watch: () =>
				Stream.callback<InstanceStatus, ProtocolFailed>((queue) =>
					Effect.acquireRelease(
						Effect.try({
							try: () => {
								source ??= open();
								const subscriber: Subscriber = {
									instance,
									send: (status) => {
										Queue.offerUnsafe(queue, status);
									},
									fail: (error) => {
										Queue.failCauseUnsafe(queue, Cause.fail(error));
									}
								};
								subscribers.add(subscriber);
								return subscriber;
							},
							catch: () =>
								new ProtocolFailed({ message: 'The integration status stream could not be opened.' })
						}),
						(subscriber) =>
							Effect.sync(() => {
								subscribers.delete(subscriber);
								if (subscribers.size === 0) {
									source?.close();
									source = null;
								}
							})
					)
				)
		};
		clients.set(instance, created);
		return created;
	};
}
