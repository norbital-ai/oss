/// <reference types="node" />
// The script type file, made after the package compiles: `node scripts/script-types.ts`. Norbius's scripts need a small
// part of the declarations `@norbital-ai/fuselage` reaches (0.4 MB of 13): this walks the built `.d.ts` files from the
// types a script's scope and the generated names index import, and writes every declaration they reach, as declared,
// to `build/script-types.d.ts`. Each file reached is one ambient `declare module` holding only those statements, so a
// name means there what it means in its own file. The host's script checker reads this one file and no package
// (`makeScriptChecker` in `@norbital-ai/host-api/node`); a release without it is checked on the full declarations.
// Three things are said otherwise, as a script has them: what a page runs as an Effect a script awaits; an id, a day, a
// time or a cursor is the text it is, still none of another model's; and a list a call answers is the script's to change.
// One is said that TypeScript's own library leaves out: `filter(Boolean)` keeps no empty value.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { Effect, Schema } from 'effect';
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';

class ScriptTypesFailed extends Schema.TaggedError<ScriptTypesFailed>()('ScriptTypesFailed', {
	message: Schema.String,
	cause: Schema.Defect()
}) {}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = '@norbital-ai/fuselage';
const manifestName = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ name: Schema.optionalKey(Schema.String) }))
);
/** What a script's scope imports, the types a question of it names, `names.ts`'s verdict and what `fuselage.d.ts` names. */
const roots = () => {
	const text = readFileSync(join(root, 'src/engine/agent/code-mode-scope.ts'), 'utf8');
	return [
		...new Set([
			...[...text.matchAll(/import type \{([^}]+)\} from '@norbital-ai\/fuselage'/g)].flatMap(([, names = '']) =>
				names.split(',').map((name) => name.trim().split(' as ')[0] ?? '')
			),
			...[...text.matchAll(/\$\{SDK\}\.(\w+)/g)].map(([, name = '']) => name),
			// `names.ts` augments it here
			'Names',
			'Check',
			'Verify',
			'FileRef'
		])
	];
};

/** A brand's key, which only the page's own values carry: `readonly [brand]: 'PlainDate'`. */
const BRANDS = /(readonly \[(?:brand|cursor|definition)\]):/g;
/** What a page's client answers with, by its type argument. */
const ANSWERS: ReadonlySet<string> = new Set(['Query', 'PageCall']);
/** `readonly X[]` where a call answers it: the whole answer, the rows of a page (what has a `next`), or a vector to compute with. */
const answered = ({ parent }: ts.TypeOperatorNode, file: ts.SourceFile): boolean =>
	ts.isTypeReferenceNode(parent)
		? ANSWERS.has(parent.typeName.getText(file))
		: ts.isTypeAliasDeclaration(parent)
			? parent.name.text === 'Vector'
			: ts.isPropertySignature(parent) &&
				ts.isTypeLiteralNode(parent.parent) &&
				parent.parent.members.some((member) => member.name?.getText(file) === 'next');
const AWAITED = `declare module "effect/dist/Effect" { interface Effect<out A, out E, out R> extends Promise<A> {} }`;
/** What the standard library refuses of harmless code: the empty values a `Boolean` filter takes out, and one looked up in a list, set or map (it holds none). */
const KEPT = [
	...['Array', 'ReadonlyArray'].map(
		(list) =>
			`interface ${list}<T> { filter<S extends T>(keeps: BooleanConstructor): Exclude<S, null | undefined | false | 0 | "">[]; includes(sought: T | null | undefined): boolean }`
	),
	...['Set', 'ReadonlySet'].map((set) => `interface ${set}<T> { has(sought: T | null | undefined): boolean }`),
	...['Map', 'ReadonlyMap'].map(
		(map) =>
			`interface ${map}<K, V> { has(sought: K | null | undefined): boolean; get(sought: K | null | undefined): V | undefined }`
	)
].join('\n');

/** One reached file: the statements it keeps, the names those import, and what it exports beside its own modifiers. */
type Unit = {
	readonly statements: Set<ts.Statement>;
	readonly imports: Map<string, ts.Symbol>;
	readonly exports: Map<string, ts.Symbol>;
};

