// The test lint: what a committed platform test never does. It runs in oss's and Colony's lint step.
// A test proves one mechanism, in memory, cheaply: it sets no timeout, never waits on the wall
// clock, spawns or builds nothing, snapshots nothing, reads no source of its own, and connects to no host but loopback.
// The lint step's entry also runs the type-assertion lint (`assertions.ts`) over every module.
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import { Effect, FileSystem } from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import { dirname, join, relative } from 'node:path';
import { lintAssertions } from './assertions.ts';
import { lintPureKernel, lintServiceVerifyCoverage, lintVerifySpec } from '../verify/spec-lint.ts';

type Rule = { readonly pattern: RegExp; readonly message: string };
const RULES: readonly Rule[] = [
	{
		pattern: /\b(timeout|testTimeout|hookTimeout)\s*:/,
		message: 'a timeout option: heavy is not allowed, never raise a limit'
	},
	{
		// a zero-delay `setTimeout` yields one macrotask and waits on no clock
		pattern:
			/(?<![.\w$])(setInterval|sleep)\s*\(|\bBun\.sleep\s*\(|(?<![.\w$])setTimeout\s*\((?:(?!.*,\s*0\s*[),])(?=.*,)|\s*[1-9][\d_]*)/,
		message: 'a wall-clock wait: use TestClock or wait on the event itself'
	},
	{
		pattern:
			/(from\s+|import\s*\(\s*|require\s*\(\s*)['"](node:)?child_process['"]|(?<![.\w$])(spawn|spawnSync|execSync|execFile|execFileSync)\s*\(|\bBun\.(spawn|spawnSync)\s*\(/,
		message: 'a spawned process'
	},
	{
		pattern:
			/\bbuildWorkspace\s*\(|\bimport\s*\{[^}]*\bbuild\b[^}]*\}\s*from\s*['"](vite|rolldown|esbuild)['"]/,
		message: 'a build inside a test: tests run against the kit checkpoint'
	},
	{
		// the assertion, not a capture: a test may still call a browser's `screenshot()` as the mechanism it proves
		pattern: /\.toMatch(Inline|File)?Snapshot\s*\(|\.toMatchScreenshot\s*\(/,
		message: 'a snapshot or screenshot assertion'
	},
	{
		// a read resolving into the package's own `src/`: a path that starts there (relative to the package or the
		// test), or one anchored on the test's own location; `join(dir, 'src/a.ts')` under a scratch `dir` is data
		pattern:
			/\breadFile\w*\s*\(\s*((new\s+URL|join|resolve)\s*\(\s*)?['"`](\.\.?\/)*src(\/|['"`])|\breadFile\w*\s*\((?=[^;]*(import\.meta\.(url|dirname|filename)|__dirname|process\.cwd\(\)))(?=[^;]*['"`](\.\.?\/)*src(\/|['"`]))/,
		message: 'a read of source: lint the rule instead'
	},
	{
		// a call that opens a connection; a URL as data (a fake's expected request, a manifest field) reaches nothing
		pattern:
			/(?<![.\w$])(fetch|new\s+WebSocket|new\s+EventSource)\s*\(\s*['"`](https?|wss?):\/\/(?!(localhost|127\.0\.0\.1|\[::1\]|[\w.-]*\.(localhost|test|invalid|example)|(www\.)?example\.(com|org|net))([:/?#'"`$]|$))/,
		message: 'a non-loopback host'
	}
];
const TEST = /(^|\/)tests\/|\.(test|spec)\.[cm]?[jt]s$/;
const SOURCE = /\.[cm]?[jt]s$/;
const CROSS_BROWSER = /\.(css|svelte)$/;
const BASE_SCROLLBAR_CSS = /(^|[\\/])ui[\\/]src[\\/]base\.css$/;
const BLOCK_COMMENTS = /\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g;
const FIREFOX_SCROLLBAR_AT_RULE = /@supports\s+not\s+selector\(\s*::-webkit-scrollbar\s*\)/;
const SCROLLBAR_WIDTH_OR_COLOR = /\bscrollbar-color\s*:|\bscrollbar-width\s*:\s*(?!none\b)[\w-]+/;
const SCROLLBAR_GUTTER_STABLE =
	/\bscrollbar-gutter\s*:\s*stable\b|\[scrollbar-gutter\s*:\s*stable\]/;
const WEBKIT_SCROLLBAR = /::-webkit-scrollbar\b/;
const LEGACY_VH = /\b(?:min-|max-)?h-screen\b|(?<![a-zA-Z0-9_-])\d+(?:\.\d+)?vh\b/;
const TRANSITION_ALL = /\btransition-all\b|\btransition\s*:\s*all\b/;
const DISABLED_ZOOM = /\buser-scalable\s*=\s*no\b|\bmaximum-scale\s*=\s*1(?:\.0+)?\b/;
const OS_SYMBOL_GLYPH = /[☀☾]/;
/** The folders no lint reads: dependencies, builds, fixtures, and every dot folder (generated output, data, `.git`). */
const SKIP: ReadonlySet<string> = new Set(['node_modules', 'build', 'dist', 'fixtures']);
const skipped = (name: string) => SKIP.has(name) || /^\.[^.]/.test(name);
const TYPED = /\.([cm]?ts|svelte)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
/** Whether the type-assertion lint reads `path` (relative): a TypeScript module or Svelte component no lint skips, never a declaration. */
export const asserted = (path: string) =>
	TYPED.test(path) && !DECLARATION.test(path) && !path.split(/[\\/]/).some(skipped);
/** A committed snapshot or screenshot directory: what a snapshot assertion compares against. */
const SNAPSHOTS = new Set(['__snapshots__', '__screenshots__']);

/** A string that quotes code (an expected error, a guest's source) is data: the line is read without it. */
const QUOTED_CODE = /"[^"\n]*'[^"\n]*"|'[^'\n]*"[^'\n]*'|`[^`\n]*['"][^`\n]*`/g;

/**
 * Where a statement is born: a `Chain`, the `sql` helper over a literal or as a template's tag, or a `{ text }` literal
 * that opens with a SQL verb.
 */
const INLINE_SQL =
	/\bnew Chain\(|(?<![.\w])sql(?:\(\s*[`'"]|`)|\btext:\s*[`'"]\s*(?:with|select|insert|update|delete)\b/gi;
/** A source file whose statements are described another way says so in a line of its own. */
const SQL_INLINE = /^\/\/ sql-inline: \S/m;
/** Source that sends SQL: a module under a `src/` folder, never a builder file, a declaration or a spec. */
const SQL_SOURCE = /(?:^|\/)src\/.*(?<!\.sql|\.d|\.verify\.tla|\.kernel)\.[cm]?ts$/;
/**
 * Statements built outside a `*.sql.ts` builder file, as `path:line message`: PostgreSQL describes only what a builder
 * file's cases build (`describePlatformSqlCases`), so a statement born anywhere else is one nothing checks.
 */
export const lintInlineSql = (path: string, text: string): readonly string[] => {
	if (!SQL_SOURCE.test(path.replaceAll('\\', '/')) || SQL_INLINE.test(text)) return [];
	const stripped = text.replace(BLOCK_COMMENTS, (match) => match.replace(/[^\n]/g, ' '));
	return [...stripped.matchAll(INLINE_SQL)].map(
		(match) =>
			`${path}:${stripped.slice(0, match.index).split('\n').length} a statement is built outside a *.sql.ts builder file: move it into one beside its cases (X.sql.ts, X.verify.sql.ts), or say in a "// sql-inline: <reason>" line why this file's statements are described another way`
	);
};

/** One file's violations, as `path:line message`. */
export const lintTest = (path: string, text: string): readonly string[] => {
	const lines = text.split('\n');
	return lines.flatMap((line, index) => {
		const code = line.replace(QUOTED_CODE, '""');
		return RULES.filter((rule) => rule.pattern.test(code)).map(
			(rule) => `${path}:${index + 1} ${rule.message}`
		);
	});
};

/** Cross-OS and cross-browser CSS/Svelte invariants, as `path:line message`. */
export const lintCrossBrowser = (path: string, text: string): readonly string[] => {
	const stripped = text.replace(BLOCK_COMMENTS, (match) => match.replace(/[^\n]/g, ' '));
	const allowWebkitScrollbar = BASE_SCROLLBAR_CSS.test(path);
	const isSvelte = path.endsWith('.svelte');
	const found: string[] = [];
	let firefoxGuardDepth = 0;
	let awaitingGuardBrace = false;

	for (const [index, line] of stripped.split('\n').entries()) {
		const lineNumber = index + 1;
		const startsGuard = FIREFOX_SCROLLBAR_AT_RULE.test(line);
		if (startsGuard) awaitingGuardBrace = true;

		if (firefoxGuardDepth === 0 && !startsGuard && SCROLLBAR_WIDTH_OR_COLOR.test(line)) {
			found.push(
				`${path}:${lineNumber} ungated scrollbar-width/scrollbar-color disables ::-webkit-scrollbar in Chromium 121+: gate with @supports not selector(::-webkit-scrollbar) or use scrollbar-width: none`
			);
		}
		if (SCROLLBAR_GUTTER_STABLE.test(line)) {
			found.push(
				`${path}:${lineNumber} scrollbar-gutter: stable reserves a classic gutter on Windows/Chrome that macOS overlay scrollbars do not`
			);
		}
		if (!allowWebkitScrollbar && !startsGuard && WEBKIT_SCROLLBAR.test(line)) {
			found.push(
				`${path}:${lineNumber} custom ::-webkit-scrollbar belongs only in @norbital-ai/ui/src/base.css`
			);
		}
		if (LEGACY_VH.test(line)) {
			found.push(
				`${path}:${lineNumber} legacy vh/h-screen ignores dynamic mobile browser chrome: use dvh or svh`
			);
		}
		if (TRANSITION_ALL.test(line)) {
			found.push(
				`${path}:${lineNumber} transition-all animates unintended properties off-GPU: list exact properties (e.g. transition-colors, transition-transform)`
			);
		}
		if (DISABLED_ZOOM.test(line)) {
			found.push(
				`${path}:${lineNumber} disabling pinch zoom breaks accessibility: keep inputs >=16px on coarse pointers instead`
			);
		}
		if (isSvelte && OS_SYMBOL_GLYPH.test(line)) {
			found.push(
				`${path}:${lineNumber} raw Unicode symbol renders differently across OS fonts: use an SVG <Icon>`
			);
		}

		for (const ch of line) {
			if (ch === '{') {
				if (awaitingGuardBrace) {
					firefoxGuardDepth = 1;
					awaitingGuardBrace = false;
				} else if (firefoxGuardDepth > 0) {
					firefoxGuardDepth += 1;
				}
			} else if (ch === '}' && firefoxGuardDepth > 0) {
				firefoxGuardDepth -= 1;
			}
		}
	}
	return found;
};

/** Every file under `root` no lint skips, by path relative to `root`, and each committed snapshot directory. */
const tree = (root: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const files: string[] = [],
			snapshots: string[] = [];
		const walk = (at: string): Effect.Effect<void, PlatformError> =>
			Effect.gen(function* () {
				for (const name of (yield* fs.readDirectory(at)).toSorted()) {
					if (skipped(name)) continue;
					const path = join(at, name),
						info = yield* fs.stat(path);
					if (info.type === 'Directory' && SNAPSHOTS.has(name))
						snapshots.push(relative(root, path));
					else if (info.type === 'Directory') yield* walk(path);
					else if (info.type === 'File') files.push(relative(root, path));
				}
			});
		yield* walk(root);
		return { files, snapshots };
	});

/**
 * Every violation under `root`, paths relative to `root`: the test lint's over its `tests/` folders and `*.test.*`
 * files and, with `assertions`, the type-assertion lint's over every TypeScript module and Svelte component.
 */
export const lintTree = (
	root: string,
	options: {
		readonly assertions?: boolean;
	} = {}
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const { files, snapshots } = yield* tree(root);
		const found = snapshots.map((shown) => `${shown} a committed snapshot or screenshot directory`);
		const normalizedFiles = files.map((f) => f.replaceAll('\\', '/'));
		const fileSet = new Set(normalizedFiles);
		for (const shown of files) {
			const norm = shown.replaceAll('\\', '/');
			const absPath = join(root, shown);
			// Platform colocated kernel / verification spec pairing, transitive purity & export coverage
			if (norm.endsWith('.kernel.ts')) {
				const dir = dirname(norm);
				const base = norm.slice(dir === '.' ? 0 : dir.length + 1, -'.kernel.ts'.length);
				const siblingVerifyFiles = normalizedFiles.filter((other) => {
					if (dirname(other) !== dir) return false;
					const fileName = other.slice(dir === '.' ? 0 : dir.length + 1);
					return (
						fileName === `${base}.verify.tla.ts` ||
						(fileName.startsWith(`${base}.`) && fileName.endsWith('.verify.tla.ts'))
					);
				});
				if (siblingVerifyFiles.length === 0) {
					found.push(
						`${shown}:1 platform kernel requires a colocated ${base}.verify.tla.ts verification spec`
					);
				}
				const text = yield* fs.readFileString(absPath);
				for (const diag of lintPureKernel(norm, text, { absPath })) {
					found.push(diag.message);
				}
				if (siblingVerifyFiles.length > 0) {
					const siblings = yield* Effect.forEach(siblingVerifyFiles, (sibling) =>
						fs
							.readFileString(join(root, sibling))
							.pipe(Effect.map((source) => ({ relPath: sibling, source })))
					);
					for (const diag of lintServiceVerifyCoverage(norm, text, siblings)) {
						found.push(diag.message);
					}
				}
			} else if (norm.endsWith('.verify.sql.ts')) {
				// Platform statement cases stand beside the builders they describe
				const builders = `${norm.slice(0, -'.verify.sql.ts'.length)}.sql.ts`;
				if (!fileSet.has(builders))
					found.push(`${shown}:1 statement cases have no colocated ${builders} beside them`);
			} else if (norm.endsWith('.sql.ts')) {
				// Platform statement builders: every exported one is built by its colocated cases
				const cases = `${norm.slice(0, -'.sql.ts'.length)}.verify.sql.ts`;
				if (!fileSet.has(cases)) {
					found.push(`${shown}:1 statement builders require colocated ${cases} cases`);
				} else {
					const text = yield* fs.readFileString(absPath);
					const source = yield* fs.readFileString(join(root, cases));
					for (const diag of lintServiceVerifyCoverage(norm, text, [{ relPath: cases, source }])) {
						found.push(diag.message);
					}
				}
			} else if (norm.endsWith('.verify.tla.ts') && !norm.startsWith('src/service/')) {
				const dir = dirname(norm);
				const fileName = norm.slice(dir === '.' ? 0 : dir.length + 1);
				const base = fileName.slice(0, -'.verify.tla.ts'.length);
				const primaryBase = base.split('.')[0] ?? base;
				const siblingKernel =
					dir === '.' ? `${primaryBase}.kernel.ts` : `${dir}/${primaryBase}.kernel.ts`;
				if (!fileSet.has(siblingKernel)) {
					found.push(
						`${shown}:1 platform verification spec has no colocated ${primaryBase}.kernel.ts beside it`
					);
				}
				const text = yield* fs.readFileString(absPath);
				for (const diag of lintVerifySpec(norm, text, { absPath })) {
					found.push(diag.message);
				}
			}
			if (SQL_SOURCE.test(norm))
				found.push(...lintInlineSql(shown, yield* fs.readFileString(absPath)));
			const test = SOURCE.test(shown) && TEST.test(shown),
				assert = options.assertions === true && asserted(shown),
				crossBrowser =
					options.assertions === true && CROSS_BROWSER.test(shown) && !TEST.test(shown);
			if (!test && !assert && !crossBrowser) continue;
			const text = yield* fs.readFileString(absPath);
			if (test) found.push(...lintTest(shown, text));
			if (assert)
				found.push(
					...lintAssertions(shown, text).map(({ line, message }) => `${shown}:${line} ${message}`)
				);
			if (crossBrowser) found.push(...lintCrossBrowser(shown, text));
		}
		return found;
	});

// `bun lint.(ts|js) <dir>...`: the lint step's entry
if (import.meta.main) {
	const dirs = process.argv.slice(2);
	const found = await Effect.runPromise(
		Effect.forEach(dirs, (dir) => lintTree(dir, { assertions: true })).pipe(
			Effect.map((all) => all.flat()),
			Effect.provide(BunFileSystem.layer)
		)
	);
	process.stderr.write(found.map((line) => `${line}\n`).join(''));
	if (found.length > 0) process.exitCode = 1;
}
