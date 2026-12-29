// Browser transport: one HttpClient path, decoding and reviving at the HTTP boundary.
import { Duration, Effect, Schedule, Schema, Stream, SubscriptionRef } from 'effect';
import {
	FetchHttpClient,
	HttpClient,
	HttpClientRequest,
	type HttpClientResponse
} from 'effect/http';
import { TransportFailed } from '../decl/errors/browser.ts';
import type { Json } from '../decl/values.ts';
import { PATHS } from './wire.ts';

/** A release cutover holds the host's admission closed for seconds; requests wait it out up to this budget. */
const BUSY_BUDGET_MILLIS = 60_000;
const BusyRefusal = Schema.Struct({ error: Schema.Struct({ code: Schema.Literal('busy') }) });
/** Requests now waiting out a cutover; the shell shows one "Updating" notice while it is positive. */
export const updating = Effect.runSync(SubscriptionRef.make(0));

export function browserTransport(options: {
	base?: string;
	fetch?: typeof fetch;
	http_client?: HttpClient.HttpClient;
	on_billing_paused?: () => void;
}) {
	const send: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
	const json = (response: HttpClientResponse.HttpClientResponse) =>
		Effect.gen(function* () {
			if (response.status === 204) return null;
			const text = yield* response.text;
			return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
				Effect.mapError(() => new TransportFailed({ status: response.status })),
				Effect.catch((error) =>
					response.status >= 400 ? Effect.succeed(null) : Effect.fail(error)
				)
			);
		});
	const pdf = (response: HttpClientResponse.HttpClientResponse) =>
		Effect.gen(function* () {
			if (response.status === 200 && response.headers['content-type'] === 'application/pdf')
				return new Uint8Array(yield* response.arrayBuffer);
			return yield* json(response);
		});
	const bytes = (response: HttpClientResponse.HttpClientResponse) =>
		Effect.gen(function* () {
			if (response.status >= 200 && response.status < 300)
				return new Uint8Array(yield* response.arrayBuffer);
			return yield* json(response);
		});
	const once = <A, E>(
		request: HttpClientRequest.HttpClientRequest,
		read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
		cache?: RequestCache
	) =>
		Effect.gen(function* () {
			const response = yield* HttpClient.execute(request);
			return {
				status: response.status,
				body: yield* read(response),
				retryAfter: Number(response.headers['retry-after'])
			};
		}).pipe(
			Effect.mapError((error) =>
				error instanceof TransportFailed ? error : new TransportFailed({ status: 0 })
			),
			options.http_client === undefined
				? Effect.provide(FetchHttpClient.layer)
				: Effect.provideService(HttpClient.HttpClient, options.http_client),
			Effect.provideService(FetchHttpClient.Fetch, send),
			Effect.provideService(FetchHttpClient.RequestInit, {
				credentials: 'same-origin',
				...(cache === undefined ? {} : { cache })
			})
		);
	type Reply<A> = { status: number; body: A; retryAfter: number };
	type Failure = Effect.Error<ReturnType<typeof once>>;
	// Busy is the host's admission refusal: the request never ran, so the same request (and idempotency key) is resent.
	const waitAfter = (reply: Reply<unknown>) =>
		reply.status === 503 && reply.retryAfter > 0 && Schema.is(BusyRefusal)(reply.body)
			? reply.retryAfter * 1000
			: null;
	const execute = <A, E>(
		request: HttpClientRequest.HttpClientRequest,
		read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
		readOnly = false,
		cache?: RequestCache
	) => {
		// Socket drops during reconnects or a rolling deployment can interrupt reads. Never
		// replay a mutation whose response was lost: only reads and idempotent view registration retry.
		const send = readOnly
			? once(request, read, cache).pipe(
					Effect.retry({
						while: (error) => error instanceof TransportFailed && error.status === 0,
						times: 3,
						schedule: Schedule.exponential('250 millis')
					})
				)
			: once(request, read, cache);
		const retried = (reply: Reply<A>, left: number): Effect.Effect<Reply<A>, Failure> => {
			const wait = waitAfter(reply);
			return wait === null || wait > left
				? Effect.succeed(reply)
				: Effect.sleep(Duration.millis(wait)).pipe(
						Effect.andThen(send),
						Effect.flatMap((next) => retried(next, left - wait))
					);
		};
		return send.pipe(
			Effect.flatMap((reply) =>
				waitAfter(reply) === null
					? Effect.succeed(reply)
					: Effect.acquireUseRelease(
							SubscriptionRef.update(updating, (n) => n + 1),
							() => retried(reply, BUSY_BUDGET_MILLIS),
							() => SubscriptionRef.update(updating, (n) => n - 1)
						)
			),
			Effect.tap((reply) =>
				Effect.sync(() => {
					if (reply.status === 402) options.on_billing_paused?.();
				})
			),
			Effect.map(({ status, body }) => ({ status, body }))
		);
	};
	const request = (
		method: 'GET' | 'POST' | 'PUT' | 'DELETE',
		path: string,
		body?: Json,
		headers: Readonly<Record<string, string>> = {}
	) => {
		const req = HttpClientRequest.make(method)(`${options.base ?? ''}${path}`, { headers });
		return execute(
			body === undefined ? req : HttpClientRequest.bodyJsonUnsafe(req, body),
			json,
			method === 'GET' || (method === 'POST' && (path === PATHS.q || path === PATHS.live)),
			method === 'GET' ? 'no-cache' : undefined
		);
	};
	const requestPdf = (path: string, body: Json, headers: Readonly<Record<string, string>>) =>
		execute(
			HttpClientRequest.bodyJsonUnsafe(
				HttpClientRequest.post(`${options.base ?? ''}${path}`, { headers }),
				body
			),
			pdf
		);
	const requestBytes = (path: string) =>
		execute(HttpClientRequest.get(`${options.base ?? ''}${path}`), bytes, true);
	const requestSse = (
		path: string,
		body: Json,
		onData: (data: string) => void,
		headers: Readonly<Record<string, string>> = {}
	) =>
		execute(
			HttpClientRequest.bodyJsonUnsafe(
				HttpClientRequest.post(`${options.base ?? ''}${path}`, {
					headers: { accept: 'text/event-stream', ...headers }
				}),
				body
			),
			(response) =>
				Effect.gen(function* () {
					const contentType = response.headers['content-type'] ?? '';
					if (response.status >= 400 || !contentType.includes('text/event-stream')) {
						return yield* json(response);
					}
					let dataLines: string[] = [];
					const flush = () => {
						if (dataLines.length === 0) return;
						const payload = dataLines.join('\n');
						dataLines = [];
						onData(payload);
					};
					yield* response.stream.pipe(
						Stream.decodeText(),
						Stream.splitLines,
						Stream.runForEach((rawLine) =>
							Effect.sync(() => {
								const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
								if (line === '') flush();
								else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
							})
						)
					);
					flush();
					return null;
				})
		);
	const upload = (path: string, file: Blob, headers: Readonly<Record<string, string>>) =>
		Effect.tryPromise({
			try: () => file.arrayBuffer(),
			catch: () => new TransportFailed({ status: 0 })
		}).pipe(
			Effect.flatMap((bytes) =>
				execute(
					HttpClientRequest.put(`${options.base ?? ''}${path}`, { headers }).pipe(
						HttpClientRequest.bodyUint8Array(
							new Uint8Array(bytes),
							file.type || 'application/octet-stream'
						)
					),
					json
				)
			)
		);
	return { request, requestBytes, requestPdf, requestSse, upload };
}
