/// <reference types="node" />
// What a question reads of an open project: a hover, a type expression's answer, references, errors and the rest, by the
// workspace's own paths, lines and columns. The compiler reads a component as TypeScript of its own making, and a file's
// `spanMap` leads from there to the component's text and back.
import {
	CompletionItemKind,
	DiagnosticCategory,
	TypeFormatFlags,
	SignatureKind,
	SymbolFlags,
	type Diagnostic,
	type NodeHandle,
	type Project,
	type Symbol as TsSymbol,
	type Type
} from 'tsrs/async';
import {
	SpanMap,
	type Node,
	type SourceFile,
	type SpanMapFeature,
	type SpanMapFidelity
} from 'tsrs/ast';
import {
	isExportAssignment,
	isIdentifier,
	isImportDeclaration,
	isIndexedAccessTypeNode,
	isImportTypeNode,
	isStringLiteralLikeNode,
	isTypeAliasDeclaration,
	isTypeQueryNode,
	isTypeReferenceNode,
	isVariableStatement
} from 'tsrs/ast/is';
import { formatSyntaxKind } from 'tsrs/ast/utils';
import { mapperProgram, NO_COMPONENTS, ROOT, TypingError } from './process.ts';
import type {
	LangCompletion,
	LangDiagnostic,
	LangHover,
	LangOutline,
	LangPosition,
	LangTypeText
} from './questions.ts';
import { structureOf } from './structure.ts';

const LIMIT = { references: 500, members: 200, memberDocs: 300, near: 8 } as const;
const EXPANDED = TypeFormatFlags.NoTruncation | TypeFormatFlags.InTypeAlias;

/** The words a name is made of, in lower case. */
const wordsOf = (name: string): ReadonlySet<string> =>
	new Set(
		(name.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? []).map((word) => word.toLowerCase())
	);

const nameOf = (node: Node): Node =>
	node.forEachChild((c) => (isIdentifier(c) || isStringLiteralLikeNode(c) ? c : undefined)) ?? node;

const outlineName = (s: Node): string | null => {
	if (isVariableStatement(s))
		return (
			s.declarationList.declarations
				.flatMap((d) => (isIdentifier(d.name) ? [d.name.text] : []))
				.join(', ') || null
		);
	if (isExportAssignment(s)) return 'default';
	const name = nameOf(s);
	return isIdentifier(name) ? name.text : null;
};

/** The name whose documentation a type expression's answer carries. */
const documented = (query: Node): Node | undefined =>
	isTypeQueryNode(query)
		? query.exprName
		: isImportTypeNode(query)
			? query.qualifier
			: isTypeReferenceNode(query)
				? query.typeName
				: isIndexedAccessTypeNode(query)
					? query.indexType
					: undefined;

/** Type expressions as the aliases of one file, `__t0` first, for `aliased`. */
export const aliases = (preamble: string, expressions: readonly string[]) =>
	`${preamble}\n${expressions.map((expression, i) => `export type __t${i} = ${expression};`).join('\n')}\n`;

