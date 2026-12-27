// A check's texts as its rules read them: each is parsed once, however many rules ask, for as long as its map of texts is.
import { posix } from 'node:path';
import { Option } from 'effect';
import { parse as parseSvelte, type AST } from 'svelte/compiler';
import { parseSync, type ParseResult } from 'vite';
import { sha256_hex } from '@norbital-ai/store';

/** Workspace-relative path → text. */
export type Sources = ReadonlyMap<string, string>;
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
