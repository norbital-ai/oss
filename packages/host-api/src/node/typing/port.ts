// The type service as the `typing` port a release receives.
import { Effect } from 'effect';
import type { TypingPort } from '../../typing.ts';
import type { Types } from './client.ts';
import type { TypingError } from './process.ts';
import type { ScriptWorkspace } from './questions.ts';
import { refusal } from './scripts.ts';

/** The Promise and AbortSignal port (`HOST_API` 6) of the workspace a release serves. */
export const typing_port = (
	types: Pick<Types, 'check' | 'describe'>,
	workspace: Effect.Effect<ScriptWorkspace | null, TypingError>,
	run: <A, E>(
		effect: Effect.Effect<A, E>,
		options?: { readonly signal?: AbortSignal }
	) => Promise<A> = Effect.runPromise
): TypingPort => {
	const answered = <A>(
		missing: A,
		ask: (of: ScriptWorkspace) => Effect.Effect<A, TypingError>,
		signal?: AbortSignal
	) =>
		run(
			Effect.flatMap(workspace, (of) => (of === null ? Effect.succeed(missing) : ask(of))),
			signal === undefined ? undefined : { signal }
		);
	return {
		check_script: (input, signal) =>
			answered(
				refusal(
					'code-mode/type-service-unavailable',
					'Workspace type setup is unavailable for static checking.'
				),
				(of) => types.check(of, input),
				signal
			),
		describe_types: (input, signal) =>
			answered(
				input.expressions.map(() => ({
					ok: false as const,
					error: 'Workspace type setup is unavailable.'
				})),
				(of) => types.describe(of, input),
				signal
			)
	};
};
