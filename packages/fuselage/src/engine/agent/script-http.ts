// HTTP a skill's file sends: one request at a time under the script egress policy.
import { type HttpRequest, Port } from '@norbital-ai/host-api';
import { Effect, Schema } from 'effect';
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

/** One request, its redirects refused. */
export const fetchOne = (http: Http['Service'], request: HttpRequest) =>
	http
		.fetch(request, { redirects: 0, max_bytes: ANSWER_BYTES })
		.pipe(Port.call('http', WALL_MS), Effect.result);
