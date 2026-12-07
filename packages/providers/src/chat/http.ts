import { Schema } from 'effect';
import type { ChatHost, IncomingFile } from './adapter.ts';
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
	Schema.decodeUnknownPromise(schema)(value).catch(() => {
		throw new PlatformError(errorMessage, 502);
	});

/** Reads a JSON response body and decodes it with `schema`, mapping invalid JSON or schema mismatch to `PlatformError(..., 502)`. */
export const decodeJson = async <A>(
	schema: Schema.Decoder<A>,
	response: Response,
	errorMessage: string,
	nonJsonMessage = errorMessage
): Promise<A> => {
	let raw: unknown;
	try {
		raw = await response.json();
	} catch {
		throw new PlatformError(nonJsonMessage, 502);
	}
	return decode(schema, raw, errorMessage);
};

export const download = async (
	fetch: ChatHost['fetch'],
	url: string,
	headers: Readonly<Record<string, string>> = {}
) => new Uint8Array(await (await request(fetch, url, { headers })).arrayBuffer());

const IMAGES: Readonly<Record<string, string>> = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	heic: 'image/heic',
	webp: 'image/webp'
};

/** A media URL, including the inline data URLs Sendblue delivers. */
export const fileOf = (url: string, fetch: ChatHost['fetch']): IncomingFile => {
	const inline = /^data:([^;,]+)/.exec(url)?.[1];
	const name = inline === undefined ? (url.split(/[?#]/)[0]?.split('/').pop() ?? '') : '';
	return {
		name: name || 'attachment',
		mime:
			inline ?? IMAGES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream',
		fetch: async () =>
			inline === undefined
				? download(fetch, url)
				: new Uint8Array(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'))
	};
};
