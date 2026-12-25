/// <reference types="node" />
// The native script tools as Norbius's reference declares them, read off `CodeModeTools` (`src/decl/code-mode.ts`), the
// type its scripts are checked against: `node scripts/tool-signatures.ts` writes `src/engine/agent/tools.generated.ts`.
// A tool whose type changes says so in the prompt with the next build; nothing here words a shape by hand.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const path = (relative: string) => fileURLToPath(new URL(`../src/${relative}`, import.meta.url));
const OUT = path('engine/agent/tools.generated.ts');
/** One type for each reach of `settings`, whose input is the only one an actor's rights change. */
const PROBE = path('decl/code-mode.probe.ts'),
	LEVELS = ['own', 'workspace'] as const,
	/** What `ctx` answers that no workspace's models change, by the name the reference gives it. */
	ANSWERS = { Approval: 'ApprovalView', Revision: 'Revision' } as const,
	probe = `import type { CodeModeTools } from './code-mode.ts';
import type { ApprovalView } from '../protocol/approval-view.ts';
import type { Revision } from './ctx.ts';
import type { Json } from './values.ts';
${LEVELS.map((level) => `export type ${level} = CodeModeTools<'${level}', string>;`).join('\n')}
${Object.entries(ANSWERS).map(([name, type]) => `export type ${name} = ${type};`).join('\n')}
export type json = Json;
`;

const options: ts.CompilerOptions = {
	noEmit: true,
	skipLibCheck: true,
	strict: true,
	target: ts.ScriptTarget.ES2024,
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	allowImportingTsExtensions: true,
	allowArbitraryExtensions: true,
	types: []
};
const host = ts.createCompilerHost(options),
	{ getSourceFile, fileExists } = host;
host.fileExists = (file) => file === PROBE || fileExists(file);
host.getSourceFile = (file, target) =>
	file === PROBE ? ts.createSourceFile(file, probe, target) : getSourceFile(file, target);
const program = ts.createProgram([PROBE], options, host),
	checker = program.getTypeChecker(),
	source = program.getSourceFile(PROBE);
if (source === undefined) throw new Error('The tools are declared nowhere');

const typeOf = (name: string): ts.Type => {
	const alias = source.statements.filter(ts.isTypeAliasDeclaration).find((one) => one.name.text === name);
	if (alias === undefined) throw new Error(`No ${name}`);
	const type = checker.getTypeAtLocation(alias.name);
	if (type.flags & ts.TypeFlags.Any) throw new Error(`${name} is not found`);
	return type;
};
const FLAGS = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType;
/** What a value may be left without: said by `?`, never as an arm. */
const present = (type: ts.Type): readonly ts.Type[] =>
	(type.isUnion() ? type.types : [type]).filter((arm) => !(arm.flags & ts.TypeFlags.Undefined));
const plain = (type: ts.Type): string => checker.typeToString(type, undefined, FLAGS).replaceAll("'", '"');

const jsonType = typeOf('json'),
	JSON_ARMS = jsonType.isUnion() ? jsonType.types : [];