export const scriptTypes = (): string => {
	const entry = join(root, 'build/index.d.ts');
	const program = ts.createProgram([entry], {
		noEmit: true,
		skipLibCheck: true,
		strict: true,
		target: ts.ScriptTarget.ES2024,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		allowArbitraryExtensions: true,
		types: []
	});
	const checker = program.getTypeChecker();
	const target = (symbol: ts.Symbol) =>
		symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
	const isModule = (symbol: ts.Symbol) => symbol.declarations?.some(ts.isSourceFile) === true;
	const fileOf = (symbol: ts.Symbol) => {
		const file = symbol.declarations?.[0]?.getSourceFile();
		if (file === undefined) throw new Error(`${symbol.name} is declared nowhere`);
		return file;
	};
	/** `…/effect/dist/Schema.d.ts` → `effect/dist/Schema`: the path a full check prints, from its package on. */
	const ids = new Map<ts.SourceFile, string>();
	const idOf = (file: ts.SourceFile): string => {
		const known = ids.get(file);
		if (known !== undefined) return known;
		for (let dir = dirname(file.fileName); ; dir = dirname(dir)) {
			const text = ts.sys.readFile(join(dir, 'package.json'));
			const name = text === undefined ? undefined : manifestName(text).name;
			if (name !== undefined) {
				const rel = relative(dir, file.fileName).split(sep).join('/');
				const id = `${name}/${rel.replace(/\.d\.ts$/, '')}`;
				ids.set(file, id);
				return id;
			}
			if (dir === dirname(dir)) throw new Error(`${file.fileName} is in no package`);
		}
	};
	/** The name `symbol`'s own file exports it by. */
	const exported = (symbol: ts.Symbol): string => {
		const module = checker.getSymbolAtLocation(fileOf(symbol));
		const by =
			module === undefined
				? undefined
				: checker.getExportsOfModule(module).find((one) => target(one) === symbol);
		if (by === undefined)
			throw new Error(`${symbol.name} is not exported by ${fileOf(symbol).fileName}`);
		if (by !== symbol) unitOf(fileOf(symbol)).exports.set(by.name, symbol);
		return by.name;
	};

	const units = new Map<ts.SourceFile, Unit>();
	const unitOf = (file: ts.SourceFile): Unit => {
		const unit = units.get(file) ?? {
			statements: new Set(),
			imports: new Map(),
			exports: new Map()
		};
		units.set(file, unit);
		return unit;
	};
	const waiting: ts.Statement[] = [];
	const reach = (symbol: ts.Symbol) => {
		const declarations = symbol.declarations ?? [];
		if (declarations.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()))) return;
		for (const declaration of declarations) {
			let at: ts.Node = declaration;
			while (!ts.isSourceFile(at) && !ts.isSourceFile(at.parent)) at = at.parent;
			if (!ts.isStatement(at)) throw new Error(`${symbol.name} is no declaration of a file`);
			const { statements } = unitOf(at.getSourceFile());
			if (statements.has(at)) continue;
			statements.add(at);
			waiting.push(at);
		}
	};
	/** `import('./x').Y`: the file that declares `Y`. */
	const importTyped = (node: ts.ImportTypeNode) => {
		let name = node.qualifier;
		while (name !== undefined && ts.isQualifiedName(name)) name = name.left;
		const symbol = name === undefined ? undefined : checker.getSymbolAtLocation(name);
		if (name === undefined || symbol === undefined || exported(target(symbol)) !== name.text)
			throw new Error(`no declaration for ${node.getText()}`);
		return target(symbol);
	};
	const visit = (node: ts.Node, file: ts.SourceFile): void => {
		if (ts.isImportTypeNode(node)) reach(importTyped(node));
		else if (ts.isIdentifier(node)) {
			const symbol = checker.getSymbolAtLocation(node);
			if (symbol !== undefined) {
				const to = target(symbol);
				if (symbol !== to) {
					const from = fileOf(symbol);
					// an import of this file's, or what a namespace import re-exports (`Schema.Array`)
					if (from === file) unitOf(file).imports.set(symbol.name, to);
					else unitOf(from).exports.set(symbol.name, to);
				}
				if (!isModule(to)) reach(to);
			}
		}
		ts.forEachChild(node, (child) => visit(child, file));
	};

	const index = program.getSourceFile(entry);
	const module = index === undefined ? undefined : checker.getSymbolAtLocation(index);
	if (module === undefined) throw new Error(`${entry} is missing: build the package first`);
	const offered = new Map(
		checker.getExportsOfModule(module).map((symbol) => [symbol.name, symbol])
	);
	const entries = roots().map((name) => {
		const symbol = offered.get(name);
		if (symbol === undefined) throw new Error(`${PACKAGE} exports no ${name}`);
		reach(target(symbol));
		return [name, target(symbol)] as const;
	});
	for (let next = waiting.pop(); next !== undefined; next = waiting.pop())
		visit(next, next.getSourceFile());

	const from = (symbol: ts.Symbol) => JSON.stringify(idOf(fileOf(symbol)));
	const named = (name: string, symbol: ts.Symbol) => {
		const by = exported(symbol);
		return `{ ${by === name ? name : `${by} as ${name}`} } from ${from(symbol)};`;
	};
	/** A statement as declared: its comment, no `declare` (the module is ambient), its import types by module name. */
	const text = (statement: ts.Statement, file: ts.SourceFile) => {
		const start = statement.getStart(file, true);
		const edits: { readonly at: number; readonly end: number; readonly text: string }[] = [];
		if (ts.canHaveModifiers(statement))
			for (const modifier of ts.getModifiers(statement) ?? [])
				if (modifier.kind === ts.SyntaxKind.DeclareKeyword)
					edits.push({ at: modifier.getStart(file), end: modifier.end + 1, text: '' });
		const walk = (node: ts.Node): void => {
			if (ts.isImportTypeNode(node))
				edits.push({
					at: node.argument.getStart(file),
					end: node.argument.end,
					text: from(importTyped(node))
				});
			if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword && answered(node, file))
				edits.push({ at: node.getStart(file), end: node.type.getStart(file), text: '' });
			ts.forEachChild(node, walk);
		};
		walk(statement);
		let out = '',
			at = start;
		for (const edit of edits.sort((a, b) => a.at - b.at)) {
			out += file.text.slice(at, edit.at) + edit.text;
			at = edit.end;
		}
		return (out + file.text.slice(at, statement.end)).replace(BRANDS, '$1?:');
	};
	// in the program's order: the compiler prints a type's parts in the order of their files
	const blocks = program
		.getSourceFiles()
		.flatMap((file) => {
			const unit = units.get(file);
			return unit === undefined ? [] : [[file, unit] as const];
		})
		// `exported` may still add an export while an importer is printed: importers first, exports after
		.map(([file, unit]) => ({
			file,
			unit,
			head: [...unit.imports].map(([name, symbol]) =>
				isModule(symbol)
					? `import type * as ${name} from ${from(symbol)};`
					: `import type ${named(name, symbol)}`
			),
			body: [...unit.statements]
				.sort((a, b) => a.pos - b.pos)
				.map((statement) => text(statement, file))
		}))
		.map(({ file, unit, head, body }) => ({
			id: idOf(file),
			lines: [
				...head,
				...body,
				...[...unit.exports].map(([name, symbol]) =>
					fileOf(symbol) === file
						? `export { ${symbol.name === name ? name : `${symbol.name} as ${name}`} };`
						: `export type ${named(name, symbol)}`
				),
				// only what a file exports is seen outside it
				'export {};'
			]
		}));
	return [
		'// Generated from the built declarations by scripts/script-types.ts: what a script and the names index reach.',
		`declare module ${JSON.stringify(PACKAGE)} {`,
		...entries.map(([name, symbol]) => `export type ${named(name, symbol)}`),
		'}',
		...blocks.flatMap(({ id, lines }) => [`declare module ${JSON.stringify(id)} {`, ...lines, '}']),
		AWAITED,
		KEPT,
		''
	].join('\n');
};

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1])
	NodeRuntime.runMain(
		Effect.try({
			try: () => writeFileSync(join(root, 'build/script-types.d.ts'), scriptTypes()),
			catch: (cause) =>
				new ScriptTypesFailed({
					message: cause instanceof Error ? cause.message : String(cause),
					cause
				})
		})
	);
