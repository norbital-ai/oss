// HTTP a script sends: one request at a time under the script egress policy, and the saved one a person approved.
import { type HttpRequest, Port } from '@norbital-ai/host-api';
import { Effect, Option, Result, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { Http } from '../ports.ts';

/** One request's wall, and the most bytes its answer may hold. */
const WALL_MS = 20_000,
	ANSWER_BYTES = 4 * 1024 * 1024;

export const ScriptRequest = Schema.Struct({
	method: Schema.optionalKey(Schema.String),
	url: Schema.String,
	headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	body: Schema.optionalKey(Schema.String)
});
const FrozenRequest = Schema.Struct({
	...ScriptRequest.fields,
	method: Schema.NonEmptyString,
	url: Schema.NonEmptyString
});
const decodeFrozen = Schema.decodeUnknownOption(FrozenRequest, { onExcessProperty: 'error' });

/** One request, its redirects refused. */
export const fetchOne = (http: Http['Service'], request: HttpRequest) =>
	http
		.fetch(request, { redirects: 0, max_bytes: ANSWER_BYTES })
		.pipe(Port.call('http', WALL_MS), Effect.result);

const utf8 = new TextEncoder();
/** An inline script's request, its body and answer as text. */
export const sendText = (
	http: Http['Service'],
	{ body, headers = {}, method, url }: typeof FrozenRequest.Type
) =>
	fetchOne(http, {
		method,
		url,
		headers: Object.entries(headers),
		...(body === undefined ? {} : { body: utf8.encode(body) })
	}).pipe(
		Effect.map(
			Result.map((response) => ({
				status: response.status,
				headers: Object.fromEntries(response.headers),
				text: new TextDecoder().decode(response.body)
			}))
		)
	);

/** Send only the approved request. A lost response cannot establish whether the provider committed. */
export const executeFrozenHttp = Effect.fn('Agents.executeFrozenHttp')(function* (
	http: Http['Service'],
	input: Json
) {
	const frozen = decodeFrozen(input);
	if (Option.isNone(frozen))
		return {
			ok: false as const,
			error: 'Invalid HTTP confirmation.',
			summary: 'invalid http request'
		};
	const { method, url } = frozen.value;
	const got = yield* sendText(http, frozen.value);
	return Result.isFailure(got)
		? {
				ok: false as const,
				error: 'The outcome is unknown. Check the destination for this request before retrying.',
				summary: `${method} ${url} → unknown`
			}
		: {
				ok: true as const,
				value: got.success,
				summary: `${method} ${url} → ${got.success.status}`
			};
});
