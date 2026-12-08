// Host-side TypeScript static analyzer and AST linter for Code Mode scripts.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect, Predicate } from 'effect';
import ts from 'typescript';
import {
	FORBIDDEN_GLOBALS,
	MUTATING_SDK_METHODS,
	type CodeModeDiagnostic,
	type CodeModeScriptLinter,
	type CodeModeScriptLintResult
} from '../engine/agent/code-mode-lint.ts';

const LIB_FILE_RE = /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/i;
const libCache = new Map<string, ts.SourceFile>();
let libDir: string | null = null;

function loadLibFile(fileName: string): ts.SourceFile | undefined {
	if (
		fileName.includes('/') ||
		fileName.includes('\\') ||
		fileName.includes('..') ||
		fileName.includes('\0') ||
		!LIB_FILE_RE.test(fileName)
	) {
		return undefined;
	}
	const cached = libCache.get(fileName);
	if (cached !== undefined) return cached;
	if (libDir === null) {
		libDir = dirname(ts.getDefaultLibFilePath({ target: ts.ScriptTarget.ES2024 }));
	}
	const full = join(libDir, fileName);
	try {
		const content = readFileSync(full, 'utf8');
		const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.ES2024, true);
		libCache.set(fileName, sf);
		return sf;
	} catch (cause) {
		const code = Predicate.hasProperty(cause, 'code') ? cause.code : undefined;
		if (code !== 'ENOENT')
			Effect.runSync(Effect.logWarning(`code-mode linter could not read ${full}`, cause));
		return undefined;
	}
}

const COMPILER_OPTIONS: ts.CompilerOptions = {
	target: ts.ScriptTarget.ES2024,
	module: ts.ModuleKind.ESNext,
	strict: false,
	noImplicitAny: false,
	strictNullChecks: false,
	noEmit: true,
	noResolve: true,
	skipLibCheck: true,
	lib: ['lib.es2024.d.ts'],
	types: []
};

/**
 * A value the script left untyped (`const out = {}`, an `unknown` such as `aggregate`) is plain JavaScript and runs as
 * written: `{}` and `unknown` state no contract, so only what the API declares is held to its types.
 */
const untypedValue = (code: number, message: string): boolean =>
	code === 18046 ||
	code === 2571 ||
	((code === 2339 || code === 2551) && /on type '(\{\}|unknown)'/.test(message)) ||
	(code === 2365 && /types '(\{\}|unknown)'|and '(\{\}|unknown)'/.test(message));

/** The innermost node of the script spanning a diagnostic. */
const nodeAt = (sf: ts.SourceFile, d: ts.Diagnostic): ts.Node | undefined => {
	const start = d.start;
	if (start === undefined) return undefined;
	const end = start + (d.length ?? 0);
	const covering = (node: ts.Node): ts.Node | undefined =>
		node.getStart(sf) <= start && node.getEnd() >= end
			? (ts.forEachChild(node, covering) ?? node)
			: undefined;
	return covering(sf);
};

/** Spreading the script's own untyped value (`unknown`, `{}`) runs as written, as reading its keys does. */
const untypedSpread = (checker: ts.TypeChecker, sf: ts.SourceFile, d: ts.Diagnostic): boolean => {
	if (d.code !== 2698) return false;
	const node = nodeAt(sf, d);
	if (node === undefined) return false;
	const type = checker.getTypeAtLocation(
		ts.isSpreadAssignment(node) || ts.isSpreadElement(node) ? node.expression : node
	);
	return (
		(type.flags & ts.TypeFlags.Unknown) !== 0 ||
		((type.flags & ts.TypeFlags.Object) !== 0 && checker.getPropertiesOfType(type).length === 0)
	);
};

/**
 * Arithmetic over a union the script's own literals widened to (`[['a', 1]]` reads as `(string | number)[][]`) runs as
 * written too; a `string` alone, such as a decimal the API returns, is still held, since `+` would join it as text.
 */
