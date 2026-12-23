/// <reference types="node" />
// What the checker and the editor read of an open project: a hover, a type expression's answer, references and the rest
// of the editor's questions, over `workspace.ts`'s positions and diagnostics.
import {
	CompletionItemKind,
	NodeBuilderFlags,
	SignatureKind,
	SymbolFlags,
	type NodeHandle,
	type Project,
	type Symbol as TsSymbol,
	type Type
} from '@typescript/native/unstable/async';
import type { Node } from '@typescript/native/unstable/ast';
import {
	isExportAssignment,
	isIdentifier,
	isIndexedAccessTypeNode,
	isImportTypeNode,
	isTypeAliasDeclaration,
	isTypeQueryNode,
	isTypeReferenceNode,
	isVariableStatement
} from '@typescript/native/unstable/ast/is';
import { formatSyntaxKind } from '@typescript/native/unstable/ast/utils';
import { TypingError } from './process.ts';
import { structureOf } from './structure.ts';
import { view, type Held, type LangPosition } from './workspace.ts';

/** Hover result at a workspace position: symbol name, compiler-resolved type, docs and declaration site. */
export type LangHover = {
	readonly name?: string;
	readonly type?: string;
	readonly docs: string;
	/** Where the symbol (an import's target) is declared. */
	readonly at?: LangPosition;
};

/** A type expression as the compiler resolves it, its top level expanded: its type, its docs and its members. */
export type LangTypeText = {
	readonly type: string;
	readonly docs: string;
	readonly members?: readonly string[];
};

/** One top-level declaration in a workspace file outline. */
export type LangOutline = {
	readonly kind: string;
	readonly name: string | null;
	readonly line: number;
};

/** One completion candidate returned at a workspace position. */
export type LangCompletion = {
	readonly name: string;
	readonly kind?: string;
	readonly detail?: string;
};

const LIMIT = { references: 500, members: 200, memberDocs: 300, near: 8 } as const;
const EXPANDED = NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias;

/** The words a name is made of, in lower case. */
const wordsOf = (name: string): ReadonlySet<string> =>
	new Set((name.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? []).map((word) => word.toLowerCase()));

const nameOf = (node: Node): Node =>
	node.forEachChild((c) => (isIdentifier(c) ? c : undefined)) ?? node;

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

export function language(project: Project, held: Held) {
	const base = view(project, held),
		c = project.checker;
	const declared = async (handle: NodeHandle) => {
		const node = await handle.resolve(project);
		return node === undefined ? undefined : base.position(handle.path, nameOf(node).getStart());
	};
	const target = async (symbol: TsSymbol) =>
		symbol.flags & SymbolFlags.Alias ? c.getAliasedSymbol(symbol) : symbol;
	const hover = async (file: string, offset: number, flags?: number): Promise<LangHover | null> => {
		const [symbol, type] = await Promise.all([
			c.getSymbolAtPosition(file, offset),
			c.getTypeAtPosition(file, offset)
		]);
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
			...(type === undefined ? {} : { type: await c.typeToString(type, undefined, flags) }),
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
		const text = (type: Type) => c.typeToString(type, undefined, NodeBuilderFlags.NoTruncation);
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
	/** The exports sharing a word with the one `lacking` says the module imported in `file` does not have, nearest first. */
	const namesNear = async (file: string, lacking: string): Promise<readonly string[]> => {
		const words = wordsOf(/has no exported member '([^']+)'/.exec(lacking)?.[1] ?? '');
		let imported: Node | undefined;
		const find = (node: Node): void => {
			if (imported === undefined && isImportTypeNode(node)) imported = node.argument;
			else node.forEachChild(find);
		};
		(await base.source(file))?.forEachChild(find);
		const module = imported === undefined ? undefined : await c.getSymbolAtPosition(file, imported.getEnd() - 1);
		if (module === undefined) return [];
		const near = (await c.getExportsOfModule(module))
			.map((symbol) => ({ symbol, shared: [...wordsOf(symbol.name)].filter((word) => words.has(word)).length }))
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
		...base,
		hover,
		namesNear,
		/** Alias `__t<index>` of a file `aliases` wrote: its lines, and what it is; none when another swallowed it. */
		aliased: async (file: string, index: number) => {
			const source = await base.source(file);
			const alias = source?.statements
				.filter(isTypeAliasDeclaration)
				.find((statement) => statement.name.text === `__t${index}`);
			if (alias === undefined) return undefined;
			const at = alias.name.getStart(source),
				named = documented(alias.type);
			const docs = async () =>
				named === undefined ? '' : ((await hover(file, named.getEnd() - 1))?.docs ?? '');
			const [from, to] = await Promise.all([
				base.position(file, alias.getStart(source)),
				base.position(file, alias.getEnd())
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
						: { type: await structureOf(c, type), docs: await docs() };
				}
			};
		},
		references: async (file: string, offset: number): Promise<readonly LangPosition[]> => {
			const symbol = await c.getSymbolAtPosition(file, offset);
			const decl = symbol === undefined ? undefined : (await target(symbol)).declarations[0];
			const node = decl === undefined ? undefined : await decl.resolve(project);
			if (node === undefined) return [];
			const name = nameOf(node);
			const entries = await c.getReferencedSymbolsForNode(name, name.getStart());
			const out = new Map<string, LangPosition>();
			for (const ref of entries.flatMap((e) => e.references).slice(0, LIMIT.references)) {
				const resolved = await ref.resolve(project);
				const at =
					resolved === undefined ? undefined : await base.position(ref.path, resolved.getStart());
				if (at !== undefined) out.set(`${at.path}:${at.line}:${at.column}`, at);
			}
			return [...out.values()];
		},
		completions: async (file: string, offset: number): Promise<readonly LangCompletion[]> => {
			const info = await c.getCompletionsAtPosition(file, offset).catch((error: unknown) => {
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
				: [await c.typeToString(type, undefined, EXPANDED)];
		},
		outline: async (file: string): Promise<readonly LangOutline[]> => {
			const source = await base.source(file);
			const out: LangOutline[] = [];
			for (const statement of source?.statements ?? []) {
				const at = await base.position(file, statement.getStart(source));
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
