// What the type checker says of a workspace's records before a script is written: a row of a query and what a write takes,
// spelled out by the types that script is then checked against. Nothing here words a shape, so none differs from the check.
import { Port, type PortFailure, type TypingPort } from '@norbital-ai/host-api';
import { Effect } from 'effect';
import { rowType, type CallInput } from '../code-mode-scope.ts';

/** What the catalogue declares beside models: each automation's call on one line, and the type of one call's input. */
export type Declarations = {
	readonly signatures: ReadonlyMap<string, string>;
	/** The declarations a script is checked under. */
	readonly scopeDts: string;
	/** `callInput` for this caller. */
	readonly inputOf: (path: string) => CallInput | undefined;
};

/** Each of these types as the checker writes it out, by its name here; one it has nothing for is left out. */
export const typeTexts = Effect.fnUntraced(function* (
	typing: TypingPort,
	{ scopeDts }: Declarations,
	types: readonly (readonly [name: string, type: string])[]
): Effect.fn.Return<ReadonlyMap<string, string>, PortFailure> {
	if (types.length === 0) return new Map<string, string>();
	const described = yield* Port.attempt('typing', (signal) =>
		typing.describe_types({ preamble: scopeDts, expressions: types.map(([, type]) => type) }, signal)
	);
	return new Map(
		types.flatMap(([name], at) => {
			const one = described[at];
			return one?.ok === true && one.type !== 'never' ? [[name, one.type] as const] : [];
		})
	);
});

/** A model with the queries and writes to spell out. */
export type Shown = {
	readonly model: string;
	readonly queries: readonly string[];
	readonly writes: readonly string[];
};
/** Rows by `<model>.<query>` and writes, as a script calls them, by `ctx.<verb>.<model>`. */
export type Shapes = ReadonlyMap<string, string>;
export const rowKey = (model: string, query: string) => `${model}.${query}`,
	writeKey = (model: string, verb: string) => `ctx.${verb}.${model}`;

/** The shapes of `shown`; none on a host without a type checker, or where it fails (the answer stands without them). */
export const shapesOf = Effect.fnUntraced(function* (
	typing: TypingPort | undefined,
	declared: Declarations,
	shown: readonly Shown[]
): Effect.fn.Return<Shapes> {
	if (typing === undefined) return new Map<string, string>();
	const calls = shown.flatMap(({ model, writes }) =>
		writes.flatMap((verb) => {
			const path = writeKey(model, verb),
				input = declared.inputOf(path);
			return input === undefined ? [] : [{ path, ...input }];
		})
	);
	const texts = yield* typeTexts(typing, declared, [
		...shown.flatMap(({ model, queries }) =>
			queries.map((query) => [rowKey(model, query), rowType(model, query)] as const)
		),
		...calls.map(({ path, type }) => [path, type] as const)
	]).pipe(
		Effect.tapError(Effect.logWarning),
		Effect.orElseSucceed((): Shapes => new Map())
	);
	const callOf = new Map(calls.map(({ path, call }) => [path, call]));
	return new Map([...texts].map(([name, text]) => [name, callOf.get(name)?.(text) ?? text]));
});
