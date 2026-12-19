/// <reference types="node" />
// Code Mode AST safety/hygiene linter and TS→JS stripper over TypeScript 7's native AST (`@typescript/native`)
// and Rolldown's native `transformSync`. Zero TypeScript 5 dependency.
import { SyntaxKind, type CallExpression, type Expression, type Node, type PropertyName, type SourceFile } from '@typescript/native/unstable/ast';
import {
	isArrowFunction,
	isBinaryExpression,
	isBreakStatement,
	isCallExpression,
	isCatchClause,
	isDoStatement,
	isElementAccessExpression,
	isExpressionStatement,
	isForInStatement,
	isForOfStatement,
	isForStatement,
	isFunctionDeclaration,
	isFunctionExpression,
	isIdentifier,
	isMethodDeclaration,
	isNoSubstitutionTemplateLiteral,
	isObjectLiteralExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isReturnStatement,
	isShorthandPropertyAssignment,
	isSpreadAssignment,
	isSpreadElement,
	isStringLiteral,
	isThrowStatement,
	isVariableDeclaration,
	isWhileStatement
} from '@typescript/native/unstable/ast/is';
import { transformSync } from 'rolldown/experimental';
import type { ScriptDiagnostic } from '../../typing.ts';

/** Script methods that mutate state (enforced by no-mutation-in-loop & single-mutation-per-script). */
export const MUTATING_SDK_METHODS: ReadonlySet<string> = new Set([
	'act',
	'run',
	'decide',
	'settings',
	'sync'
]);

/** Node/host globals unavailable inside the Code Mode guest isolate. */
export const FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set([
	'require',
	'process',
	'fetch',
	'setTimeout',
	'setInterval',
	'setImmediate',
	'eval',
	'Function',
	'Buffer',
	'__dirname',
	'__filename'
]);

const LEDGER_ALLOWED_KEYS: Readonly<
	Record<string, { readonly allowed: string; readonly forbidden: ReadonlySet<string> }>
