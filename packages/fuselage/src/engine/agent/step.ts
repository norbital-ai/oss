// One model response as a turn or an inference keeps it, and its calls run in order; each owns its rows and its end.
import { FacilityFailure, textOf, type AiResponse } from '@norbital-ai/host-api';
import { Effect, Option } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { AssistantSegment, ToolCall } from './schema.ts';

/** What a cut reply hands the call that continues it. */
export type ModelCarry = {
	readonly text: string;
	readonly reasoning: string;
	readonly segments: readonly AssistantSegment[];
	readonly continuation?: string;
};

export const model_step = Effect.fn('Agent.modelStep')(function* <E, R>(
	work: Effect.Effect<AiResponse, E, R>,
	previous?: ModelCarry
) {
	const response = yield* work;
	// a cut response's calls are half written
	const calls: readonly ToolCall[] = response.finish === 'cut' ? [] : response.tool_calls;
	if (new Set(calls.map(({ id }) => id).filter((id) => id !== '')).size !== calls.length)
		return yield* new FacilityFailure({
			kind: 'invalid',
			message: 'The model returned an empty or duplicate tool-call id.'
		});
	const said = textOf(response.content),
		text = (previous?.text ?? '') + said,
		reasoning = (previous?.reasoning ?? '') + (response.reasoning ?? '');
	const segment: AssistantSegment = {
		text: said,
		toolCalls: calls,
		...(response.reasoning ? { reasoning: response.reasoning } : {})
	};
	const carry: ModelCarry = {
		text,
		reasoning,
		segments: [...(previous?.segments ?? []), segment],
		...(response.continuation === undefined ? {} : { continuation: response.continuation })
	};
	const content: Json = previous?.text ? text : response.content;
	return { response, text, reasoning, content, calls, segment, carry };
});

/** Why a call whose arguments were not JSON did not run. */
export const invalidCall = (call: ToolCall): { readonly error: string } | undefined =>
	call.invalid === undefined
		? undefined
		: {
				error: `Not run: the arguments were not valid JSON (${call.invalid}). Call ${call.name} again with valid JSON arguments.`
			};

/** Ordered execution still visits calls skipped after submission, so their protocol results are recorded. */
export const run_calls = Effect.fn('Agent.runCalls')(function* <A, E, R>(
	calls: readonly ToolCall[],
	run: (
		call: ToolCall,
		invalid: { readonly error: string } | undefined,
		completed: boolean
	) => Effect.Effect<Option.Option<A>, E, R>
) {
	let done: Option.Option<A> = Option.none();
	for (const call of calls) {
		const next = yield* run(call, invalidCall(call), Option.isSome(done));
		if (Option.isNone(done)) done = next;
	}
	return done;
});