const mixedArithmetic = (checker: ts.TypeChecker, sf: ts.SourceFile, d: ts.Diagnostic): boolean => {
	if (d.code !== 2362 && d.code !== 2363 && d.code !== 2365) return false;
	const node = nodeAt(sf, d);
	if (node === undefined) return false;
	return (ts.isBinaryExpression(node) ? [node.left, node.right] : [node]).some((operand) => {
		const type = checker.getTypeAtLocation(operand);
		return (
			type.isUnion() &&
			type.types.some((t) => (t.flags & ts.TypeFlags.StringLike) !== 0) &&
			type.types.some((t) => (t.flags & ts.TypeFlags.NumberLike) !== 0)
		);
	});
};

/**
 * A key read off a value the API declares open, a union with an object of any keys (`string | Record<string, any>`, a
 * reference a read may expand), runs as written: on a string it reads `undefined`, as any absent key does.
 */
const openAccess = (checker: ts.TypeChecker, sf: ts.SourceFile, d: ts.Diagnostic): boolean => {
	if (d.code !== 2339 && d.code !== 2551) return false;
	const access = nodeAt(sf, d)?.parent;
	if (access === undefined || !ts.isPropertyAccessExpression(access)) return false;
	const type = checker.getTypeAtLocation(access.expression);
	return (
		type.isUnion() &&
		type.types.some((t) => {
			const keys = checker.getIndexInfoOfType(t, ts.IndexKind.String);
			return keys !== undefined && (keys.type.flags & ts.TypeFlags.Any) !== 0;
		})
	);
};

/** A literal the script declared apart from its call, widened to `string` against the literal union the API declares. */
const widened = (message: string): boolean =>
	/Type 'string(\[\])?' is not assignable to type '(\(?"|"[^"]*" \|)/.test(message) ||
	(/is not assignable to/.test(message) && /\{ [a-z_]+: string(\[\])?;/.test(message));

const isLoopNode = (node: ts.Node): boolean =>
	ts.isForStatement(node) ||
	ts.isForInStatement(node) ||
	ts.isForOfStatement(node) ||
	ts.isWhileStatement(node) ||
	ts.isDoStatement(node);

const isLoopCallback = (node: ts.Node): boolean => {
	if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
	const parent = node.parent;
	if (!ts.isCallExpression(parent)) return false;
	if (!ts.isPropertyAccessExpression(parent.expression)) return false;
	const method = parent.expression.name.text;
	return method === 'forEach' || method === 'map' || method === 'flatMap';
};

function toolMethodOf(call: ts.CallExpression): string | undefined {
	const expr = call.expression;
	if (
		ts.isPropertyAccessExpression(expr) &&
		ts.isIdentifier(expr.expression) &&
		expr.expression.text === 'tools'
	) {
		return expr.name.text;
	}
	if (
		ts.isElementAccessExpression(expr) &&
		ts.isIdentifier(expr.expression) &&
		expr.expression.text === 'tools' &&
		ts.isStringLiteral(expr.argumentExpression)
	) {
		return expr.argumentExpression.text;
	}
	if (ts.isIdentifier(expr) && expr.text === 'tool' && call.arguments.length >= 1) {
		const first = call.arguments[0];
		if (first !== undefined && ts.isStringLiteral(first)) return first.text;
	}
	return undefined;
}

const isConsoleCall = (call: ts.CallExpression): boolean =>
	ts.isPropertyAccessExpression(call.expression) &&
	ts.isIdentifier(call.expression.expression) &&
	call.expression.expression.text === 'console';

const isMutatingMethod = (method: string): boolean =>
	MUTATING_SDK_METHODS.has(method) || method.startsWith('mcp__');

const LEDGER_ALLOWED_KEYS: Readonly<Record<string, { readonly allowed: string; readonly forbidden: ReadonlySet<string> }>> = {
	$logs: {
		allowed: 'level, text, run, automation, conversation, since, until, limit, after',
		forbidden: new Set(['where', 'fields', 'order_by'])
	},
	$runs: {
		allowed: 'id, automation, status, cause, since, until, limit, after',
		forbidden: new Set(['where', 'fields', 'order_by', 'state'])
	},
	$audit: {
		allowed: 'id, text, actor_id, category, action, status, model, record, run, since, until, limit, after',
		forbidden: new Set(['where', 'fields', 'order_by'])
	},
	$approvals: {
		allowed: 'model, ids, all',
		forbidden: new Set(['where', 'fields', 'limit', 'after', 'order_by'])
	}
};

function propKeyName(name: ts.PropertyName): string | undefined {
	if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
		return name.text;
	}
	return undefined;
}

