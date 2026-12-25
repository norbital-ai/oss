// The step's table of bound tools: which are offered, how a call of one runs, and how it reads in the panel.
import { Effect, Result, Schema } from 'effect';
import { ToolAnswer } from '../ai.ts';
import { hiddenEditToolsForModel } from '../model-policy.ts';
import { offers } from './definitions.ts';
import { decodeView, err, guard } from './helpers.ts';
import {
	CLOSED,
	type AddTool,
	type AgentTool,
	type Catalogue,
	type ToolContext,
	type ToolMeta
} from './types.ts';

/**
 * A call's life. The table offers a tool, and `begin` admits a call of it: `Refused` with nothing run (no such tool here,
 * a stopped turn, input that does not decode), else `Running`. `finish` reads what its handler answered: `Held` with
 * nothing done until the person answers its card, which `confirm.ts` begins again under that one approval, or `Settled`.
 * Work a settled call left running is a job, whose states are `jobs.ts`'s.
 */
type Refused = { readonly _tag: 'Refused'; readonly reason: string };
type Running = { readonly _tag: 'Running'; readonly work: Effect.Effect<ToolAnswer> };
type Ended =
	| Refused
	| { readonly _tag: 'Held'; readonly answer: ToolAnswer }
	| { readonly _tag: 'Settled'; readonly answer: ToolAnswer };

type Bound = {
	readonly tool: AgentTool;
	readonly from: 'workspace' | 'mcp';
	readonly view: ToolMeta['view'];
	readonly admit: (input: unknown, callId: string) => Effect.Effect<Running, Error>;
};

const refused = (error: { readonly message: string }): Refused => ({
	_tag: 'Refused',
	reason: error.message
});
const encodeAnswer = Schema.encodeUnknownEffect(ToolAnswer);

export type ToolTable = ReturnType<typeof toolTable>;

export const toolTable = (x: ToolContext) => {
	const bound = new Map<string, Bound>();
	const has = { source: (x.draft ?? x.workspace) !== undefined, delegation: x.delegation };
	const hidden = hiddenEditToolsForModel(x.model);

	const add: AddTool = (definition, handler, { view, mcp, ...studio } = {}) => {
		const { name, description, input, output, caller, behavior } = definition;
		if (!offers(definition, x.audience, x.child, has) || hidden.has(name)) return;
		if ((caller === 'script' || caller === 'client') && x.engine.guest === undefined) return;
		bound.set(name, {
			tool: {
				name,
				description,
				input,
				...(output === undefined ? {} : { output }),
				caller,
				behavior,
				...studio
			},
			from: mcp === true ? 'mcp' : 'workspace',
			view,
			admit: (given, callId) =>
				definition.decode(given, { ...CLOSED, errors: 'all' }).pipe(
					Effect.mapError(
						(error) => new Error(`Invalid parameters for tool '${name}': ${error.message}`)
					),
					Effect.tap((decoded) => Effect.annotateCurrentSpan({ tool: name, parameters: decoded })),
					Effect.map((decoded): Running => ({
						_tag: 'Running',
						work: guard(Effect.gen(() => handler(decoded, callId)))
					}))
				)
		});
	};

	/** The tools of the workspace and its host, or of its MCP servers, in the order they were bound: `ctx` runs the rest. */
	const tools = (from: Bound['from']): readonly AgentTool[] =>
		[...bound.values()]
			.filter((one) => one.from === from && one.tool.caller !== 'client')
			.map(({ tool }) => tool);

	const begin = (
		name: string,
		input: unknown,
		callId: string
	): Effect.Effect<Refused | Running> => {
		const offered = bound.get(name);
		if (offered === undefined) {
			const names =
				tools('workspace')
					.map((tool) => tool.name)
					.join(', ') || 'none';
			return Effect.succeed(
				refused({
					message: `Tool '${name}' is not available in this step. Available tools: ${names}`
				})
			);
		}
		return Effect.andThen(x.beforeCall ?? Effect.void, () => offered.admit(input, callId)).pipe(
			Effect.catch((error) => Effect.succeed(refused(error)))
		);
	};
	const finish = (name: string, call: Refused | Running): Effect.Effect<Ended> =>
		call._tag === 'Refused'
			? Effect.succeed(call)
			: call.work.pipe(
					Effect.tap((answer) =>
						Effect.mapError(
							encodeAnswer(answer),
							(error) => new Error(`Failed to encode result for tool '${name}': ${error.message}`)
						)
					),
					Effect.map((answer): Ended => ({
						_tag: 'confirm' in answer ? 'Held' : 'Settled',
						answer
					})),
					Effect.catch((error) => Effect.succeed(refused(error)))
				);
	const run: Catalogue['run'] = (name, input, callId) =>
		begin(name, input, callId).pipe(
			Effect.flatMap((call) => finish(name, call)),
			Effect.map((ended) => (ended._tag === 'Refused' ? err(ended.reason) : ended.answer))
		);

	const presentation: Catalogue['presentation'] = (name, input) => {
		const offered = bound.get(name),
			view = offered?.view,
			studio = offered?.tool.studio;
		const shown =
			view === undefined
				? undefined
				: Result.getOrUndefined(
						Result.try(() => view(input ?? {})).pipe(Result.flatMap(decodeView))
					);
		return {
			name,
			input: input === undefined ? {} : input,
			...(studio === undefined ? {} : { studio }),
			...(shown === undefined ? {} : { view: shown }),
			behavior: offered?.tool.behavior ?? {}
		};
	};

	return {
		add,
		tools,
		run,
		presentation,
		get: (name: string): AgentTool | undefined => bound.get(name)?.tool
	};
};
