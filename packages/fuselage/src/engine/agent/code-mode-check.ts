// An inline script before it runs: its input blocks lifted out and, where the host has a type checker, its types
// checked. A refused script never runs: it answers its diagnostics in the model's terms.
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
import { type CallTypes, sayWhatFits } from './code-mode-takes.ts';
import { given } from './json.ts';

/** What an inline script is type-checked against, and what a refusal of it points the model to. */
export type ScriptTypes = {
	/** Minimal actor-scoped `.d.ts` declaring `CodeModeTools` over `@norbital-ai/fuselage`. */
	readonly scopeDts?: string | undefined;
	/** Manifest-derived `.norbital/names.ts` fallback when a synthetic/legacy workspace has none on disk. */
	readonly fallbackNames?: string | undefined;
	/** The type one call takes under `scopeDts`, so that a refusal can say what fits where a value does not. */
	readonly inputOf?: CallTypes['inputOf'] | undefined;
	readonly layerOf?: CallTypes['layerOf'] | undefined;
	/** Each workspace name's card (`modelCard`), attached to a type error at a call that uses the name. */
	readonly cardOf?: ((name: string) => string | undefined) | undefined;
	/** Whether a tool is called directly in the turn, never as `tools.<name>` in a script. */
	readonly direct?: ((name: string) => boolean) | undefined;
	/** The host's unified TypeScript 7 typing port for Code Mode script checking. */
	readonly typeService?: TypingPort | undefined;
	readonly canSaveModule?: boolean;
};
type Blocks = Extract<ParsedInputBlocks, { readonly ok: true }>;
/** A script that may run: its JavaScript and what the checker said of it. */
export type CheckedScript = {
	readonly js: string;
	readonly blocks: Blocks;
	readonly warnings: readonly ScriptDiagnostic[];
};

const unparsed = ({ line, column, message }: InputBlockError): Json => ({
	error: message,
	diagnostics: [{ code: 'code-mode/input-block', severity: 'error', line, column, message }]
});
/** A type error at `tools.<direct tool>`, or at its bare name, says where that tool is called: in the turn, as its own tool call. */
const directCall = (message: string, direct: ScriptTypes['direct']): string => {
	if (direct?.('workspace_read') === true && message.endsWith("required in type 'CodeModeReadFileById'."))
		return 'read_file opens a file of this conversation or a record by its id. workspace_read, its own tool call and not a script tool, reads a source file by path.';
	const name =
		/^(?:Cannot find name|Property) '([^']+)'(?:\.| does not exist on type '(?:CodeModeTools|SdkTools<|Pick<))/.exec(
			message
		)?.[1];
	return name !== undefined && direct?.(name) === true
		? `'${name}' is not a script tool: call it directly, as its own tool call in this step.`
		: message;
};
/** A syntax error may come from an input block that ended early. */
const isSyntax = ({ code }: ScriptDiagnostic) => code.startsWith('TS1');
const IMPORTS: ReadonlySet<string> = new Set(['TS1232', 'TS2307', 'code-mode/no-dynamic-import']);
const SAVE_MODULE =
	'Inline code cannot import. Return { files: [{ name: "main.ts", text: source }] } with imports and export default input => value. Then run_js with file set to its id, omit code. Only listed packages and supplied .ts files work.';
const refusal = (found: readonly ScriptDiagnostic[], blocks: Blocks, types: ScriptTypes): Json => {
	const explained = (syntax: boolean, message: string) =>
		syntax ? explainInputBlockCollision(blocks, message) : message;
	const error =
		types.canSaveModule === true && found.some(({ code }) => IMPORTS.has(code))
			? SAVE_MODULE
			: `Static analysis failed (${found.length} issue${found.length === 1 ? '' : 's'}); script was not executed.`;
	// a type error at a `tools.*` call carries the card of every workspace name that call used
	const names = new Set(found.flatMap((d) => (d.severity === 'error' ? (d.names ?? []) : [])));
	const cards = [...names].flatMap((name) => {
		const card = types.cardOf?.(name);
		return card === undefined ? [] : [[name, card] as const];
	});
	return {
		error: explained(found.some(isSyntax), error),
		diagnostics: found.map((d) => ({
			code: d.code,
			severity: d.severity,
			line: d.line,
			column: d.column,
			message: explained(isSyntax(d), directCall(d.message, types.direct))
		})),
		...(cards.length === 0 ? {} : { cards: Object.fromEntries(cards) })
	};
};

/** The script `code` as it may run, or the answer that refuses it. */
export const checkScript = Effect.fnUntraced(function* (
	code: string,
	http: boolean,
	types: ScriptTypes
): Effect.fn.Return<CheckedScript | { readonly refused: Json }, PortFailure> {
	const blocks = parseInputBlocks(code);
	if (!blocks.ok) return { refused: unparsed(blocks.error) };
	const { fallbackNames, inputOf, layerOf, scopeDts = '', typeService } = types;
	if (typeService === undefined) return { js: blocks.code, blocks, warnings: [] };
	const inputNames = blocks.inputs && Object.keys(blocks.inputs);
	const checked = yield* Port.attempt('typing', (signal) =>
		typeService.check_script(
			given({ code: blocks.code, scopeDts, http, inputNames, fallbackNames }),
			signal
		)
	);
	if (checked.ok) return { js: checked.js, blocks, warnings: checked.warnings };
	const found =
		inputOf === undefined || layerOf === undefined
			? checked.diagnostics
			: yield* sayWhatFits(
					checked.diagnostics,
					typeService,
					given({ scopeDts, fallbackNames, inputOf, layerOf })
				);
	return { refused: refusal(found, blocks, types) };
});

/** Checks nothing under this actor's declarations, so that the first script finds them read. */
export const warmChecker = (
	typeService: TypingPort | undefined,
	{ scopeDts, fallbackNames }: { readonly scopeDts: string; readonly fallbackNames: string }
): Effect.Effect<void, PortFailure> =>
	typeService === undefined
		? Effect.void
		: Port.attempt('typing', (signal) =>
				typeService.check_script({ code: '', scopeDts, http: false, fallbackNames }, signal)
			).pipe(Effect.asVoid);
