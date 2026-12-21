/// <reference types="node" />
// A `.svelte` component as the checker sees it ("The language tool"), built as svelte-check's
// TypeScript 7 mode builds it: svelte2tsx's TypeScript is a virtual `X_virtual__.ts` beside `X.svelte` (checked as
// source), and `X.d.svelte.ts` re-exports it, which is what `import './X.svelte'` resolves to under
// `allowArbitraryExtensions`. Positions map both ways through svelte2tsx's source map; generated code maps to nothing,
// except a diagnostic, which falls back to the nearest mapped code before it.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { eachMapping, TraceMap } from '@jridgewell/trace-mapping';
import { Option, Schema } from 'effect';
import { svelte2tsx } from 'svelte2tsx';

const SUFFIX = '_virtual__';
const S2T = dirname(createRequire(import.meta.url).resolve('svelte2tsx/package.json'));

/** The checked shadow of `X.svelte`: `X_virtual__.ts`, or `.js` for a component whose script is not TypeScript. */
const shadowOf = (path: string, ts: boolean) =>
	`${path.slice(0, -'.svelte'.length)}${SUFFIX}${ts ? '.ts' : '.js'}`;
/** `X.d.svelte.ts`: the module `import './X.svelte'` resolves to. */
export const redirectOf = (path: string) => `${path.slice(0, -'.svelte'.length)}.d.svelte.ts`;
/** The component a shadow (or its redirect) stands for; `undefined` for any other path. */
export const componentOf = (path: string) => {
	const m = /^(.*)_virtual__\.[jt]s$/.exec(path) ?? /^(.*)\.d\.svelte\.ts$/.exec(path);
	return m === null ? undefined : `${m[1]}.svelte`;
};
export const redirectText = (path: string, ts: boolean) => {
	const target = `./${shadowOf(path, ts)
		.split('/')
		.pop()
		?.replace(/\.[jt]s$/, '.js')}`;
	return `export { default } from ${JSON.stringify(target)};\nexport * from ${JSON.stringify(target)};\n`;
};
/** svelte2tsx's global declarations, by file name; `svelte-jsx-v4.d.ts` only where Svelte ships no `svelte-html.d.ts`. */
const SHIMS = new Map(
	[false, true].map((svelteHtml): [boolean, ReadonlyMap<string, string>] => [
		svelteHtml,
		new Map(
			[
				'svelte-shims-v4.d.ts',
				'svelte-native-jsx.d.ts',
				...(svelteHtml ? [] : ['svelte-jsx-v4.d.ts'])
			].map((name) => [name, readFileSync(join(S2T, name), 'utf8')])
		)
	])
);
export const shims = (svelteHtml: boolean): ReadonlyMap<string, string> =>
	SHIMS.get(svelteHtml) ?? new Map();

const isTs = (text: string) => /<script\b[^>]*\blang\s*=\s*["']?(ts|typescript)\b/.test(text);
const starts = (text: string) => {
	const at = [0];
	for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) at.push(i + 1);
	return at;
};
/**
 * The mapped offsets ordered by one side: `at` ascending (ties by the other side), `to` the other side's offset of each.
 * Packed, so a held component costs its offsets and not an array per pair (HRMS's 77 components: 91 MB as pairs).
 */
