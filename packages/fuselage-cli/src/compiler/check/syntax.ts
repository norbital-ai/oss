// A check's texts as its rules read them: each is parsed once, however many rules ask, for as long as its map of texts is.
// Also centralizes shared AST traversal, member-chain extraction, expression unwrapping, offset-to-line lookup, and
// suppression-comment parsing across `source.ts`, `performance.ts`, `messages.ts`, `spec-lint.ts`, `manifest-spec.ts`,
// and `test/assertions.ts`.
import { posix } from 'node:path';
import { Option } from 'effect';
import { parse as parseSvelte, type AST } from 'svelte/compiler';
import { parseSync, type ParseResult } from 'vite';
import { sha256_hex } from '@norbital-ai/store';

export { parseSync };

/** Workspace-relative path → text. */
export type Sources = ReadonlyMap<string, string>;
/** Generic AST node record for structural walkers. */
export type AstNode = Record<string, unknown>;
/** One module's code and where it starts in its file (a component's script block sits inside markup). */
export type Script = {
	readonly code: string;
	readonly offset: number;
	readonly program: ParseResult['program'];
	readonly comments: ParseResult['comments'];
	/** Whether it is TypeScript at all: the bundle and the type stage name a syntax error. */
	readonly ok: boolean;
};
export type Syntax = {
	readonly text: string;
	readonly digest: string;
	readonly lines: readonly string[];
	readonly lineOf: (at: number) => number;
	readonly scripts: readonly Script[];
	/** A component's markup, where it parses. */
	readonly markup: AST.Root | undefined;
};

export const isRecord = (v: unknown): v is AstNode =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

const WALK_SKIP = new Set(['type', 'start', 'end', 'loc', 'range', 'parent', 'metadata']);

/** Every AST node under `node`, depth-first; returning `false` from `enter` skips that node's children. */
export const walk = (node: unknown, enter: (n: AstNode) => boolean | void): void => {
	if (Array.isArray(node)) {
		for (const item of node) walk(item, enter);
		return;
	}
	if (!isRecord(node)) return;
	if (typeof node.type === 'string' && enter(node) === false) return;
	for (const [k, v] of Object.entries(node)) if (!WALK_SKIP.has(k)) walk(v, enter);
};

/** `a.b.c` for a plain member chain, `undefined` for anything computed or non-chain. */
export const dotted = (n: unknown): string | undefined => {
	if (!isRecord(n)) return undefined;
	if (n.type === 'Identifier' && typeof n.name === 'string') return n.name;
	if (n.type === 'ChainExpression' || n.type === 'ParenthesizedExpression')
		return dotted(n.expression);
	if (n.type !== 'MemberExpression' || n.computed === true || !isRecord(n.property))
		return undefined;
	const object = dotted(n.object);
	return object === undefined || typeof n.property.name !== 'string'
		? undefined
		: `${object}.${n.property.name}`;
};

/** Strips type assertions, parentheses, chain wrappers, and single-arg `$derived(...)` wrappers. */
export const unwrap = (node: unknown): unknown => {
	let cur = node;
	while (isRecord(cur)) {
		if (
			(cur.type === 'TSAsExpression' ||
				cur.type === 'TSSatisfiesExpression' ||
				cur.type === 'TSNonNullExpression' ||
				cur.type === 'TSTypeAssertion' ||
				cur.type === 'ParenthesizedExpression' ||
				cur.type === 'ChainExpression') &&
			'expression' in cur
		) {
			cur = cur.expression;
			continue;
		}
		if (
			cur.type === 'CallExpression' &&
			isRecord(cur.callee) &&
			cur.callee.type === 'Identifier' &&
			cur.callee.name === '$derived' &&
			Array.isArray(cur.arguments) &&
			cur.arguments.length === 1
		) {
			cur = cur.arguments[0];
			continue;
		}
		break;
	}
	return cur;
};

/** 1-based line number of character `offset` in `source`. */
export const lineOf = (source: string, offset: number): number =>
	source.slice(0, Math.max(0, offset)).split('\n').length;

/** Reasoned inline allow directive (`// fuselage-check:allow <rule> -- <reason>`). */
export const ALLOW_DIRECTIVE =
	/(?<![\w-])(?:fuselage-check|repository-health):allow[^\S\n]+([a-z][a-z0-9-]*)[^\S\n]+--[^\S\n]+\S.*/g;

const ALLOW_COMMENT = /(?:repository-health|fuselage-check):allow\s+([^\n]*)/;
const COMMENT_LINE = /^(?:<!--|\/\/|\/\*|\*)|(?:-->|\*\/)$/;

