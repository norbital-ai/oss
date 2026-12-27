/// <reference types="node" />
// What is asked for a script of Norbius's: the small project it is checked in, and what the compiler's answer says of it.
// Its project holds the declarations of its workspace's Fuselage, the names its author may use and the script itself, never
// the workspace's source. A script is checked before it runs and is never run here.
import { transformSync } from 'rolldown/experimental';
import {
	NAMES_INDEX,
	type DescribedType,
	type ScriptCheckInput,
	type ScriptCheckResult,
	type ScriptDiagnostic,
	type TypeDescribeInput
} from '../../typing.ts';
import { ROOT } from './process.ts';
import { aliases, type Language } from './view.ts';

export const PROBE = '.norbital/lang-probe.ts';
const FILE_TYPES = '.norbital/fuselage.d.ts';
const SCOPE = '.norbital/code-mode-scope.d.ts';
const SCRIPT = '.norbital/code-mode-script.ts';
const PRIVATE = '.norbital/private/';

/** One question's files beside the workspace's types, and what is asked of them. */
export type ScriptQuestion<A> = {
	readonly files: readonly (readonly [string, string])[];
	/** What the project opens from, where it exists; the rest is reached by imports. */
	readonly entries: readonly string[];
	readonly options: Readonly<Record<string, boolean>>;
	readonly answer: (s: Language) => Promise<A>;
	readonly tooMuch: A;
};

export const refusal = (code: string, message: string): ScriptCheckResult => ({
	ok: false,
	diagnostics: [{ code, severity: 'error', line: 1, column: 1, message }]
});
const TOO_MUCH = refusal(
	'code-mode/check-stopped',
	'This script was too much for the type check, which stopped. Write a simpler script: fewer steps, and shorter expressions.'
);

/** Where a check's names stand: in the declarations it is given, narrowed to who asks, or in the workspace's own file. */
const namesIn = (declarations: string) => (/\binterface Names \{/.test(declarations) ? SCOPE : NAMES_INDEX);

/** Text without where packages are kept. */
const placeless = (text: string) => text.replace(/[^\s"'`(]*node_modules\//g, '');

export const modulesQuestion = (
	scopeDts: string,
	modules: readonly (readonly [string, string])[]
): ScriptQuestion<ScriptCheckResult> => ({
	files: [
		[SCOPE, scopeDts],
		...modules.map(([name, text]) => [`${PRIVATE}${name}`, text] as const)
	],
	entries: [SCOPE, ...modules.map(([name]) => `${PRIVATE}${name}`)],
	options: { allowImportingTsExtensions: true, noUncheckedSideEffectImports: true },
	tooMuch: TOO_MUCH,
	answer: async (s) => {
		for (const [name] of modules) {
			const found = (await s.diagnostics([`${ROOT}/${PRIVATE}${name}`])).filter(
				(d) => d.category === 'error'
			);
			if (found.length > 0)
				return {
					ok: false,
					diagnostics: found.slice(0, 8).map((d): ScriptDiagnostic => ({
						code: `TS${d.code}`,
						severity: 'error',
						line: d.line,
						column: d.column,
						message: `${name}:${d.line}:${d.column} ${placeless(d.message).slice(0, 500)}`
					}))
				};
		}
		return { ok: true, js: '', warnings: [] };
	}
});

export const typesQuestion = (input: TypeDescribeInput): ScriptQuestion<readonly DescribedType[]> => ({
	files: [[PROBE, aliases(input.preamble, input.expressions)]],
	entries: namesIn(input.preamble) === NAMES_INDEX ? [NAMES_INDEX, PROBE] : [PROBE],
	options: {},
	tooMuch: input.expressions.map((): DescribedType => ({
		ok: false,
		error:
			'These types were too much for the type check, which stopped. Ask for fewer or simpler types.'
	})),
	answer: async (s) => {
		const file = `${ROOT}/${PROBE}`;
		const errors = (await s.diagnostics([file])).filter((d) => d.category === 'error');
		const out: DescribedType[] = [];
		for (const [index, expression] of input.expressions.entries()) {
			const alias = await s.aliased(file, index);
			const own =
				alias === undefined
					? errors
					: errors.filter((d) => d.line >= alias.from && d.line <= alias.to);
			const found = own.length > 0 ? undefined : await alias?.takes();
			if (found === undefined) {
				const said = own.map((d) => placeless(d.message)).join('; ');
				out.push({ ok: false, error: said || `Could not resolve type '${expression}'.` });
			} else out.push({ ok: true, type: placeless(found.type), docs: found.docs });
		}
		return out;
	}
});

/** The function a script is checked as the body of. */
const SCRIPT_BODY = '__codeModeMain';
/** Past this a message is the compiler spelling a type out. */
const MESSAGE_CHARS = 3000;

/** A script as one function's body: what the compiler says of it, by its own lines, or its JavaScript. */
export const scriptQuestion = (input: ScriptCheckInput): ScriptQuestion<ScriptCheckResult> => {
	const names = (input.inputNames ?? []).map((name) => `readonly ${name}: string;`).join(' '),
		scope =
			names === ''
				? input.scopeDts
				: /(?:^|\n)\s*(?:import|export)\b/.test(input.scopeDts)
					? `${input.scopeDts}\ndeclare global { const inputs: { ${names} }; }\n`
					: `${input.scopeDts}\ndeclare const inputs: { ${names} };\n`,
		wrapped = `async function ${SCRIPT_BODY}(input: CodeModeInput${input.inputType === undefined ? '' : ` & ${input.inputType}`}) {\n${input.code}\n}\n`;
	return {
		files: [
			[SCOPE, scope],
			[SCRIPT, wrapped]
		],
		entries: [...(namesIn(input.scopeDts) === NAMES_INDEX ? [NAMES_INDEX] : []), FILE_TYPES, SCOPE, SCRIPT],
		options: { noErrorTruncation: true },
		tooMuch: TOO_MUCH,
		answer: async (s) => {
			const found = (await s.diagnostics([`${ROOT}/${SCRIPT}`])).filter(
				({ category }) => category === 'error'
			);
			if (found.length === 0) return { ok: true, js: bodyOf(wrapped), warnings: [] };
			const lines = input.code.split('\n').length;
			return {
				ok: false,
				diagnostics: found.map(({ code, line, column, message }) => ({
					code: `TS${code}`,
					severity: 'error',
					// (the wrapper's own first and last lines are none of the script's)
					line: Math.min(Math.max(line - 1, 1), lines),
					column,
					message: placeless(message).slice(0, MESSAGE_CHARS)
				}))
			};
		}
	};
};
/** The JavaScript of a script's body, its types taken out. */
const bodyOf = (wrapped: string): string => {
	const { code } = transformSync('script.ts', wrapped, { lang: 'ts', target: 'es2024' });
	return code.slice(code.indexOf('{') + 1, code.lastIndexOf('}')).trim();
};