type Side = { readonly at: Int32Array; readonly to: Int32Array };
const sided = (at: readonly number[], to: readonly number[]): Side => {
	const order = Array.from(at.keys()).sort(
		(a, b) => (at[a] ?? 0) - (at[b] ?? 0) || (to[a] ?? 0) - (to[b] ?? 0)
	);
	return {
		at: Int32Array.from(order, (i) => at[i] ?? 0),
		to: Int32Array.from(order, (i) => to[i] ?? 0)
	};
};
/** The index of the greatest `side.at[i]` ≤ `offset`, or -1. */
const floor = (side: Side, offset: number) => {
	let lo = 0,
		hi = side.at.length - 1,
		at = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((side.at[mid] ?? 0) <= offset) {
			at = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return at;
};
/**
 * Maps `offset` from one side of the segments to the other: its place inside the nearest segment starting at or
 * before it, kept only while both sides still belong to that segment (the next start on either side ends it).
 */
const across = (
	from: Side,
	to: Side,
	lengths: readonly [number, number],
	offset: number
): number | undefined => {
	const i = floor(from, offset);
	if (i === -1) return undefined;
	const start = from.at[i] ?? 0,
		other = from.to[i] ?? 0,
		delta = offset - start,
		// `to.at[j + 1]` is the first start past `other`: `j` is the last at or before it
		j = floor(to, other);
	const fromEnd = from.at[i + 1] ?? lengths[0],
		toEnd = to.at[j + 1] ?? lengths[1];
	return delta < fromEnd - start && delta <= toEnd - other ? other + delta : undefined;
};

const CompileError = Schema.Struct({
	message: Schema.String,
	position: Schema.optionalKey(Schema.Tuple([Schema.Number, Schema.Number]))
});

export type Shadow = {
	readonly path: string;
	readonly code: string;
	readonly ts: boolean;
	/** The parse error svelte2tsx refused the component with: `code` is then an empty module. */
	readonly error?: { readonly message: string; readonly offset: number };
	/** A shadow offset → the component's, `undefined` inside generated code; and back. */
	readonly toOriginal: (offset: number) => number | undefined;
	/**
	 * A shadow offset → the component place of the nearest mapped code at or before it: a diagnostic svelte2tsx raises in
	 * its own markup scaffolding (a component's missing required prop) belongs to the tag that scaffolding stands for.
	 */
	readonly nearOriginal: (offset: number) => number | undefined;
	readonly toGenerated: (offset: number) => number | undefined;
};

/** `X.svelte`'s shadow. `path` is the component's absolute path. */
export function shadow(path: string, text: string): Shadow {
	const ts = isTs(text),
		at = shadowOf(path, ts);
	let out: ReturnType<typeof svelte2tsx>;
	try {
		out = svelte2tsx(text, {
			filename: path,
			isTsFile: ts,
			mode: 'ts',
			typingsNamespace: 'svelteHTML',
			emitOnTemplateError: false,
			...(ts ? {} : { emitJsDoc: true })
		});
	} catch (cause) {
		const decoded = Schema.decodeUnknownOption(CompileError)(cause);
		const message = Option.match(decoded, {
			onNone: () => String(cause),
			onSome: (e) => e.message
		});
		const offset = Option.match(decoded, { onNone: () => 0, onSome: (e) => e.position?.[0] ?? 0 });
		return {
			path: at,
			code: 'export {};\n',
			ts,
			error: { message, offset },
			toOriginal: () => undefined,
			nearOriginal: () => undefined,
			toGenerated: () => undefined
		};
	}
	const generated = starts(out.code),
		original = starts(text),
		gen: number[] = [],
		orig: number[] = [];
	// svelte2tsx emits a MagicString v3 map but types `version` as `number`
	eachMapping(new TraceMap({ ...out.map, version: 3 }), (m) => {
		if (m.originalLine === null) return;
		gen.push((generated[m.generatedLine - 1] ?? 0) + m.generatedColumn);
		orig.push((original[m.originalLine - 1] ?? 0) + m.originalColumn);
	});
	// the first generated place of an original offset wins (svelte2tsx repeats props and their defaults)
	const byGenerated = sided(gen, orig),
		byOriginal = sided(orig, gen),
		code = out.code,
		lengths = [code.length, text.length] as const;
	return {
		path: at,
		code,
		ts,
		toOriginal: (offset) => across(byGenerated, byOriginal, lengths, offset),
		nearOriginal: (offset) => {
			const i = floor(byGenerated, offset);
			return i === -1 ? undefined : byGenerated.to[i];
		},
		toGenerated: (offset) => across(byOriginal, byGenerated, [lengths[1], lengths[0]], offset)
	};
}