function checkLedgerReadKeys(
	call: ts.CallExpression,
	scriptSf: ts.SourceFile,
	posOf: (sf: ts.SourceFile, start: number) => { readonly line: number; readonly column: number },
	diagnostics: CodeModeDiagnostic[],
	ledgerDiagnosticLines: Set<number>
): void {
	const firstArg = call.arguments[0];
	if (firstArg === undefined || !ts.isObjectLiteralExpression(firstArg)) return;
	const reqProp = firstArg.properties.find(
		(p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && propKeyName(p.name) === 'request'
	);
	if (reqProp === undefined || !ts.isObjectLiteralExpression(reqProp.initializer)) return;
	for (const rootProp of reqProp.initializer.properties) {
		if (!ts.isPropertyAssignment(rootProp) || !ts.isObjectLiteralExpression(rootProp.initializer)) continue;
		const rootName = propKeyName(rootProp.name);
		if (rootName === undefined) continue;
		const spec = LEDGER_ALLOWED_KEYS[rootName];
		if (spec === undefined) continue;
		for (const fieldProp of rootProp.initializer.properties) {
			if (!ts.isPropertyAssignment(fieldProp) && !ts.isShorthandPropertyAssignment(fieldProp)) continue;
			const key = propKeyName(fieldProp.name);
			if (key === undefined || !spec.forbidden.has(key)) continue;
			const { line, column } = posOf(scriptSf, fieldProp.getStart(scriptSf));
			ledgerDiagnosticLines.add(line);
			const extra =
				key === 'state' && rootName === '$runs'
					? " Use `status` instead of `state`."
					: key === 'where'
						? ' Pass flat filter keys directly (no `where` wrapper).'
						: '';
			diagnostics.push({
				code: 'code-mode/ledger-filter',
				severity: 'error',
				line,
				column,
				message: `Ledger '${rootName}' does not accept '${key}'.${extra} Allowed flat keys: ${spec.allowed}.`
			});
		}
	}
}

/** The method a `tools.<method>(…)` or `tools["<method>"](…)` call names; `undefined` for any other call. */
function toolsMethod(call: ts.CallExpression): string | undefined {
	const callee = call.expression;
	if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'tools')
		return callee.name.text;
	if (
		ts.isElementAccessExpression(callee) &&
		ts.isIdentifier(callee.expression) &&
		callee.expression.text === 'tools' &&
		ts.isStringLiteralLike(callee.argumentExpression)
	)
		return callee.argumentExpression.text;
	return undefined;
}