/** Extracts every rule token permitted by reasoned allow directives inside `comment`. */
export const parseAllowDirectives = (comment: string): readonly string[] =>
	[...comment.matchAll(ALLOW_DIRECTIVE)].map((match) => match[1] ?? '');

const lineAllows = (lineText: string, rule: string): boolean => {
	const m = ALLOW_COMMENT.exec(lineText);
	if (m === null) return false;
	const head = (m[1] ?? '').split(/--|-->|\*\//)[0] ?? '';
	const tokens = head.trim().split(/[\s,]+/);
	return tokens.includes(rule) || tokens.includes(`check/${rule}`);
};

/** Whether `rule` is suppressed on any of `atLines` or contiguous comment lines directly above them. */
export const isSuppressed = (
	lines: readonly string[],
	rule: string,
	...atLines: readonly (number | undefined)[]
): boolean => {
	for (const line of atLines) {
		if (line === undefined || line < 1 || line > lines.length) continue;
		if (lineAllows(lines[line - 1] ?? '', rule)) return true;
		let inHtmlComment = false;
		for (let i = line - 2; i >= 0; i--) {
			const trimmed = (lines[i] ?? '').trim();
			if (inHtmlComment) {
				if (lineAllows(trimmed, rule)) return true;
				if (trimmed.includes('<!--')) inHtmlComment = false;
				continue;
			}
			if (trimmed === '') break;
			if (trimmed.endsWith('-->') && !trimmed.includes('<!--')) {
				if (lineAllows(trimmed, rule)) return true;
				inHtmlComment = true;
				continue;
			}
			if (!COMMENT_LINE.test(trimmed)) break;
			if (lineAllows(trimmed, rule)) return true;
		}
	}
	return false;
};

/** (a `>` may stand inside an attribute: `generics="T extends Map<string, U>"`) */
const SCRIPT = /(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)<\/script>/g;
const parsed = (path: string, code: string, offset: number): Script => {
	const read = parseSync(`${path}.ts`, code);
	// the parser makes its tree anew each time one is asked for
	let program: Script['program'] | undefined;
	return {
		code,
		offset,
		get program() {
			return (program ??= read.program);
		},
		comments: read.comments,
		ok: read.errors.length === 0
	};
};
/** One text as the rules read it. */
export const read = (path: string, text: string): Syntax => {
	const component = path.endsWith('.svelte');
	let digest: string | undefined,
		lines: readonly string[] | undefined,
		starts: readonly number[] | undefined,
		scripts: readonly Script[] | undefined,
		markup: Option.Option<AST.Root> | undefined;
	const linesOf = () => (lines ??= text.split('\n'));
	const startsOf = () => {
		let at = 0;
		return (starts ??= linesOf().map((line) => (at += line.length + 1) - line.length - 1));
	};
	return {
		text,
		get digest() {
			return (digest ??= sha256_hex(text));
		},
		get lines() {
			return linesOf();
		},
		lineOf: (at) => {
			const found = startsOf();
			let low = 0,
				high = found.length;
			while (low < high) {
				const middle = (low + high) >> 1;
				if ((found[middle] ?? 0) <= at) low = middle + 1;
				else high = middle;
			}
			return low;
		},
		get scripts() {
			return (scripts ??= component
				? [...text.matchAll(SCRIPT)].map(({ index, 1: tag = '', 2: code = '' }) =>
						parsed(path, code, index + tag.length)
					)
				: [parsed(path, text, 0)]);
		},
		get markup() {
			markup ??= component
				? Option.liftThrowable(() => parseSvelte(text, { modern: true }))()
				: Option.none();
			return Option.getOrUndefined(markup);
		}
	};
};
const held = new WeakMap<Sources, Map<string, Syntax>>();
/** `path` of `sources` as the rules read it, as no text where there is none. */
export const syntaxOf = (sources: Sources, path: string): Syntax => {
	const files = held.get(sources) ?? new Map<string, Syntax>();
	held.set(sources, files);
	const syntax = files.get(path) ?? read(path, sources.get(path) ?? '');
	files.set(path, syntax);
	return syntax;
};
/** The module a relative import of `from` names, the way the bundler finds it. */
export const resolveImport = (sources: Sources, from: string, spec: string): string | undefined => {
	if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
	const base = posix.normalize(posix.join(posix.dirname(from), spec));
	return [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`].find((p) =>
		sources.has(p)
	);
};
