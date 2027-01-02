// Reads as the caller: what `ctx.query` and `ctx.history` run, the engine's own, and `read` as an inference is lent it.
import { Effect } from 'effect';
import { model_input } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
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

/** `read` as a tool an inference is lent (`ai.sys_2.infer` naming `read`): the caller's `query`; none where they read nothing. */
export function readInferTool(x: ReadToolContext): InferTool | undefined {
	if (readPaths(x.engine.manifest, x.authority).length === 0) return undefined;
	const { name, description, input, behavior, decode } = recordsTool,
		meant = model_input(input);
	return {
		name,
		description,
		input,
		behavior,
		call: (given) =>
			decode(meant(given)).pipe(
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
