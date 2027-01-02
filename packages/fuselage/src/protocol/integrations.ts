import { Context, Effect, Option, Schema, Stream } from 'effect';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { FuselageError } from './errors.ts';
import type { LinkManager } from '../engine/integrations/links.ts';
import { requestBody, requestUrl, response_error, SessionAuthority } from './http.ts';
import { sseResponse } from './sse.ts';
import { INTEGRATION_LIST, INTEGRATIONS } from './wire.ts';
import { ImportStartInput, McpLinkTools } from '@norbital-ai/host-api';

/** The workspace's link manager, in the graph that opens its links (`HostApi.links`). */
export class IntegrationManager extends Context.Service<IntegrationManager, LinkManager>()(
	'fuselage/IntegrationManager'
) {}
const requireJsonContentType = (request: HttpServerRequest.HttpServerRequest) => {
	const type = (request.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
	return type === 'application/json'
		? Effect.void
		: Effect.fail(
				FuselageError.make(
					'invalid',
					'decode',
					'Requests to this route must send Content-Type: application/json.'
				)
			);
};

/** `/__fuselage/integrations`, answered where the links are (`WorkspaceLinks.admin`): the workspace's own routes hold none. */
export const integration_routes = (request: HttpServerRequest.HttpServerRequest) =>
	Effect.gen(function* () {
		const url = requestUrl(request),
			path = url.pathname;
		if (path !== INTEGRATION_LIST && !path.startsWith(INTEGRATIONS))
			return Option.none<HttpServerResponse.HttpServerResponse>();
		const manager = yield* IntegrationManager;
		const session = yield* (yield* SessionAuthority).of(request);
		if (Option.isNone(session))
			return Option.some(
				HttpServerResponse.jsonUnsafe(
					{ error: { code: 'unauthenticated', message: 'Sign in first.' } },
					{ status: 401 }
				)
			);
		const authority = session.value;
		if (authority.actor.kind !== 'member' || authority.actor.external)
			return yield* Effect.fail(
				FuselageError.make(
					'forbidden',
					'admission',
					'Sign in as an internal workspace member to manage integrations.'
				)
			);
		if (
			request.method === 'GET' &&
			path === INTEGRATION_LIST &&
			url.searchParams.get('stream') === '1'
		)
			return Option.some(
				sseResponse(
					manager
						.watch()
						.pipe(
							Stream.filterEffect((status) =>
								manager
									.may(authority, status.instance)
									.pipe(Effect.map((allowed) => allowed === true))
							)
						)
				)
			);
		if (request.method === 'GET' && path === INTEGRATION_LIST)
			return Option.some(HttpServerResponse.jsonUnsafe({ value: yield* manager.offers }));
		const [raw = '', verb = '', ...rest] = path.slice(INTEGRATIONS.length).split('/');
		const instance = yield* Effect.try({
			try: () => decodeURIComponent(raw),
			catch: () => FuselageError.make('not_found', 'decode', 'No such integration route.')
		});
		if (instance === '' || rest.length !== 0)
			return yield* Effect.fail(
				FuselageError.make('not_found', 'decode', 'No such integration route.')
			);
		const may = yield* manager.may(authority, instance);
		if (may === null)
			return yield* Effect.fail(
				FuselageError.make('not_found', 'admission', `No integration instance '${instance}'.`)
			);
		if (!may)
			return yield* Effect.fail(
				FuselageError.make(
					'forbidden',
					'admission',
					'Only someone who may update this integration can manage it.'
				)
			);
		if (request.method === 'GET' && verb === 'stream')
			return Option.some(sseResponse(manager.watch(instance)));
		if (request.method === 'GET' && verb === 'discover')
			return Option.some(
				HttpServerResponse.jsonUnsafe({ value: yield* manager.discover(instance) })
			);
		if (request.method === 'GET' && verb === 'threads')
			return Option.some(
				HttpServerResponse.jsonUnsafe({ value: yield* manager.threads(instance) })
			);
		if (request.method === 'GET' && verb === 'messages')
			return Option.some(
				HttpServerResponse.jsonUnsafe({
					value: yield* manager.messages(instance, url.searchParams.get('before') ?? undefined)
				})
			);
		// an MCP server's tools as its owner or administrator sees them, and the acts on them: approving changed/new
		// tools and refreshing the list from the server
		if (verb === 'tools') {
			const status = yield* manager.state(instance);
			if (status?.driver !== 'mcp')
				return yield* Effect.fail(
					FuselageError.make('not_found', 'decode', 'No such integration route.')
				);
			if (request.method === 'POST') yield* requireJsonContentType(request);
			const body =
				request.method === 'POST'
					? yield* requestBody(
							request,
							Schema.Union([
								Schema.Struct({ approve: Schema.Array(Schema.String) }),
								Schema.Struct({ refresh: Schema.Literal(true) })
							])
						)
					: undefined;
			if (request.method !== 'GET' && body === undefined)
				return yield* Effect.fail(
					FuselageError.make('not_found', 'decode', 'No such integration route.')
				);
			return Option.some(
				HttpServerResponse.jsonUnsafe({
					value: yield* manager.port
						.request(
							instance,
							body === undefined
								? { op: 'tools' }
								: 'approve' in body
									? { op: 'approve', tools: body.approve }
									: { op: 'refresh' }
						)
						.pipe(Effect.flatMap(Schema.decodeUnknownEffect(McpLinkTools)))
				})
			);
		}
		if (request.method === 'POST' && verb === 'import-start') {
			yield* requireJsonContentType(request);
			const body = yield* requestBody(request, ImportStartInput);
			yield* manager.import_start(instance, body, authority);
		} else if (request.method === 'POST' && ['pair', 'unpair', 'test'].includes(verb)) {
			yield* requireJsonContentType(request);
			const raw = yield* request.text.pipe(
				Effect.mapError(() =>
					FuselageError.make('invalid', 'decode', 'Could not read the request body.')
				)
			);
			const body =
				raw.trim() === ''
					? {}
					: yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(raw).pipe(
							Effect.mapError(() =>
								FuselageError.make('invalid', 'decode', 'The request body is not valid JSON.')
							)
						);
			yield* verb === 'pair'
				? manager.pair(instance, body, authority)
				: verb === 'unpair'
					? manager.unpair(instance)
					: manager.test(instance, body);
		} else if (request.method !== 'GET' || verb !== '')
			return yield* Effect.fail(
				FuselageError.make('not_found', 'decode', 'No such integration route.')
			);
		const state = yield* manager.state(instance);
		if (state === undefined)
			return yield* Effect.fail(
				FuselageError.make('not_found', 'admission', `No integration instance '${instance}'.`)
			);
		const setCookie =
			request.method === 'POST' && verb === 'pair'
				? manager.oauth_cookie?.(state.pairing ?? null)
				: null;
		return Option.some(
			HttpServerResponse.jsonUnsafe(
				{ value: state },
				setCookie == null ? undefined : { headers: { 'set-cookie': setCookie } }
			)
		);
	}).pipe(
		Effect.catch((error) =>
			// a failure that is not an engine answer reaches the client as an unnamed 500: keep its cause in the log
			(error instanceof FuselageError ? Effect.void : Effect.logWarning(error)).pipe(
				Effect.as(Option.some(response_error(error)))
			)
		),
		Effect.catchCause((cause) =>
			Effect.logWarning(cause).pipe(Effect.as(Option.some(response_error(cause))))
		)
	);
