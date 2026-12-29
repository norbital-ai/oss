// Reads as the caller: what `ctx.query` and `ctx.history` run, the engine's own, and `read` as an inference is lent it.
import { Effect, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import type { ReadIR } from '../../../protocol/reads.ts';
import { lower_read } from '../../query/engine.ts';
import type { InferTool } from '../ai.ts';
import { recordsTool } from './definitions.ts';
import { readPaths } from './helpers.ts';
import { failedAnswer } from './jobs.ts';
import type { ReadToolContext } from './types.ts';

export const readAs = (x: ReadToolContext) => (ir: ReadIR) =>
	x.engine
		.read([ir], { as: 'caller', authority: x.authority }, x.bindings)
		.pipe(Effect.map(([got]) => got ?? null));

/** A read as a page sends it: its method and arguments. */
export const clientRead = (
	x: ReadToolContext,
	method: 'query' | 'view' | 'history',
	args: readonly Json[]
) => Effect.flatMap(lower_read(x.engine.manifest, method, args), readAs(x));

const StoredRows = Schema.Record(
	Schema.String,
	Schema.Struct({
		rows: Schema.Array(
			Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
				Schema.Record(Schema.String, Schema.Json)
			])
		)
	})
);
/** Rows the caller reads, by a request the engine itself makes. */
export const readStored = (x: ReadToolContext, request: { readonly [model: string]: Json }) =>
	clientRead(x, 'view', [request]).pipe(
		Effect.flatMap((rows) =>
			Effect.mapError(Schema.decodeUnknownEffect(StoredRows)(rows), (cause) =>
				FuselageError.make('internal', 'decode', 'Could not decode this read.', cause)
			)
		)
	);

/** `read` as a tool an inference is lent (`ai.sys_2.infer` naming `read`): the caller's `query`; none where they read nothing. */
export function readInferTool(x: ReadToolContext): InferTool | undefined {
	if (readPaths(x.engine.manifest, x.authority).length === 0) return undefined;
	const { name, description, input, behavior, decode } = recordsTool;
	return {
		name,
		description,
		input,
		behavior,
		call: (given) =>
			decode(given).pipe(
				Effect.matchEffect({
					onFailure: (error) => Effect.succeed<Json>({ error: error.message }),
					onSuccess: ({ model, read }) =>
						Effect.catch(clientRead(x, 'query', [model, read]), (error) =>
							Effect.succeed(failedAnswer(error))
						)
				})
			)
	};
}