const PACKAGES = '/node_modules/';
/** A path as its workspace has it: a package's under `node_modules`, wherever its folder is. */
export const shown = (path: string) => {
	const at = path.lastIndexOf(PACKAGES);
	return at === -1 ? path.slice(ROOT.length + 1) : path.slice(at + 1);
};
const lineColumn = (text: string, offset: number) => {
	const before = text.slice(0, offset).split('\n');
	return { line: before.length, column: (before.at(-1) ?? '').length + 1 };
};
const CATEGORY = new Map<number, LangDiagnostic['category']>([
	[DiagnosticCategory.Error, 'error'],
	[DiagnosticCategory.Warning, 'warning'],
	[DiagnosticCategory.Suggestion, 'suggestion']
]);
/** Text with the workspace's own paths in place of the compiler's. */
const plain = (text: string) =>
	text.replace(/\/[^\s"'`()]*?\/node_modules\//g, 'node_modules/').replaceAll(`${ROOT}/`, '');
const messageOf = (d: Diagnostic, depth = 0): string =>
	[
		plain(d.text),
		...(d.messageChain ?? []).map((m) => `\n${'  '.repeat(depth + 1)}${messageOf(m, depth + 1)}`)
	].join('');
/** The compiler has no reader of components any more: what it says of them from then on is about nothing. */
const NO_READER = new Set([18069, 18099]);
/** Errors as the workspace's: one in a package is not its own. */
export const located = (found: readonly Diagnostic[]): LangDiagnostic[] =>
	found.flatMap((d) => {
		if (NO_READER.has(d.code))
			throw new TypingError({ reason: 'stopped', message: 'The reader of components stopped.' });
		if (d.fileName?.includes(PACKAGES) === true) return [];
		return [
			{
				path: d.fileName === undefined ? 'tsconfig.json' : shown(d.fileName),
				line: (d.startPosition?.line ?? 0) + 1,
				column: (d.startPosition?.character ?? 0) + 1,
				// a component that does not parse has no number of its own
				code: Math.max(0, d.code),
				category: CATEGORY.get(d.category) ?? 'message',
				message: messageOf(d)
			}
		];
	});

export function language(project: Project) {
	const c = project.checker,
		sources = new Map<string, Promise<SourceFile | undefined>>();
	const source = (path: string) => {
		const asked = sources.get(path) ?? project.program.getSourceFile(path);
		sources.set(path, asked);
		return asked;
	};
	/** A place in what the compiler reads, in the workspace's text; none in what was made around a component. */
	const position = async (
		path: string,
		offset: number,
		made: (fidelity: SpanMapFidelity) => boolean = SpanMap.isNone
	): Promise<LangPosition | undefined> => {
		const file = await source(path);
		if (file?.spanMap === undefined)
			return file === undefined
				? undefined
				: { path: shown(path), ...lineColumn(file.text, offset) };
		const at = file.spanMap.virtualToOriginalPosition(offset);
		return made(at.fidelity)
			? undefined
			: { path: shown(path), ...lineColumn(file.originalText, at.position) };
	};
	/** A workspace's file as the compiler has it. */
	const file = async (path: string) => {
		const at = `${ROOT}/${path}`;
		if ((await source(at)) !== undefined) return at;
		throw new TypingError({
			reason: 'refused',
			message:
				path.endsWith('.svelte') && mapperProgram() === undefined
					? NO_COMPONENTS
					: `${path} is not a file of this workspace`
		});
	};
	/** The other way; `null` where a component has nothing the compiler reads. */
	const placed = async ({ path, line, column }: LangPosition, feature: SpanMapFeature) => {
		const at = await file(path),
			of = await source(at);
		if (of === undefined) return null;
		const lines = of.originalText.split('\n'),
			on = Math.min(Math.max(1, line), lines.length),
			offset =
				lines.slice(0, on - 1).reduce((sum, l) => sum + l.length + 1, 0) +
				Math.min(Math.max(0, column - 1), (lines[on - 1] ?? '').length);
		if (of.spanMap === undefined) return { file: at, offset };
		const [first] = of.spanMap.originalToVirtualPositions(offset, feature);
		return first === undefined ? null : { file: at, offset: first.position };
	};
	/** These files' errors. */
	const diagnostics = async (files: readonly string[]) =>
		located([
			...(await project.program.getSyntacticDiagnostics(files)),
			...(await project.program.getSemanticDiagnostics(files))
		]);
	const declared = async (handle: NodeHandle) => {
		const node = await handle.resolve(project);
		return node === undefined ? undefined : position(handle.path, nameOf(node).getStart());
	};
	const target = async (symbol: TsSymbol) =>
		symbol.flags & SymbolFlags.Alias ? c.getAliasedSymbol(symbol) : symbol;
	const hover = async (file: string, offset: number, flags?: number): Promise<LangHover | null> => {
		const [symbol, found] = await Promise.all([
			c.getSymbolAtPosition(file, offset),
			c.getTypeAtPosition(file, offset)
		]);
		// where nothing has a type (a keyword, a name that does not resolve) the compiler has a placeholder it prints as `any`
		const type = found?.isErrorType() ? undefined : found;
		if (symbol === undefined && type === undefined) return null;
		const of = symbol === undefined ? undefined : await target(symbol);
		const decl = of?.declarations[0];
		const at = decl === undefined ? undefined : await declared(decl);
		const [comment, tags] =
			of === undefined
				? (['', []] as const)
				: await Promise.all([c.getDocumentationCommentOfSymbol(of), c.getJsDocTagsOfSymbol(of)]);
		return {
			...(symbol === undefined ? {} : { name: symbol.name }),
			...(type === undefined ? {} : { type: plain(await c.typeToString(type, undefined, flags)) }),
			docs: [
				comment,
				...tags.map((tag) => `@${tag.name}${tag.text === undefined ? '' : ` ${tag.text}`}`)
			]
				.filter(Boolean)
				.join('\n\n'),
			...(at === undefined ? {} : { at })
		};
	};
	const membersOf = async (file: string, offset: number): Promise<readonly string[]> => {
		const root = await c.getTypeAtPosition(file, offset);
		if (root === undefined) return [];
		const out: string[] = [];
		const text = async (type: Type) =>
			plain(await c.typeToString(type, undefined, TypeFormatFlags.NoTruncation));
		const walk = async (type: Type, parameter?: string) => {
			if (out.length >= LIMIT.members) return;
			if (type.isUnionType() || type.isIntersectionType()) {
				for (const part of (await type.getTypes()) ?? []) await walk(part, parameter);
				return;
			}
			const expands =
				parameter === undefined ||
				(type.isObjectType() && !(await c.isArrayType(type)) && !(await c.isTupleType(type)));
			const properties = expands ? await c.getPropertiesOfType(type) : [];
			if (properties.length > 0) {
				for (const property of properties) {
					const [of, comment] = await Promise.all([
						c.getTypeOfSymbol(property),
						c.getDocumentationCommentOfSymbol(property)
					]);
					const docs = comment?.replace(/\s+/g, ' ').trim().slice(0, LIMIT.memberDocs);
					out.push(
						`${parameter === undefined ? '' : `${parameter}.`}${property.name}${of === undefined ? '' : `: ${await text(of)}`}${docs ? ` // ${docs}` : ''}`
					);
					if (out.length >= LIMIT.members) return;
				}
				return;
			}
			const calls =
				parameter === undefined ? await c.getSignaturesOfType(type, SignatureKind.Call) : [];
			for (const call of calls) {
				const parameters = await call.getParameters();
				for (const [index, named] of parameters.entries()) {
					const of = await c.getTypeOfSymbol(named);
					if (of === undefined) continue;
					if (call.hasRestParameter && index === parameters.length - 1)
						out.push(`...${named.name}: ${await text(of)}`);
					else await walk(of, named.name);
				}
			}
			if (calls.length > 0) return;
			const said = await text(type);
			if (parameter === undefined) out.push(said);
			else if (said !== 'undefined') out.push(`${parameter}: ${said}`);
		};
		await walk(root);
		return [...new Set(out)].slice(0, LIMIT.members);
	};
	/**
	 * The exports sharing a word with a name `lacking` says `file` does not have, nearest first: those of the module its
	 * type names, or for a name of no module those of the one the file imports.
	 */
	const namesNear = async (file: string, lacking: string): Promise<readonly string[]> => {
		const member = /has no exported member '([^']+)'/.exec(lacking)?.[1],
			words = wordsOf(member ?? /Cannot find name '([^']+)'/.exec(lacking)?.[1] ?? '');
		let imported: Node | undefined;
		const find = (node: Node): void => {
			if (imported !== undefined) return;
			if (member === undefined && isImportDeclaration(node)) imported = node.moduleSpecifier;
			else if (member !== undefined && isImportTypeNode(node)) imported = node.argument;
			else node.forEachChild(find);
		};
		(await source(file))?.forEachChild(find);
		const module =
			imported === undefined ? undefined : await c.getSymbolAtPosition(file, imported.getEnd() - 1);
		if (module === undefined) return [];
		const near = (await c.getExportsOfModule(module))
			.map((symbol) => ({
				symbol,
				shared: [...wordsOf(symbol.name)].filter((word) => words.has(word)).length
			}))
			.filter(({ shared }) => shared > 0)
			.sort((a, b) => b.shared - a.shared || a.symbol.name.length - b.symbol.name.length)
			.slice(0, LIMIT.near);
		return Promise.all(
			near.map(async ({ symbol }) =>
				(await target(symbol)).flags & SymbolFlags.Type ? symbol.name : `typeof ${symbol.name}`
			)
		);
	};
	return {
		file,
		placed,
		diagnostics,
		hover,
		namesNear,
		/** Alias `__t<index>` of a file `aliases` wrote: its lines, and what it is; none when another swallowed it. */
		aliased: async (file: string, index: number) => {
			const of = await source(file);
			const alias = of?.statements
				.filter(isTypeAliasDeclaration)
				.find((statement) => statement.name.text === `__t${index}`);
			if (alias === undefined) return undefined;
			const at = alias.name.getStart(of),
				named = documented(alias.type);
			const docs = async () =>
				named === undefined ? '' : ((await hover(file, named.getEnd() - 1))?.docs ?? '');
			const [from, to] = await Promise.all([
				position(file, alias.getStart(of)),
				position(file, alias.getEnd())
			]);
			return {
				from: from?.line ?? 0,
				to: to?.line ?? 0,
				resolve: async (): Promise<LangTypeText | undefined> => {
					const type = (await hover(file, at, EXPANDED))?.type;
					if (type === undefined) return undefined;
					const members = await membersOf(file, at);
					return { type, docs: await docs(), ...(members.length === 0 ? {} : { members }) };
				},
				/** What a literal of it takes. */
				takes: async () => {
					const type = await c.getTypeAtPosition(file, at);
					return type === undefined
						? undefined
						: { type: plain(await structureOf(c, type)), docs: await docs() };
				}
			};
		},
		references: async (file: string, offset: number): Promise<readonly LangPosition[]> => {
			const symbol = await c.getSymbolAtPosition(file, offset);
			const decl = symbol === undefined ? undefined : (await target(symbol)).declarations[0];
			const node = decl === undefined ? undefined : await decl.resolve(project);
			if (node === undefined) return [];
			const name = nameOf(node);
			const entries = await project.languageService.getReferencedSymbolsForNode(
				name,
				name.getStart()
			);
			const out = new Map<string, LangPosition>();
			for (const ref of entries.flatMap((e) => e.references).slice(0, LIMIT.references)) {
				const resolved = await ref.resolve(project);
				const at =
					resolved === undefined ? undefined : await position(ref.path, resolved.getStart());
				if (at !== undefined) out.set(`${at.path}:${at.line}:${at.column}`, at);
			}
			return [...out.values()];
		},
		completions: async (file: string, offset: number): Promise<readonly LangCompletion[]> => {
			const info = await project.languageService
				.getCompletionsAtPosition(file, offset)
				.catch((error: unknown) => {
					if (!String(error).includes('needs auto imports')) throw error;
					throw new TypingError({
						reason: 'refused',
						message:
							"No completions at a bare position: they answer after a dot, inside an import's braces, or in a typed object or string. Use op type for a package's contracts."
					});
				});
			return (info?.entries ?? []).map((e) => ({
				name: e.name,
				...(e.kind === undefined ? {} : { kind: CompletionItemKind[e.kind] }),
				...(e.detail === undefined ? {} : { detail: e.detail })
			}));
		},
		signature: async (file: string, offset: number): Promise<readonly string[]> => {
			const type = await c.getTypeAtPosition(file, offset);
			return type === undefined ||
				(await c.getSignaturesOfType(type, SignatureKind.Call)).length === 0
				? []
				: [plain(await c.typeToString(type, undefined, EXPANDED))];
		},
		outline: async (file: string): Promise<readonly LangOutline[]> => {
			const of = await source(file);
			const out: LangOutline[] = [];
			for (const statement of of?.statements ?? []) {
				const at = await position(
					file,
					statement.getStart(of),
					(fidelity) => !SpanMap.isExact(fidelity)
				);
				if (at !== undefined)
					out.push({
						kind: formatSyntaxKind(statement.kind),
						name: outlineName(statement),
						line: at.line
					});
			}
			return out;
		}
	};
}
export type Language = ReturnType<typeof language>;
