import { Effect, Schema } from 'effect';
import type { ChatHost } from './adapter.ts';
import { PlatformError } from './adapter.ts';
import { retry_after_ms } from '../errors.ts';

/** The host's guarded fetch owns cancellation and destination checks. */
export const request = async (fetch: ChatHost['fetch'], url: string | URL, init?: RequestInit) => {
	const response = await fetch(url, init);
	if (response.ok) return response;
	throw new PlatformError(
		`${response.status}: ${await response.text()}`,
		response.status,
		retry_after_ms(response.headers.get('retry-after'))
	);
};

/** Raw JSON enters a platform only through its declared wire shape. */
export const json = async <A>(schema: Schema.Decoder<A>, response: Response): Promise<A> =>
	Schema.decodeUnknownPromise(schema)(await response.json());
export const parse = <A>(schema: Schema.Codec<A>, text: string): Promise<A> =>
	Schema.decodeUnknownPromise(Schema.fromJsonString(schema))(text);

/** Decodes an unknown value with `schema`, mapping schema failures to `PlatformError(..., 502)`. */
export const decode = <A>(
	schema: Schema.Decoder<A>,
	value: unknown,
	errorMessage: string
): Promise<A> =>
	Effect.runPromise(
		Schema.decodeUnknownEffect(schema)(value).pipe(
			Effect.tapError((cause) => Effect.logWarning(`[providers] ${errorMessage}`, cause)),
			Effect.mapError(() => new PlatformError(errorMessage, 502))
		)
	);

/**
 * Reads a JSON response body and decodes it with `schema`, mapping invalid JSON or schema mismatch to
 * `PlatformError(..., 502)`; a limit (429) is one whatever its body.
 */
export const decodeJson = <A>(
	schema: Schema.Decoder<A>,
	response: Response,
	errorMessage: string,
	nonJsonMessage = errorMessage
): Promise<A> => {
	const status = response.status === 429 ? 429 : 502;
	return Effect.runPromise(
		Effect.tryPromise({
			try: (): Promise<unknown> => response.json(),
			catch: (cause) => cause
		}).pipe(
			Effect.tapError((cause) => Effect.logWarning(`[providers] ${nonJsonMessage}`, cause)),
			Effect.mapError(() => new PlatformError(nonJsonMessage, status)),
			Effect.flatMap((raw) =>
				Schema.decodeUnknownEffect(schema)(raw).pipe(
					Effect.tapError((cause) => Effect.logWarning(`[providers] ${errorMessage}`, cause)),
					Effect.mapError(() => new PlatformError(errorMessage, status))
				)
			)
		)
	);
};

export const download = async (
	fetch: ChatHost['fetch'],
	url: string,
	headers: Readonly<Record<string, string>> = {}
) => new Uint8Array(await (await request(fetch, url, { headers })).arrayBuffer());
