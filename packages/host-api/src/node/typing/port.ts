/// <reference types="node" />
// A script checker as the `typing` port a release receives, and a workspace on this host's disk as the checker reads it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import type { TypingPort } from '../../typing.ts';
import { refusal, type Metered, type ScriptChecker, type ScriptWorkspace } from './checker.ts';
import type { TypingError } from './process.ts';

const versionOf = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
);
/** What a release's scripts know of its workspace: the names index, which holds every type itself, and its ambients. */
const GENERATED = ['.norbital/names.ts', '.norbital/fuselage.d.ts'];

/** The workspace built under `root`, for a host with its files on disk; none without its Fuselage in `modules`. */
export const script_workspace = (
	id: string,
	root: string,
	modules: string
): ScriptWorkspace | null => {
	const manifest = join(modules, '@norbital-ai/fuselage/package.json');
	if (!existsSync(manifest)) return null;
	return {
		id,
		fuselage: versionOf(readFileSync(manifest, 'utf8')).version,
		modules,
		types: new Map(
			GENERATED.filter((path) => existsSync(join(root, path))).map((path) => [
				path,
				readFileSync(join(root, path), 'utf8')
			])
		)
	};
};

/** The Promise and AbortSignal port (`HOST_API` 5) of the workspace a release serves. */
export const typing_port = (
	checker: Pick<ScriptChecker, 'check' | 'describe'>,
	workspace: () => ScriptWorkspace | null | Promise<ScriptWorkspace | null>,
	{
		onCpu,
		run = Effect.runPromise
	}: {
		readonly onCpu?: (cpuMs: number) => void;
		readonly run?: <A, E>(
			effect: Effect.Effect<A, E>,
			options?: { readonly signal?: AbortSignal }
		) => Promise<A>;
	} = {}
): TypingPort => {
	const answered = <A>(work: Effect.Effect<Metered<A>, TypingError>, signal?: AbortSignal) =>
		run(
			work.pipe(
				Effect.map(({ answer, cpuMs }) => {
					onCpu?.(cpuMs);
					return answer;
				})
			),
			signal === undefined ? undefined : { signal }
		);
	return {
		check_script: async (input, signal) => {
			const of = await workspace();
			return of === null
				? refusal(
						'code-mode/type-service-unavailable',
						'Workspace type setup is unavailable for static checking.'
					)
				: answered(checker.check(of, input), signal);
		},
		describe_types: async (input, signal) => {
			const of = await workspace();
			return of === null
				? input.expressions.map(() => ({
						ok: false as const,
						error: 'Workspace type setup is unavailable.'
					}))
				: answered(checker.describe(of, input), signal);
		}
	};
};