/** A type as one line: aliases opened, members of one type written together, `readonly` and brands left out; an object past `depth` as its keys. */
const written = (type: ts.Type, depth = Infinity): string => {
	const alias = type.aliasSymbol?.name;
	if (alias === 'Json') return 'Json';
	if (alias === 'Id') return 'string';
	const arms = present(type);
	// (beside `undefined` the alias is lost)
	if (JSON_ARMS.every((arm) => arms.includes(arm))) return 'Json';
	if (arms.length > 1) {
		const said = new Set(arms.map((arm) => written(arm, depth)));
		if (said.delete('true') && said.delete('false')) said.add('boolean');
		return [...said].join(' | ');
	}
	const [one] = arms;
	if (one === undefined) return '';
	if (one !== type) return written(one, depth);
	if (checker.isArrayType(one)) {
		const item = checker.getIndexTypeOfType(one, ts.IndexKind.Number),
			of = item === undefined ? 'Json' : written(item, depth);
		return / [|&] /.test(of.replaceAll(/\{.*\}/g, '')) || / \| \{/.test(of) ? `(${of})[]` : `${of}[]`;
	}
	const properties = one.isIntersection() || one.flags & ts.TypeFlags.Object ? checker.getPropertiesOfType(one) : [];
	if (properties.length === 0 || checker.getIndexInfosOfType(one).length > 0) return plain(one).replaceAll('readonly ', '');
	const said = properties.flatMap((property) => {
		// a brand is no key of a value
		if (property.name.startsWith('__@')) return [];
		const of = checker.getTypeOfSymbol(property),
			text = written(of, depth - 1);
		return text === '' || text === 'never'
			? []
			: [[`${property.name}${property.flags & ts.SymbolFlags.Optional ? '?' : ''}`, text] as const];
	});
	if (depth < 1) {
		// what a value may be out of a few stays said
		const [bare = [], chosen = []] = [false, true].map((few) => said.filter(([, text]) => text.startsWith('"') === few));
		return `{ ${[...chosen.map(([name, text]) => `${name}: ${text}`), bare.map(([name]) => name).join(', ')].join('; ')} }`;
	}
	const kinds = Map.groupBy(said, ([, text]) => text);
	return `{ ${[...kinds].map(([text, of]) => `${of.map(([name]) => name).join(', ')}: ${text}`).join('; ')} }`;
};
/** What a call answers: the value a script awaits. */
const awaited = (type: ts.Type): string => {
	const answered = checker.getAwaitedType(type);
	return `Promise<${answered === undefined ? 'void' : written(answered)}>`;
};

/** `answer`, with the choices an input's own field already spells said by that field. */
const givenBack = (input: ts.Type, answer: string): string =>
	present(input)
		.flatMap((arm) => (present(input).length === 1 ? checker.getPropertiesOfType(arm) : []))
		.reduce((text, field) => {
			const choices = written(checker.getTypeOfSymbol(field)),
				named = `typeof input.${field.name}`;
			return choices.startsWith('"') && choices.length > named.length ? text.replaceAll(choices, named) : text;
		}, answer);

const signatures = (level: string) =>
	checker.getPropertiesOfType(typeOf(level)).map((tool) => {
		const calls = checker.getTypeOfSymbol(tool).getCallSignatures().map((call) => {
			const [input] = call.parameters,
				answer = awaited(call.getReturnType());
			if (input === undefined) throw new Error(`${tool.name} takes no input`);
			const type = checker.getTypeOfSymbol(input),
				declared = input.valueDeclaration;
			return {
				optional: declared !== undefined && ts.isParameter(declared) && checker.isOptionalParameter(declared),
				input: written(type),
				answer: givenBack(type, answer)
			};
		});
		return [tool.name, calls] as const;
	});
const [own, workspace] = LEVELS.map(signatures),
	settingsOf = (all: typeof own) => all?.find(([name]) => name === 'settings')?.[1] ?? [];
const text = `// Generated from src/decl/code-mode.ts by scripts/tool-signatures.ts. Do not edit.
/** One way to call a tool: what it takes and what it answers. */
export type ToolCall = { readonly optional: boolean; readonly input: string; readonly answer: string };
/** Each native script tool's calls. */
export const TOOL_CALLS: { readonly [tool: string]: readonly ToolCall[] } = ${JSON.stringify(Object.fromEntries((own ?? []).filter(([name]) => name !== 'settings')), null, '\t')};
/** \`settings\` by what the actor may set. */
export const SETTINGS_CALLS: { readonly [reach in 'own' | 'workspace']: readonly ToolCall[] } = ${JSON.stringify({ own: settingsOf(own), workspace: settingsOf(workspace) }, null, '\t')};
/** What \`ctx\` answers of approvals and of a record's past. */
export const CLIENT_ANSWERS = ${JSON.stringify(Object.fromEntries(Object.keys(ANSWERS).map((name) => [name, written(typeOf(name), 0)])), null, '\t')} as const;
`;
if (!existsSync(OUT) || readFileSync(OUT, 'utf8') !== text) writeFileSync(OUT, text);
