// An inline script before it runs: its input blocks lifted out and, where the host has a type checker, its types checked
// against the SDK's own. A refused script never runs: it answers the compiler's diagnostics as they are.
import { isJsonList, isJsonObject } from '@norbital-ai/store';
import {
	Port,
	type PortFailure,
	type ScriptDiagnostic,
	type TypingPort
} from '@norbital-ai/host-api';
import { Effect } from 'effect';
import type { Json } from '../../decl/values.ts';
import {
	explainInputBlockCollision,
	type InputBlockError,
	type ParsedInputBlocks,
	parseInputBlocks
} from './code-mode-input-blocks.ts';
import { given } from './json.ts';

/** What an inline script is type-checked against. */
export type ScriptTypes = {
	/** The actor's own names, `ctx` and `tools` over `@norbital-ai/fuselage` (`buildCodeModeScopeDts`). */
	readonly scopeDts?: string | undefined;
	/** The host's TypeScript. */
	readonly typeService?: TypingPort | undefined;
};
type Blocks = Extract<ParsedInputBlocks, { readonly ok: true }>;
/** A script that may run: its JavaScript, and its input blocks. */
export type CheckedScript = { readonly js: string; readonly blocks: Blocks };

const unparsed = ({ line, column, message }: InputBlockError): Json => ({
	error: message,
	diagnostics: [{ code: 'code-mode/input-block', severity: 'error', line, column, message }]
});
/** A syntax error may come from an input block that ended early. */
const isSyntax = ({ code }: ScriptDiagnostic) => code.startsWith('TS1');
/** As much of a refused line as is shown, about the place the compiler names. */
const SOURCE = { before: 60, after: 100 } as const;
/** The code a diagnostic is about: its line, a long one from just before the place. */
const sourceAt = (code: string, { line, column }: ScriptDiagnostic): string => {
	const text = code.split('\n')[line - 1] ?? '',
		from =
			text.length <= SOURCE.before + SOURCE.after ? 0 : Math.max(0, column - 1 - SOURCE.before);
	return text.slice(from, from + SOURCE.before + SOURCE.after).trim();
};
const refusal = (found: readonly ScriptDiagnostic[], blocks: Blocks): Json => {
	const said = `TypeScript found ${found.length} ${found.length === 1 ? 'error' : 'errors'}; the script did not run.`;
	return {
		error: found.some(isSyntax) ? explainInputBlockCollision(blocks, said) : said,
		diagnostics: found.map((one) => ({
			code: one.code,
			line: one.line,
			column: one.column,
			source: sourceAt(blocks.code, one),
			message: one.message
		}))
	};
};

/** The type of one of `values`, as TypeScript would infer it from them: a list's items are one type, its objects' keys together. */
const typeOfValues = (values: readonly Json[]): string => {
	const lists = values.filter(isJsonList),
		objects = values.filter(isJsonObject),
		plain = values.filter((value) => !isJsonList(value) && !isJsonObject(value));
	const types: string[] = plain.map((value) => (value === null ? 'null' : typeof value));
	if (lists.length > 0) types.push(`readonly (${typeOfValues(lists.flat())})[]`);
	if (objects.length > 0) {
		const byKey = new Map<string, Json[]>();
		for (const object of objects)
			for (const [key, value] of Object.entries(object)) {
				const seen = byKey.get(key);
				if (seen === undefined) byKey.set(key, [value]);
				else seen.push(value);
			}
		const members = [...byKey].map(
			([key, seen]) =>
				`readonly ${JSON.stringify(key)}${seen.length < objects.length ? '?' : ''}: ${typeOfValues(seen)}`
		);
		types.push(`{ ${members.join('; ')} }`);
	}
	return [...new Set(types)].join(' | ') || 'never';
};

/** The script `code` as it may run on `input`, or the answer that refuses it. */
export const checkScript = Effect.fnUntraced(function* (
	code: string,
	input: Json,
	{ scopeDts = '', typeService }: ScriptTypes
): Effect.fn.Return<CheckedScript | { readonly refused: Json }, PortFailure> {
	const blocks = parseInputBlocks(code);
	if (!blocks.ok) return { refused: unparsed(blocks.error) };
	if (typeService === undefined) return { js: blocks.code, blocks };
	const inputNames = blocks.inputs && Object.keys(blocks.inputs),
		inputType = input === null ? undefined : `(${typeOfValues([input])})`;
	const checked = yield* Port.attempt('typing', (signal) =>
		typeService.check_script(given({ code: blocks.code, scopeDts, inputNames, inputType }), signal)
	);
	return checked.ok
		? { js: checked.js, blocks }
		: { refused: refusal(checked.diagnostics, blocks) };
});

/** Checks nothing under this actor's declarations, so that the first script finds them read. */
export const warmChecker = (
	typeService: TypingPort | undefined,
	scopeDts: string
): Effect.Effect<void, PortFailure> =>
	typeService === undefined
		? Effect.void
		: Port.attempt('typing', (signal) =>
				typeService.check_script({ code: '', scopeDts }, signal)
			).pipe(Effect.asVoid);