const propertyOf = (node: ts.Expression | undefined, key: string): ts.Expression | undefined =>
	node !== undefined && ts.isObjectLiteralExpression(node)
		? node.properties.find(
				(p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && propKeyName(p.name) === key
			)?.initializer
		: undefined;
const keysOf = (node: ts.Expression | undefined): string[] =>
	node !== undefined && ts.isObjectLiteralExpression(node)
		? node.properties.flatMap((p) => {
				const key = p.name === undefined ? undefined : propKeyName(p.name);
				return key === undefined ? [] : [key];
			})
		: [];
const textOf = (node: ts.Expression | undefined): string | undefined =>
	node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;

/** The names a `tools.<method>(…)` call uses: its automation, its act models, its read roots, its sync, else the method. */
function callNames(call: ts.CallExpression, method: string): readonly string[] {
	const input = call.arguments[0];
	switch (method) {
		case 'run': {
			const automation = textOf(propertyOf(input, 'automation'));
			return automation === undefined ? [] : [automation];
		}
		case 'act':
			return [
				...new Set(
					keysOf(propertyOf(input, 'acts')).flatMap((key) =>
						key.lastIndexOf('.') > 0 ? [key.slice(0, key.lastIndexOf('.'))] : []
					)
				)
			];
		case 'read':
			return keysOf(propertyOf(input, 'request')).filter((root) => !root.startsWith('$'));
		case 'sync': {
			const model = textOf(propertyOf(input, 'model')),
				sync = textOf(propertyOf(input, 'sync'));
			return model === undefined || sync === undefined ? [] : [`${model}.${sync}`];
		}
		default:
			return [method];
	}
}

/** The names the innermost `tools.<method>(…)` call around a position uses; `undefined` outside any. */
function namesAt(sf: ts.SourceFile, position: number): readonly string[] | undefined {
	let found: readonly string[] | undefined;
	const visit = (node: ts.Node): void => {
		if (position < node.getStart(sf) || position >= node.getEnd()) return;
		if (ts.isCallExpression(node)) {
			const method = toolsMethod(node);
			if (method !== undefined) found = callNames(node, method);
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return found;
}

function looksLikeCursorPagination(call: ts.CallExpression): boolean {
	return /\bafter\b/.test(call.getText());
}

const PROGRAM_CACHE_LIMIT = 16;

/** Creates a fast, cached TypeScript + AST static linter for Code Mode scripts. */
export function createTsCodeModeLinter(): (
	code: string,
	options: Parameters<CodeModeScriptLinter>[1]
) => CodeModeScriptLintResult {
	const programCache = new Map<string, { readonly dtsSf: ts.SourceFile; program: ts.Program }>();
	return (code, options): CodeModeScriptLintResult => {
		const wrapped = `async function __codeModeMain(input: CodeModeInput) {\n${code}\n}\n`;
		const scriptName = 'script.ts';
		const dtsName = 'sdk.d.ts';

		const scriptSf = ts.createSourceFile(scriptName, wrapped, ts.ScriptTarget.ES2024, true);
		const inputsDecl =
			options.inputNames !== undefined && options.inputNames.length > 0
				? `\ndeclare const inputs: { ${options.inputNames.map((name) => `readonly ${name}: string;`).join(' ')} };`
				: '';
		const dtsText = `${options.sdkDts}${inputsDecl}`;
		const cached = programCache.get(dtsText);
		let dtsSf: ts.SourceFile;
		if (cached !== undefined) {
			programCache.delete(dtsText);
			programCache.set(dtsText, cached);
			dtsSf = cached.dtsSf;
		} else {
			dtsSf = ts.createSourceFile(dtsName, dtsText, ts.ScriptTarget.ES2024, true);
		}

		const host: ts.CompilerHost = {
			getSourceFile: (fileName) => {
				if (fileName === scriptName) return scriptSf;
				if (fileName === dtsName) return dtsSf;
				return loadLibFile(fileName);
			},
			getDefaultLibFileName: () => 'lib.es2024.d.ts',
			writeFile: () => undefined,
			getCurrentDirectory: () => '/',
			getCanonicalFileName: (f) => f,
			useCaseSensitiveFileNames: () => true,
			getNewLine: () => '\n',
			fileExists: (fileName) =>
				fileName === scriptName || fileName === dtsName || loadLibFile(fileName) !== undefined,
			readFile: () => undefined
		};

		const program = ts.createProgram(
			[dtsName, scriptName],
			COMPILER_OPTIONS,
			host,
			cached?.program
		);
		if (cached !== undefined) {
			cached.program = program;
		} else {
			if (programCache.size >= PROGRAM_CACHE_LIMIT) {
				const oldest = programCache.keys().next().value;
				if (oldest !== undefined) programCache.delete(oldest);
			}
			programCache.set(dtsText, { dtsSf, program });
		}

		const diagnostics: CodeModeDiagnostic[] = [];
		const ledgerDiagnosticLines = new Set<number>();
		const posOf = (sf: ts.SourceFile, start: number) => {
			const lc = sf.getLineAndCharacterOfPosition(start);
			return { line: Math.max(1, lc.line), column: lc.character + 1 };
		};

		// 1. TypeScript syntax & semantic diagnostics
		const tsDiagnostics: CodeModeDiagnostic[] = [];
		const checker = program.getTypeChecker();
		for (const d of [
			...program.getSyntacticDiagnostics(scriptSf),
			...program.getSemanticDiagnostics(scriptSf)
		]) {
			const flat = ts.flattenDiagnosticMessageText(d.messageText, ' ');
			if (
				untypedValue(d.code, flat) ||
				mixedArithmetic(checker, scriptSf, d) ||
				openAccess(checker, scriptSf, d) ||
				untypedSpread(checker, scriptSf, d)
			)
				continue;
			const message = widened(flat)
				? `${flat} (A value declared apart from its call widens to string: write it inline in the call, or add \`as const\`.)`
				: flat;
			const { line, column } = posOf(scriptSf, d.start ?? 0);
			const names = namesAt(scriptSf, d.start ?? 0);
			tsDiagnostics.push({
				code: `TS${d.code}`,
				severity: 'error',
				line,
				column,
				message,
				...(names === undefined || names.length === 0 ? {} : { names })
			});
		}

		// `input` is the script's own input: a variable of that name redeclares it, and every error after follows from that
		const shadow = tsDiagnostics.find((d) => d.code === 'TS2300' && d.message.includes("'input'"));
		if (shadow !== undefined)
			tsDiagnostics.splice(0, tsDiagnostics.length, {
				...shadow,
				message:
					"'input' already names this script's own input (input.files): call your variable something else."
			});

		// 2. Custom AST lint rules
		const mainFn = scriptSf.statements[0];
		let implicitFinalExpr: { readonly start: number; readonly end: number } | undefined;
		if (mainFn !== undefined && ts.isFunctionDeclaration(mainFn) && mainFn.body !== undefined) {
			let hasTopLevelReturn = false;
			let hasConsoleLog = false;
			const mutationSites: { readonly method: string; readonly line: number; readonly column: number }[] = [];

			const visit = (node: ts.Node, loopDepth: number, fnDepth: number): void => {
				const nextLoop = loopDepth + (isLoopNode(node) || isLoopCallback(node) ? 1 : 0);
				const isInnerFn =
					node !== mainFn &&
					(ts.isFunctionDeclaration(node) ||
						ts.isFunctionExpression(node) ||
						ts.isArrowFunction(node) ||
						ts.isMethodDeclaration(node));
				const nextFn = fnDepth + (isInnerFn ? 1 : 0);

				if (ts.isReturnStatement(node) && fnDepth === 0) {
					hasTopLevelReturn = true;
				}

				if (
					ts.isIdentifier(node) &&
					FORBIDDEN_GLOBALS.has(node.text) &&
					!(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
					!(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
					!(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
					!(ts.isParameter(node.parent) && node.parent.name === node)
				) {
					const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
					diagnostics.push({
						code: 'code-mode/forbidden-global',
						severity: 'error',
						line,
						column,
						message: `'${node.text}' is not available in the isolate; use \`tools.*\`${options.http ? ' or `http()`' : ''}.`
					});
				}

				// `http` is declared to whoever may use it, but a script has it only when its run_js call passes `http`
				if (
					!options.http &&
					ts.isCallExpression(node) &&
					ts.isIdentifier(node.expression) &&
					node.expression.text === 'http'
				) {
					const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
					diagnostics.push({
						code: 'code-mode/http-not-enabled',
						severity: 'error',
						line,
						column,
						message:
							'This script has no `http`: pass `http: true` to run_js for GET and HEAD, or `http: "send"` for other methods (each send asks the person).'
					});
				}

				// Block globalThis/window/self bypasses of forbidden globals (e.g., globalThis.eval, globalThis['Function'])
				if (
					ts.isPropertyAccessExpression(node) &&
					ts.isIdentifier(node.expression) &&
					(node.expression.text === 'globalThis' ||
						node.expression.text === 'window' ||
						node.expression.text === 'self') &&
					FORBIDDEN_GLOBALS.has(node.name.text)
				) {
					const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
					diagnostics.push({
						code: 'code-mode/forbidden-global',
						severity: 'error',
						line,
						column,
						message: `Accessing '${node.expression.text}.${node.name.text}' is forbidden in the isolate.`
					});
				}
				if (
					ts.isElementAccessExpression(node) &&
					ts.isIdentifier(node.expression) &&
					(node.expression.text === 'globalThis' ||
						node.expression.text === 'window' ||
						node.expression.text === 'self') &&
					ts.isStringLiteral(node.argumentExpression) &&
					FORBIDDEN_GLOBALS.has(node.argumentExpression.text)
				) {
					const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
					diagnostics.push({
						code: 'code-mode/forbidden-global',
						severity: 'error',
						line,
						column,
						message: `Accessing '${node.expression.text}[${JSON.stringify(node.argumentExpression.text)}]' is forbidden in the isolate.`
					});
				}

				// Block dynamic import(...) and constructor.constructor(...) Function-escape attempts
				if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
					const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
					diagnostics.push({
						code: 'code-mode/no-dynamic-import',
						severity: 'error',
						line,
						column,
						message: 'Dynamic `import()` is forbidden in Code Mode scripts; use `tools.*`.'
					});
				}
				if (
					ts.isPropertyAccessExpression(node) &&
					node.name.text === 'constructor' &&
					ts.isPropertyAccessExpression(node.expression) &&
					node.expression.name.text === 'constructor'
				) {
					const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
					diagnostics.push({
						code: 'code-mode/forbidden-global',
						severity: 'error',
						line,
						column,
						message: 'Chained `.constructor.constructor` is forbidden in the isolate.'
					});
				}

				// Block unbounded loops (`while (true)` / `for (;;)`) without an explicit break or return
				if (
					(ts.isWhileStatement(node) && node.expression.kind === ts.SyntaxKind.TrueKeyword) ||
					(ts.isForStatement(node) && node.condition === undefined)
				) {
					let hasExit = false;
					const scanExit = (n: ts.Node): void => {
						if (hasExit) return;
						if (ts.isBreakStatement(n) || ts.isReturnStatement(n) || ts.isThrowStatement(n)) {
							hasExit = true;
							return;
						}
						if (
							ts.isFunctionDeclaration(n) ||
							ts.isFunctionExpression(n) ||
							ts.isArrowFunction(n)
						)
							return;
						ts.forEachChild(n, scanExit);
					};
					scanExit(node.statement);
					if (!hasExit) {
						const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
						diagnostics.push({
							code: 'code-mode/no-unbounded-loop',
							severity: 'error',
							line,
							column,
							message: 'Unbounded loop without a `break` or `return` exit condition is forbidden.'
						});
					}
				}

				if (ts.isCatchClause(node) && node.block.statements.length === 0) {
					const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
					diagnostics.push({
						code: 'code-mode/no-empty-catch',
						severity: 'error',
						line,
						column,
						message:
							'Empty catch block silently swallows errors; surface or record errors explicitly.'
					});
				}

				if (ts.isCallExpression(node)) {
					if (isConsoleCall(node)) hasConsoleLog = true;
					const method = toolMethodOf(node);
					const isHttp = ts.isIdentifier(node.expression) && node.expression.text === 'http';
					if (method !== undefined || isHttp) {
						const { line, column } = posOf(scriptSf, node.getStart(scriptSf));
						if (ts.isExpressionStatement(node.parent)) {
							diagnostics.push({
								code: 'code-mode/no-floating-sdk-call',
								severity: 'error',
								line,
								column,
								message: `Call to '${method ? `tools.${method}` : 'http'}()' must be awaited, returned, or collected in Promise.all.`
							});
						}
						if (method !== undefined && isMutatingMethod(method)) {
							mutationSites.push({ method, line, column });
							if (loopDepth > 0) {
								diagnostics.push({
									code: 'code-mode/no-mutation-in-loop',
									severity: 'error',
									line,
									column,
									message: `Mutating call 'tools.${method}()' inside a loop is forbidden; batch rows into a single atomic 'tools.act({ acts: { ... } })' call.`
								});
							}
						}
						if (method === 'read') {
							checkLedgerReadKeys(node, scriptSf, posOf, diagnostics, ledgerDiagnosticLines);
						}
						if (method === 'read' && loopDepth > 0 && !looksLikeCursorPagination(node)) {
							diagnostics.push({
								code: 'code-mode/no-read-in-loop',
								severity: 'warning',
								line,
								column,
								message: `N+1 pattern: 'tools.read()' inside a loop without 'after' pagination; batch with an 'in' filter or multi-root request.`
							});
						}
					}
				}

				ts.forEachChild(node, (child) => visit(child, nextLoop, nextFn));
			};

			visit(mainFn.body, 0, 0);

			// OpenCode semantics: "Prefer an explicit `return`; if omitted, the final top-level expression becomes the result."
			const lastStmt = mainFn.body.statements.at(-1);
			if (!hasTopLevelReturn && lastStmt !== undefined && ts.isExpressionStatement(lastStmt)) {
				const isVoidConsole =
					ts.isCallExpression(lastStmt.expression) && isConsoleCall(lastStmt.expression);
				if (!isVoidConsole) {
					implicitFinalExpr = {
						start: lastStmt.expression.getStart(scriptSf),
						end: lastStmt.expression.getEnd()
					};
				}
			}

			if (!hasTopLevelReturn && implicitFinalExpr === undefined && !hasConsoleLog) {
				diagnostics.push({
					code: 'code-mode/must-return',
					severity: 'error',
					line: 1,
					column: 1,
					message:
						'Script must `return` a compact JSON result, end with a result expression, or log output.'
				});
			}

			if (options.allowMultiMutation === false && mutationSites.length > 1) {
				const second = mutationSites[1];
				if (second !== undefined) {
					diagnostics.push({
						code: 'code-mode/single-mutation-per-script',
						severity: 'error',
						line: second.line,
						column: second.column,
						message: `Found ${mutationSites.length} mutating tool calls (${mutationSites.map((s) => `tools.${s.method}`).join(', ')}); combine writes into one atomic 'tools.act({ acts })' call or split into separate steps so permission pause stays atomic.`
					});
				}
			}
		}

		const filteredTs = tsDiagnostics.filter(
			(d) =>
				!(
					d.code === 'TS2322' &&
					d.message.includes("not assignable to type 'never'") &&
					ledgerDiagnosticLines.has(d.line)
				)
		);
		const allDiagnostics = [...filteredTs, ...diagnostics];
		const errors = allDiagnostics.filter((d) => d.severity === 'error');
		const warnings = allDiagnostics.filter((d) => d.severity === 'warning');
		if (errors.length > 0) {
			return { ok: false, diagnostics: [...errors, ...warnings] };
		}

		const emitSource =
			implicitFinalExpr === undefined
				? wrapped
				: `${wrapped.slice(0, implicitFinalExpr.start)}return (${wrapped.slice(implicitFinalExpr.start, implicitFinalExpr.end)})${wrapped.slice(implicitFinalExpr.end)}`;

		const transpiled = ts.transpileModule(emitSource, {
			compilerOptions: {
				target: ts.ScriptTarget.ES2024,
				module: ts.ModuleKind.ESNext
			}
		});
		const out = transpiled.outputText;
		const open = out.indexOf('{');
		const close = out.lastIndexOf('}');
		const js = open >= 0 && close > open ? out.slice(open + 1, close).trim() : code;

		return { ok: true, js, warnings };
	};
}