> = {
	$logs: {
		allowed: 'level, text, by, person, automation, envoy, connection, run, conversation, since, until, limit, after',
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

const stringTextOf = (node: Node): string | undefined =>
	isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;

const isLoopNode = (node: Node): boolean =>
	isForStatement(node) ||
	isForInStatement(node) ||
	isForOfStatement(node) ||
	isWhileStatement(node) ||
	isDoStatement(node);

const isLoopCallback = (node: Node, parent: Node | undefined): boolean => {
	if (!isArrowFunction(node) && !isFunctionExpression(node)) return false;
	if (parent === undefined || !isCallExpression(parent)) return false;
	if (!isPropertyAccessExpression(parent.expression)) return false;
	const method = parent.expression.name.text;
	return method === 'forEach' || method === 'map' || method === 'flatMap';
};

const isParameterNode = (node: Node | undefined): node is Node & { readonly name: Node } =>
	node !== undefined && node.kind === SyntaxKind.Parameter && 'name' in node;

function propKeyName(name: PropertyName | undefined): string | undefined {
	if (name === undefined) return undefined;
	if (isIdentifier(name) || isStringLiteral(name) || isNoSubstitutionTemplateLiteral(name)) {
		return name.text;
	}
	return undefined;
}

function toolMethodOf(call: CallExpression): string | undefined {
	const expr = call.expression;
	if (
		isPropertyAccessExpression(expr) &&
		isIdentifier(expr.expression) &&
		expr.expression.text === 'tools'
	) {
		return expr.name.text;
	}
	if (
		isElementAccessExpression(expr) &&
		isIdentifier(expr.expression) &&
		expr.expression.text === 'tools' &&
		isStringLiteral(expr.argumentExpression)
	) {
		return expr.argumentExpression.text;
	}
	if (isIdentifier(expr) && expr.text === 'tool' && call.arguments.length >= 1) {
		const first = call.arguments[0];
		if (first !== undefined && isStringLiteral(first)) return first.text;
	}
	return undefined;
}

function toolsMethod(call: CallExpression): string | undefined {
	const callee = call.expression;
	if (
		isPropertyAccessExpression(callee) &&
		isIdentifier(callee.expression) &&
		callee.expression.text === 'tools'
	) {
		return callee.name.text;
	}
	if (
		isElementAccessExpression(callee) &&
		isIdentifier(callee.expression) &&
		callee.expression.text === 'tools'
	) {
		return stringTextOf(callee.argumentExpression);
	}
	return undefined;
}

const isConsoleCall = (call: CallExpression): boolean =>
	isPropertyAccessExpression(call.expression) &&
	isIdentifier(call.expression.expression) &&
	call.expression.expression.text === 'console';

const isMutatingMethod = (method: string): boolean =>
	MUTATING_SDK_METHODS.has(method) || method.startsWith('mcp__');

const propertyOf = (node: Expression | undefined, key: string): Expression | undefined => {
	if (node === undefined || !isObjectLiteralExpression(node)) return undefined;
	for (const p of node.properties) {
		if (isPropertyAssignment(p) && propKeyName(p.name) === key) return p.initializer;
	}
	return undefined;
};

const keysOf = (node: Expression | undefined): string[] =>
	node !== undefined && isObjectLiteralExpression(node)
		? node.properties.flatMap((p) => {
				const key = 'name' in p ? propKeyName(p.name) : undefined;
				return key === undefined ? [] : [key];
			})
		: [];

const textOf = (node: Expression | undefined): string | undefined =>
	node === undefined ? undefined : stringTextOf(node);

function callNames(call: CallExpression, method: string): readonly string[] {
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

/** 1-based line and column in the user's inline script (line 1 of the wrapper is `async function __codeModeMain`). */
export const scriptLineCol = (
	text: string,
	offset: number
): { readonly line: number; readonly column: number } => {
	const before = text.slice(0, Math.max(0, offset)).split('\n');
	return {
		line: Math.max(1, before.length - 1),
		column: (before.at(-1) ?? '').length + 1
	};
};

/** The workspace names the innermost `tools.<method>(…)` call around `offset` references. */
export function namesAtOffset(sf: SourceFile, offset: number): readonly string[] | undefined {
	let found: readonly string[] | undefined;
	const visit = (node: Node): void => {
		const start = node.getStart(sf),
			end = node.getEnd();
		if (offset < start || offset >= end) return;
		if (isCallExpression(node)) {
			const method = toolsMethod(node);
			if (method !== undefined) found = callNames(node, method);
		}
		node.forEachChild((child) => {
			visit(child);
		});
	};
	visit(sf);
	return found;
}

/** A literal declared apart from its call widened to `string` against a literal union. */
export const isWidenedLiteralMessage = (message: string): boolean =>
	/Type 'string(\[\])?' is not assignable to type '(\(?"|"[^"]*" \|)/.test(message) ||
	(/is not assignable to/.test(message) && /\{ [a-z_]+: string(\[\])?;/.test(message));

function checkLedgerReadKeys(
	call: CallExpression,
	sf: SourceFile,
	diagnostics: ScriptDiagnostic[],
	ledgerDiagnosticLines: Set<number>
): void {
	const firstArg = call.arguments[0];
	if (firstArg === undefined || !isObjectLiteralExpression(firstArg)) return;
	const reqProp = firstArg.properties.find(
		(p) => isPropertyAssignment(p) && propKeyName(p.name) === 'request'
	);
	if (reqProp === undefined || !isPropertyAssignment(reqProp) || !isObjectLiteralExpression(reqProp.initializer))
		return;
	for (const rootProp of reqProp.initializer.properties) {
		if (!isPropertyAssignment(rootProp) || !isObjectLiteralExpression(rootProp.initializer)) continue;
		const rootName = propKeyName(rootProp.name);
		if (rootName === undefined) continue;
		const spec = LEDGER_ALLOWED_KEYS[rootName];
		if (spec === undefined) continue;
		for (const fieldProp of rootProp.initializer.properties) {
			if (!isPropertyAssignment(fieldProp) && !isShorthandPropertyAssignment(fieldProp)) continue;
			const key = propKeyName(fieldProp.name);
			if (key === undefined || !spec.forbidden.has(key)) continue;
			const { line, column } = scriptLineCol(sf.text, fieldProp.getStart(sf));
			ledgerDiagnosticLines.add(line);
			const extra =
				key === 'state' && rootName === '$runs'
					? ' Use `status` instead of `state`.'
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

/** Result of running Code Mode AST safety and hygiene rules over a parsed TS 7 source file. */
export type AstLintOutcome = {
	readonly diagnostics: readonly ScriptDiagnostic[];
	readonly ledgerDiagnosticLines: ReadonlySet<number>;
	readonly implicitFinalExpr?: { readonly start: number; readonly end: number };
};

/** Runs all Code Mode AST safety/hygiene rules directly over a TS 7 `SourceFile`. */
export function lintScriptAst(
	sf: SourceFile,
	options: { readonly http: boolean; readonly allowMultiMutation?: boolean }
): AstLintOutcome {
	const diagnostics: ScriptDiagnostic[] = [];
	const ledgerDiagnosticLines = new Set<number>();
	const posOf = (offset: number) => scriptLineCol(sf.text, offset);

	const mainFn = sf.statements[0];
	let implicitFinalExpr: { readonly start: number; readonly end: number } | undefined;
	if (mainFn !== undefined && isFunctionDeclaration(mainFn) && mainFn.body !== undefined) {
		let hasTopLevelReturn = false;
		let hasConsoleLog = false;
		const mutationSites: { readonly method: string; readonly line: number; readonly column: number }[] = [];

		const visit = (node: Node, parent: Node | undefined, loopDepth: number, fnDepth: number): void => {
			const nextLoop = loopDepth + (isLoopNode(node) || isLoopCallback(node, parent) ? 1 : 0);
			const isInnerFn =
				node !== mainFn &&
				(isFunctionDeclaration(node) ||
					isFunctionExpression(node) ||
					isArrowFunction(node) ||
					isMethodDeclaration(node));
			const nextFn = fnDepth + (isInnerFn ? 1 : 0);

			if (isReturnStatement(node) && fnDepth === 0) {
				hasTopLevelReturn = true;
			}

			if (
				isIdentifier(node) &&
				FORBIDDEN_GLOBALS.has(node.text) &&
				!(parent !== undefined && isPropertyAccessExpression(parent) && parent.name === node) &&
				!(parent !== undefined && isPropertyAssignment(parent) && parent.name === node) &&
				!(parent !== undefined && isVariableDeclaration(parent) && parent.name === node) &&
				!(isParameterNode(parent) && parent.name === node)
			) {
				const { line, column } = posOf(node.getStart(sf));
				diagnostics.push({
					code: 'code-mode/forbidden-global',
					severity: 'error',
					line,
					column,
					message: `'${node.text}' is not available in the isolate; use \`tools.*\`${options.http ? ' or `http()`' : ''}.`
				});
			}

			if (
				!options.http &&
				isCallExpression(node) &&
				isIdentifier(node.expression) &&
				node.expression.text === 'http'
			) {
				const { line, column } = posOf(node.getStart(sf));
				diagnostics.push({
					code: 'code-mode/http-not-enabled',
					severity: 'error',
					line,
					column,
					message:
						'This script has no `http`: pass `http: true` to run_js for GET and HEAD, or `http: "send"` for other methods (each send asks the person).'
				});
			}

			if (
				isPropertyAccessExpression(node) &&
				isIdentifier(node.expression) &&
				(node.expression.text === 'globalThis' ||
					node.expression.text === 'window' ||
					node.expression.text === 'self') &&
				FORBIDDEN_GLOBALS.has(node.name.text)
			) {
				const { line, column } = posOf(node.getStart(sf));
				diagnostics.push({
					code: 'code-mode/forbidden-global',
					severity: 'error',
					line,
					column,
					message: `Accessing '${node.expression.text}.${node.name.text}' is forbidden in the isolate.`
				});
			}

			if (
				isElementAccessExpression(node) &&
				isIdentifier(node.expression) &&
				(node.expression.text === 'globalThis' ||
					node.expression.text === 'window' ||
					node.expression.text === 'self') &&
				isStringLiteral(node.argumentExpression) &&
				FORBIDDEN_GLOBALS.has(node.argumentExpression.text)
			) {
				const { line, column } = posOf(node.getStart(sf));
				diagnostics.push({
					code: 'code-mode/forbidden-global',
					severity: 'error',
					line,
					column,
					message: `Accessing '${node.expression.text}[${JSON.stringify(node.argumentExpression.text)}]' is forbidden in the isolate.`
				});
			}

			if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
				const { line, column } = posOf(node.getStart(sf));
				diagnostics.push({
					code: 'code-mode/no-dynamic-import',
					severity: 'error',
					line,
					column,
					message: 'Dynamic `import()` is forbidden in Code Mode scripts; use `tools.*`.'
				});
			}

			if (
				isPropertyAccessExpression(node) &&
				node.name.text === 'constructor' &&
				isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === 'constructor'
			) {
				const { line, column } = posOf(node.getStart(sf));
				diagnostics.push({
					code: 'code-mode/forbidden-global',
					severity: 'error',
					line,
					column,
					message: 'Chained `.constructor.constructor` is forbidden in the isolate.'
				});
			}

			if (
				(isWhileStatement(node) && node.expression.kind === SyntaxKind.TrueKeyword) ||
				(isForStatement(node) && node.condition === undefined)
			) {
				let hasExit = false;
				const scanExit = (n: Node): void => {
					if (hasExit) return;
					if (isBreakStatement(n) || isReturnStatement(n) || isThrowStatement(n)) {
						hasExit = true;
						return;
					}
					if (isFunctionDeclaration(n) || isFunctionExpression(n) || isArrowFunction(n)) return;
					n.forEachChild((c) => {
						scanExit(c);
					});
				};
				scanExit(node.statement);
				if (!hasExit) {
					const { line, column } = posOf(node.getStart(sf));
					diagnostics.push({
						code: 'code-mode/no-unbounded-loop',
						severity: 'error',
						line,
						column,
						message: 'Unbounded loop without a `break` or `return` exit condition is forbidden.'
					});
				}
			}

			if (isCatchClause(node) && node.block.statements.length === 0) {
				const { line, column } = posOf(node.getStart(sf));
				diagnostics.push({
					code: 'code-mode/no-empty-catch',
					severity: 'error',
					line,
					column,
					message:
						'Empty catch block silently swallows errors; surface or record errors explicitly.'
				});
			}

			if (isCallExpression(node)) {
				if (isConsoleCall(node)) hasConsoleLog = true;
				const method = toolMethodOf(node);
				const isHttp = isIdentifier(node.expression) && node.expression.text === 'http';
				if (method !== undefined || isHttp) {
					const { line, column } = posOf(node.getStart(sf));
					if (parent !== undefined && isExpressionStatement(parent)) {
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
						checkLedgerReadKeys(node, sf, diagnostics, ledgerDiagnosticLines);
					}
					if (
						method === 'read' &&
						loopDepth > 0 &&
						!/\bafter\b/.test(sf.text.slice(node.getStart(sf), node.getEnd()))
					) {
						diagnostics.push({
							code: 'code-mode/no-read-in-loop',
							severity: 'warning',
							line,
							column,
							message:
								"N+1 pattern: 'tools.read()' inside a loop without 'after' pagination; batch with an 'in' filter or multi-root request."
						});
					}
				}
			}

			node.forEachChild((child) => {
				visit(child, node, nextLoop, nextFn);
			});
		};

		visit(mainFn.body, mainFn, 0, 0);

		const lastStmt = mainFn.body.statements.at(-1);
		if (!hasTopLevelReturn && lastStmt !== undefined && isExpressionStatement(lastStmt)) {
			const isVoidConsole =
				isCallExpression(lastStmt.expression) && isConsoleCall(lastStmt.expression);
			if (!isVoidConsole) {
				implicitFinalExpr = {
					start: lastStmt.expression.getStart(sf),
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

	return {
		diagnostics,
		ledgerDiagnosticLines,
		...(implicitFinalExpr === undefined ? {} : { implicitFinalExpr })
	};
}

/** Whether a TS-formatted type string represents dynamic untyped JSON (`Json`, `input.*`, or expanded `Json` union). */
export const isDynamicJsonTypeString = (typeStr: string): boolean => {
	const t = typeStr.trim();
	return (
		t === 'Json' ||
		t === '__Json' ||
		t === 'readonly CodeModeInputFile[] | Json' ||
		t === 'Json | readonly CodeModeInputFile[]' ||
		(t.includes('readonly Json[]') && t.includes('{ readonly [key: string]: Json; }'))
	);
};

const extractQuotedAfter = (message: string, prefix: string): string | undefined => {
	const idx = message.indexOf(prefix);
	if (idx < 0) return undefined;
	const start = idx + prefix.length;
	const end = message.indexOf("'", start);
	return end > start ? message.slice(start, end) : undefined;
};

/**
 * A value the script left untyped (`const out = {}`, an `unknown` variable, or dynamic runtime `Json` from `input.*`
 * or an untyped host/MCP tool) states no API contract and runs as plain JS; only what the API declares is held to its types.
 */
export const isUntypedValueDiagnostic = (code: number, message: string): boolean => {
	if (code === 18046 || code === 2571) return true;
	if (code === 2339 || code === 2551) {
		const target = extractQuotedAfter(message, "on type '");
		return target !== undefined && (target === '{}' || target === 'unknown' || isDynamicJsonTypeString(target));
	}
	if (code === 2322 || code === 2345) {
		const src =
			extractQuotedAfter(message, "Argument of type '") ?? extractQuotedAfter(message, "Type '");
		return src !== undefined && isDynamicJsonTypeString(src);
	}
	if (code === 2365) {
		const left = extractQuotedAfter(message, "types '");
		const right = extractQuotedAfter(message, "and '");
		return (
			(left !== undefined && (left === '{}' || left === 'unknown' || isDynamicJsonTypeString(left))) ||
			(right !== undefined && (right === '{}' || right === 'unknown' || isDynamicJsonTypeString(right)))
		);
	}
	return false;
};

/** The innermost AST node covering `[start, end]`. */
function nodeAtSpan(sf: SourceFile, start: number, end: number): Node | undefined {
	const covering = (node: Node): Node | undefined => {
		if (node.getStart(sf) > start || node.getEnd() < end) return undefined;
		let deeper: Node | undefined;
		node.forEachChild((child) => {
			if (deeper === undefined) deeper = covering(child);
		});
		return deeper ?? node;
	};
	return covering(sf);
}

/** Source offset of the spread operand for TS2698 (`Spread types may only be created from object types`). */
export function spreadTargetOffset(sf: SourceFile, start: number, end: number): number | undefined {
	const node = nodeAtSpan(sf, start, end);
	if (node === undefined) return undefined;
	const target = isSpreadAssignment(node) || isSpreadElement(node) ? node.expression : node;
	return target.getStart(sf);
}

/** Source offsets of arithmetic operand(s) for TS2362/TS2363/TS2365. */
export function arithmeticOperandOffsets(
	sf: SourceFile,
	start: number,
	end: number
): readonly number[] {
	const node = nodeAtSpan(sf, start, end);
	if (node === undefined) return [];
	return isBinaryExpression(node)
		? [node.left.getStart(sf), node.right.getStart(sf)]
		: [node.getStart(sf)];
}

/** Strips TypeScript types from the wrapped Code Mode script into ES2024 JS body text via Rolldown's native transformer. */
export function stripScriptToJs(
	wrapped: string,
	fallbackCode: string,
	implicitFinalExpr?: { readonly start: number; readonly end: number }
): string {
	const emitSource =
		implicitFinalExpr === undefined
			? wrapped
			: `${wrapped.slice(0, implicitFinalExpr.start)}return (${wrapped.slice(implicitFinalExpr.start, implicitFinalExpr.end)})${wrapped.slice(implicitFinalExpr.end)}`;
	const transformed = transformSync('script.ts', emitSource, {
		lang: 'ts',
		target: 'es2024'
	});
	const out = transformed.code;
	const open = out.indexOf('{');
	const close = out.lastIndexOf('}');
	return open >= 0 && close > open ? out.slice(open + 1, close).trim() : fallbackCode;
}
