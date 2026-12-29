/// <reference types="node" />
// The part of `ctx` no workspace's models change, as Norbius's reference declares it, read off the type its scripts are
// checked against (`ScriptCtx` of `src/decl/code-mode.ts`): `node scripts/tool-signatures.ts`
// writes `src/engine/agent/tools.generated.ts`. A type that changes says so in the prompt with the next build; nothing here
// words a shape by hand.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import ts from 'typescript';

const path = (relative: string) => fileURLToPath(new URL(`../src/${relative}`, import.meta.url));
const OUT = path('engine/agent/tools.generated.ts');
const PROBE = path('decl/code-mode.probe.ts'),
	/** The members of `ctx` whose types no workspace's models change, each with the answer whose fields its calls spell again. */
	MEMBERS: { readonly [member: string]: string | null } = {
		runs: 'Run',
		logs: 'LogLine',
		audit: 'AuditLine',
		settings: 'Settings',
		web: null,
		browser: 'BrowserSnapshot',
		signed_in: 'BrowserSnapshot',
		files: null,
		convert: null,
		geo: null
	},
	/** What `ctx` answers that no workspace's models change, by the name the reference gives it. */
	ANSWERS = {
		Approval: 'ApprovalView',
		Revision: 'Decl.Revision',
		Run: 'RunView',
		LogLine: 'Client.LogLine',
		AuditLine: 'Client.AuditLine',
		Settings: 'Client.SettingsNow',
		BrowserSnapshot: 'Host.BrowserSnapshot'
	} as const,
	/** What a field may be is said out of so few choices; past them, and for what is inside a field, its name. */
	FEW = 13,
	/** What is inside a field is said by its keys, up to so many. */
	KEYS = 4,
	/** An input longer than this is said by its keys: every turn pays for the reference, and `describe_workspace` answers it whole. */
	LONG = 250,
	/** The types said by a name: those of `ANSWERS`, and a stored file's. */
	NAMED = new Map<string, string>([
		...Object.entries(ANSWERS).map(
			([name, type]) => [type.split('.').at(-1) ?? type, name] as const
		),
		['FileRef', 'FileRef'],
		['CodeModeFileRef', 'FileRef'],
		['FileText', 'FileRef'],
		['AuditDetail', 'AuditLine & { payload: Json }']
	]),
	AUTOMATION = 'any_automation',
	probe = `import type { ScriptCtx } from './code-mode.ts';
import type * as Host from '@norbital-ai/host-api';
import type { RunView } from '../engine/runs/rows.ts';
import type { ApprovalView } from '../protocol/approval-view.ts';
import type * as Decl from './ctx.ts';
import type { Json } from './values.ts';
import type * as Client from './workspace-client.ts';
// (a workspace's one automation, so that what names an automation is said)
declare module './names.ts' { interface Names { automations: { ${AUTOMATION}: { spec: { description: ''; input: {}; policies: readonly [] } } } } }
export type client = Pick<ScriptCtx, ${Object.keys(MEMBERS)
		.map((name) => `'${name}'`)
		.join(' | ')}>;
${Object.entries(ANSWERS)
	.map(([name, type]) => `export type ${name} = ${type};`)
	.join('\n')}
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
	const alias = source.statements
		.filter(ts.isTypeAliasDeclaration)
		.find((one) => one.name.text === name);
	if (alias === undefined) throw new Error(`No ${name}`);
	const type = checker.getTypeAtLocation(alias.name);
	if (type.flags & ts.TypeFlags.Any) throw new Error(`${name} is not found`);
	return type;
};
const FLAGS =
	ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType;
/** What a value may be left without: said by `?`, never as an arm. */
const present = (type: ts.Type): readonly ts.Type[] =>
	(type.isUnion() ? type.types : [type]).filter((arm) => !(arm.flags & ts.TypeFlags.Undefined));
const plain = (type: ts.Type): string =>
	checker.typeToString(type, undefined, FLAGS).replaceAll("'", '"');

/** An id written out (`IdLiteral`), which says no more than `Id`. */
const ID_TEXT = '`${string}-${string}-${string}-${string}-${string}`';
const jsonType = typeOf('json'),
	JSON_ARMS = jsonType.isUnion() ? jsonType.types : [];
/** `{ kind, id }` of a field that holds one small object or a list of them, `| null` with it; undefined for any other. */
const inside = (type: ts.Type): string | undefined => {
	const arms = present(type).filter((arm) => !(arm.flags & ts.TypeFlags.Null)),
		[one, more] = arms;
	if (one === undefined || more !== undefined || !(one.flags & ts.TypeFlags.Object))
		return undefined;
	if (checker.isArrayType(one)) {
		const item = checker.getIndexTypeOfType(one, ts.IndexKind.Number),
			of = item === undefined ? undefined : inside(item);
		return of === undefined ? undefined : `${of}[]`;
	}
	const keys = checker.getPropertiesOfType(one);
	return keys.length === 0 || keys.length > KEYS || checker.getIndexInfosOfType(one).length > 0
		? undefined
		: `{ ${keys.map(({ name }) => name).join(', ')} }${arms.length < present(type).length ? ' | null' : ''}`;
};
/** A type as one line: aliases opened, members of one type written together, `readonly` and brands left out; an object past `depth` as its keys. */
const written = (type: ts.Type, depth = Infinity, top = false): string => {
	const alias = type.aliasSymbol?.name,
		name = alias === undefined || top ? undefined : NAMED.get(alias);
	if (name !== undefined) return name;
	if (alias === 'Json') return 'Json';
	if (type.isStringLiteral() && type.value === AUTOMATION) return 'AutomationName';
	if (
		alias === 'Id' ||
		alias === 'TextId' ||
		(type.flags & ts.TypeFlags.TemplateLiteral && plain(type) === ID_TEXT)
	)
		return 'Id';
	const arms = present(type);
	// (beside `undefined` the alias is lost)
	if (JSON_ARMS.every((arm) => arms.includes(arm))) return 'Json';
	// (the kinds of one thing, where only keys are said or all have the same: the keys they share)
	const key_sets = arms.every(
			(arm) =>
				(arm.isIntersection() ? arm.types : [arm]).every(
					(part) => (part.flags & ts.TypeFlags.Object) !== 0
				) && !checker.isArrayType(arm)
		)
			? new Set(
					arms.map((arm) =>
						checker
							.getPropertiesOfType(arm)
							.map(({ name }) => name)
							.toSorted()
							.join(' ')
					)
				)
			: undefined,
		kinds_of_one = key_sets !== undefined && (depth < 1 || key_sets.size === 1);
	if (arms.length > 1 && !kinds_of_one) {
		const said = new Set(arms.map((arm) => written(arm, depth)));
		if (said.delete('true') && said.delete('false')) said.add('boolean');
		// (arms alike but for what one field says are one arm: `{ to: "docx" | "odt"; name: string }`)
		const alike = Map.groupBy(said, (arm) => arm.replace(/^\{ (\w+): "[^"]*"/, '{ $1'));
		return [...alike.values()]
			.map(([one = '', ...more]) => {
				const values = [one, ...more].map((arm) => /^\{ \w+: ("[^"]*")/.exec(arm)?.[1] ?? '');
				return more.length === 0 ? one : one.replace(/"[^"]*"/, values.join(' | '));
			})
			.join(' | ');
	}
	const [first] = arms,
		one = arms.length > 1 ? checker.getNonNullableType(type) : first;
	if (one === undefined) return '';
	if (one !== type) return written(one, depth, top);
	if (checker.isArrayType(one)) {
		const item = checker.getIndexTypeOfType(one, ts.IndexKind.Number),
			of = item === undefined ? 'Json' : written(item, depth);
		return / [|&] /.test(of.replaceAll(/\{.*\}/g, '')) || / \| \{/.test(of)
			? `(${of})[]`
			: `${of}[]`;
	}
	const properties =
		one.isUnionOrIntersection() || one.flags & ts.TypeFlags.Object
			? checker.getPropertiesOfType(one)
			: [];
	if (one.symbol?.name === 'Uint8Array') return 'Uint8Array';
	// (a branded text is itself; beside its own keys, what else a value may hold is not said)
	const branded =
		one.isIntersection() && one.types.some((part) => (part.flags & ts.TypeFlags.StringLike) !== 0);
	if (branded || !properties.some(({ name }) => !name.startsWith('__@')))
		return plain(one).replaceAll('readonly ', '');
	const said = properties.flatMap((property) => {
		// a brand is no key of a value
		if (property.name.startsWith('__@')) return [];
		const of = checker.getTypeOfSymbol(property),
			keys = depth < 1 ? inside(of) : undefined,
			text = keys ?? written(of, depth - 1);
		return text === '' || text === 'never'
			? []
			: [
					[
						`${property.name}${property.flags & ts.SymbolFlags.Optional ? '?' : ''}`,
						text,
						keys !== undefined
					] as const
				];
	});
	if (depth < 1) {
		// what a value may be out of a few stays said
		const few = (text: string) => /^("|\w+\[")/.test(text) && text.split(' | ').length <= FEW,
			[bare = [], chosen = []] = [false, true].map((so) =>
				said.filter(([, text, keys]) => (keys || few(text)) === so)
			);
		return `{ ${[...chosen.map(([name, text]) => `${name}: ${text}`), bare.map(([name]) => name).join(', ')].filter((part) => part !== '').join('; ')} }`;
	}
	const kinds = Map.groupBy(said, ([, text]) => text);
	return `{ ${[...kinds].map(([text, of]) => `${of.map(([name]) => name).join(', ')}: ${text}`).join('; ')} }`;
};
const isReference = (type: ts.Type): type is ts.TypeReference => 'target' in type;
const isTuple = (type: ts.Type): type is ts.TupleTypeReference => checker.isTupleType(type);
/** What a call answers: the value a script awaits. */
const awaited = (type: ts.Type): string => {
	// (what a page runs as an Effect a script awaits)
	const [effect] =
			['Effect', 'Eff'].includes(type.symbol?.name) && isReference(type)
				? checker.getTypeArguments(type)
				: [],
		answered = effect ?? checker.getAwaitedType(type);
	return `Promise<${answered === undefined ? 'void' : written(answered)}>`;
};

/** `answer`, with the choices an input's own field already spells said by that field. */
const givenBack = (input: ts.Type, answer: string): string =>
	present(input)
		.flatMap((arm) => (present(input).length === 1 ? checker.getPropertiesOfType(arm) : []))
		.reduce((text, field) => {
			const choices = written(checker.getTypeOfSymbol(field)),
				named = `typeof input.${field.name}`;
			return choices.startsWith('"') && choices.length > named.length
				? text.replaceAll(choices, named)
				: text;
		}, answer);

/** The calls of one member: each parameter by its name, and what it answers. */
const callsOf = (symbol: ts.Symbol) =>
	checker
		.getTypeOfSymbol(symbol)
		.getCallSignatures()
		.map((call) => {
			const answer = awaited(call.getReturnType()),
				parameters = call.parameters.flatMap((input) => {
					const type = checker.getTypeOfSymbol(input),
						declared = input.valueDeclaration;
					// (`...args: [source: A, options: B]` by its labels)
					if (isTuple(type)) {
						const { elementFlags, labeledElementDeclarations: labels } = type.target;
						return checker.getTypeArguments(type).map((of, at) => ({
							name: labels?.[at]?.name.getText() ?? `${input.name}${at}`,
							optional: ((elementFlags[at] ?? 0) & ts.ElementFlags.Optional) !== 0,
							type: written(of),
							keys: written(of, 0)
						}));
					}
					return [
						{
							name: input.name,
							optional:
								declared !== undefined &&
								ts.isParameter(declared) &&
								checker.isOptionalParameter(declared),
							type: written(type),
							keys: written(type, 0)
						}
					];
				}),
				[only] = call.parameters;
			return {
				parameters,
				answer:
					call.parameters.length === 1 && only !== undefined
						? givenBack(checker.getTypeOfSymbol(only), answer)
						: answer
			};
		});
const answers: { readonly [name: string]: string } = Object.fromEntries(
	Object.keys(ANSWERS).map((name) => [name, written(typeOf(name), 0, true)])
);
/** `text` with the choices and parts that a field of `answer` spells already said by that field. */
const byField = (answer: string | null, text: string): string =>
	answer === null
		? text
		: checker.getPropertiesOfType(typeOf(answer)).reduce(
				(said, field) => {
					const spelled = written(checker.getTypeOfSymbol(field)),
						named = `${answer}["${field.name}"]`;
					return spelled.length > named.length && /^[{"]/.test(spelled)
						? said.replaceAll(spelled, named)
						: said;
				},
				text.replaceAll(`<${written(typeOf(answer), Infinity, true)}>`, `<${answer}>`)
			);
/** `history`, `audit.list`, …: a member called by itself, and those of one that holds others. */
const client = Object.fromEntries(
	checker.getPropertiesOfType(typeOf('client')).flatMap((member) => {
		const own = callsOf(member),
			held = checker.getPropertiesOfType(checker.getTypeOfSymbol(member)).flatMap((one) => {
				const calls = callsOf(one);
				return calls.length === 0 ? [] : [[`${member.name}.${one.name}`, calls] as const];
			});
		const answer = MEMBERS[member.name] ?? null;
		return [...(own.length === 0 ? [] : [[member.name, own] as const]), ...held].map(
			([name, calls]) => [
				name,
				calls.map((call) => ({
					parameters: call.parameters.map(({ keys, ...one }) => {
						const type = byField(answer, one.type);
						return {
							...one,
							type,
							...(type.length > LONG && keys.length < type.length
								? { keys: byField(answer, keys) }
								: {})
						};
					}),
					answer: byField(answer, call.answer)
				}))
			]
		);
	})
);
/** The source's own `Instant` and `PlainDate`, as one line a script starts with: it imports nothing. */
const ENTRY = '\0values',
	bundle = await rolldown({
		input: ENTRY,
		plugins: [
			{
				name: 'values',
				resolveId: (id) => (id === ENTRY ? id : undefined),
				load: (id) =>
					id === ENTRY
						? `export { Instant, PlainDate } from ${JSON.stringify(path('../../store/src/values.ts'))}`
						: undefined
			}
		],
		external: ['effect'],
		treeshake: { moduleSideEffects: false }
	});
const [chunk] = (await bundle.generate({ format: 'iife', name: 'values', minify: true })).output;
await bundle.close();
const values = chunk.code.trim().replace(/^var values=/, 'const { Instant, PlainDate } = ');
if (/[\n]|effect/.test(values) || !values.startsWith('const {'))
	throw new Error(`Instant and PlainDate are no longer one line of their own: ${values}`);
const text = `// Generated from src/decl/code-mode.ts by scripts/tool-signatures.ts. Do not edit.
/** One way to call a member of \`ctx\`: what it takes and what it answers. */
export type ToolCall = {
	readonly parameters: readonly { readonly name: string; readonly optional: boolean; readonly type: string; readonly keys?: string }[];
	readonly answer: string;
};
/** The calls of \`ctx\` that no workspace's models change, by the member's path. */
export const CLIENT_MEMBERS: { readonly [member: string]: readonly ToolCall[] } = ${JSON.stringify(client, null, '\t')};
/** What \`ctx\` answers that no workspace's models change. */
export const CLIENT_ANSWERS = ${JSON.stringify(answers, null, '\t')} as const;
/** The source's own \`Instant\` and \`PlainDate\`, for a script, which imports nothing. */
export const VALUES = ${JSON.stringify(values)};
`;
if (!existsSync(OUT) || readFileSync(OUT, 'utf8') !== text) writeFileSync(OUT, text);
