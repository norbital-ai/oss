// AST lint rules run by `fuselage check` and the lint step of oss and Colony (`lint.ts`) over every TypeScript module
// and Svelte `<script>` block `asserted` names. Includes the type-assertion rules (no `!` and no `as` cast except
// `as const`) plus P0/P1 reliability and Effect workflow guardrails, with reasoned allow-comment support:
// `// fuselage-check:allow <rule> -- <reason>` or `// repository-health:allow <rule> -- <reason>`.
import ts from 'typescript';

const SCRIPT = /(<script\b[^>]*>)([\s\S]*?)<\/script>/g;
const TEST_PATH = /(^|\/)tests\/|\.(test|spec)\.[cm]?[jt]s$/;
const ALLOW_DIRECTIVE =
	/(?<![\w-])(?:fuselage-check|repository-health):allow\s+([a-z][a-z0-9-]*)\s+--\s+(\S.*)/;
const COUPLED_STATE_NAME =
	/^(?:is|has)?(?:loading|busy|saving|submitting|sending|pending|error|failed|err|open|sent|loaded|ready|editing|previewing|deleting|uploading|streaming)$/i;
const DISCRIMINATOR_NAMES: ReadonlySet<string> = new Set([
	'status',
	'state',
	'kind',
	'mode',
	'phase',
	'type'
]);
const EFFECT_WORKFLOW_METHODS: ReadonlySet<string> = new Set([
	'gen',
	'fn',
	'fnUntraced',
	'fnUntracedEager'
]);
const LOG_OR_TAP_MEMBERS: ReadonlySet<string> = new Set([
	'tapCause',
	'tapError',
	'logWarning',
	'logError',
	'logInfo',
	'logDebug'
]);
const TAP_ERROR_MEMBERS: ReadonlySet<string> = new Set(['tapCause', 'tapError']);

interface CommentInfo {
	readonly pos: number;
	readonly end: number;
	readonly startLine: number;
	readonly endLine: number;
	readonly rules: ReadonlySet<string>;
}

const computeLineStarts = (code: string): readonly number[] => {
	const starts = [0];
	for (let i = 0; i < code.length; i++) {
		if (code.charCodeAt(i) === 10) starts.push(i + 1);
	}
	return starts;
};

const parseCommentRules = (text: string, kind: ts.SyntaxKind): ReadonlySet<string> => {
	const rules = new Set<string>();
	const body =
		kind === ts.SyntaxKind.SingleLineCommentTrivia
			? text.slice(2)
			: text.slice(2, text.endsWith('*/') ? -2 : undefined);
	for (const rawLine of body.split('\n')) {
		const cleaned = rawLine.replace(/^\s*\*\s?/, '');
		const match = ALLOW_DIRECTIVE.exec(cleaned);
		if (match?.[1] !== undefined) rules.add(match[1]);
	}
	return rules;
};

const collectComments = (file: ts.SourceFile, code: string): readonly CommentInfo[] => {
	const seen = new Set<number>();
	const comments: CommentInfo[] = [];
	const add = (ranges: readonly ts.CommentRange[] | undefined) => {
		if (ranges === undefined) return;
		for (const range of ranges) {
			if (seen.has(range.pos)) continue;
			seen.add(range.pos);
			comments.push({
				pos: range.pos,
				end: range.end,
				startLine: file.getLineAndCharacterOfPosition(range.pos).line,
				endLine: file.getLineAndCharacterOfPosition(range.end).line,
				rules: parseCommentRules(code.slice(range.pos, range.end), range.kind)
			});
		}
	};
	const walk = (node: ts.Node): void => {
		add(ts.getLeadingCommentRanges(code, node.getFullStart()));
		add(ts.getTrailingCommentRanges(code, node.getEnd()));
		for (const child of node.getChildren(file)) walk(child);
	};
	walk(file);
	comments.sort((a, b) => a.pos - b.pos);
	return comments;
};

const isCommentOnlyLine = (
	code: string,
	starts: readonly number[],
	lineIdx: number,
	lineComments: readonly CommentInfo[]
): boolean => {
	if (lineComments.length === 0) return false;
	const start = starts[lineIdx];
	if (start === undefined) return false;
	const nextStart = starts[lineIdx + 1];
	const end = nextStart ?? code.length;
	let cursor = start;
	for (const comment of lineComments) {
		const segEnd = Math.min(comment.pos, end);
		if (segEnd > cursor && code.slice(cursor, segEnd).trim().length > 0) return false;
		cursor = Math.max(cursor, Math.min(comment.end, end));
	}
	return cursor >= end || code.slice(cursor, end).trim().length === 0;
};

const unwrapParens = (expr: ts.Expression): ts.Expression => {
	let current = expr;
	while (ts.isParenthesizedExpression(current)) current = current.expression;
	return current;
};

const unwrapTypeParens = (typeNode: ts.TypeNode): ts.TypeNode => {
	let current = typeNode;
	while (ts.isParenthesizedTypeNode(current)) current = current.type;
	return current;
};

const isMemberAccess = (node: ts.Node, objectName: string, memberName: string): boolean =>
	ts.isPropertyAccessExpression(node) &&
	ts.isIdentifier(node.expression) &&
	node.expression.text === objectName &&
	node.name.text === memberName;

const isFunctionNode = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
	ts.isFunctionDeclaration(node) ||
	ts.isFunctionExpression(node) ||
	ts.isArrowFunction(node) ||
	ts.isMethodDeclaration(node) ||
	ts.isGetAccessorDeclaration(node) ||
	ts.isSetAccessorDeclaration(node) ||
	ts.isConstructorDeclaration(node);

const isEffectWorkflowCallback = (fn: ts.FunctionLikeDeclaration): boolean => {
	let target: ts.Node = fn;
	while (target.parent !== undefined && ts.isParenthesizedExpression(target.parent)) {
		target = target.parent;
	}
	const parent: ts.Node | undefined = target.parent;
	if (parent === undefined || !ts.isCallExpression(parent)) return false;

	const callee = parent.expression;
	const arg0 = parent.arguments[0];
	const arg1 = parent.arguments[1];

	// Direct: Effect.gen(fn), Effect.gen(self, function* () {}), Effect.fn(fn), Effect.fnUntraced(fn), Effect.fnUntracedEager(fn)
	if (
		ts.isPropertyAccessExpression(callee) &&
		ts.isIdentifier(callee.expression) &&
		callee.expression.text === 'Effect' &&
		EFFECT_WORKFLOW_METHODS.has(callee.name.text)
	) {
		if (target === arg0) return true;
		if (
			callee.name.text === 'gen' &&
			target === arg1 &&
			ts.isFunctionExpression(fn) &&
			fn.asteriskToken !== undefined
		) {
			return true;
		}
		return false;
	}

	// Curried: Effect.fn('span')(function* () {}, ...)
	if (
		ts.isCallExpression(callee) &&
		ts.isPropertyAccessExpression(callee.expression) &&
		ts.isIdentifier(callee.expression.expression) &&
		callee.expression.expression.text === 'Effect' &&
		callee.expression.name.text !== 'gen' &&
		EFFECT_WORKFLOW_METHODS.has(callee.expression.name.text) &&
		target === arg0
	) {
		return true;
	}

	return false;
};

const innermostEnclosingFunction = (node: ts.Node): ts.FunctionLikeDeclaration | undefined => {
	let current: ts.Node | undefined = node.parent;
	while (current !== undefined) {
		if (isFunctionNode(current)) return current;
		current = current.parent;
	}
	return undefined;
};

const isInsideEffectWorkflow = (node: ts.Node): boolean => {
	const enclosing = innermostEnclosingFunction(node);
	return enclosing !== undefined && isEffectWorkflowCallback(enclosing);
};

const isInsideSameFunctionLoop = (node: ts.Node): boolean => {
	let current: ts.Node | undefined = node.parent;
	while (current !== undefined) {
		if (isFunctionNode(current)) return false;
		if (
			ts.isForStatement(current) ||
			ts.isForOfStatement(current) ||
			ts.isForInStatement(current) ||
			ts.isWhileStatement(current) ||
			ts.isDoStatement(current)
		) {
			return true;
		}
		current = current.parent;
	}
	return false;
};

const importsFromEffect = (file: ts.SourceFile): boolean => {
	for (const stmt of file.statements) {
		if (
			ts.isImportDeclaration(stmt) &&
			ts.isStringLiteral(stmt.moduleSpecifier) &&
			(stmt.moduleSpecifier.text === 'effect' || stmt.moduleSpecifier.text.startsWith('effect/'))
		) {
			return true;
		}
	}
	return false;
};

const referencesIdentifier = (root: ts.Node, name: string): boolean => {
	let found = false;
	const walk = (node: ts.Node): void => {
		if (found) return;
		if (ts.isIdentifier(node) && node.text === name) {
			const parent = node.parent;
			if (
				parent !== undefined &&
				((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
					(ts.isPropertyAssignment(parent) && parent.name === node))
			) {
				return;
			}
			found = true;
			return;
		}
		ts.forEachChild(node, walk);
	};
	walk(root);
	return found;
};

const isEffectSucceedOrVoid = (expr: ts.Expression): boolean => {
	const unwrapped = unwrapParens(expr);
	if (isMemberAccess(unwrapped, 'Effect', 'void')) return true;
	return ts.isCallExpression(unwrapped) && isMemberAccess(unwrapped.expression, 'Effect', 'succeed');
};

const isSwallowingCatchHandler = (handler: ts.Expression): boolean => {
	const fn = unwrapParens(handler);
	if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;

	let returnExpr: ts.Expression | undefined;
	if (ts.isBlock(fn.body)) {
		if (fn.body.statements.length !== 1) return false;
		const only = fn.body.statements[0];
		if (only === undefined || !ts.isReturnStatement(only) || only.expression === undefined) {
			return false;
		}
		returnExpr = only.expression;
	} else {
		returnExpr = fn.body;
	}

	if (!isEffectSucceedOrVoid(returnExpr)) return false;

	if (fn.parameters.length === 0) return true;
	const firstParam = fn.parameters[0];
	if (firstParam === undefined || !ts.isIdentifier(firstParam.name)) return false;
	const paramName = firstParam.name.text;
	return paramName.startsWith('_') || !referencesIdentifier(returnExpr, paramName);
};

const subtreeContainsEffectMember = (root: ts.Node, members: ReadonlySet<string>): boolean => {
	let found = false;
	const walk = (node: ts.Node): void => {
		if (found) return;
		if (
			ts.isPropertyAccessExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === 'Effect' &&
			members.has(node.name.text)
		) {
			found = true;
			return;
		}
		ts.forEachChild(node, walk);
	};
	walk(root);
	return found;
};

const targetHasErrorLogging = (root: ts.Node): boolean => {
	let found = false;
	const walk = (node: ts.Node): void => {
		if (found) return;
		// Do not treat Effect.log* inside an unrelated Effect.gen/fn body as error logging for an outer swallow
		if (isFunctionNode(node) && isEffectWorkflowCallback(node)) return;
		if (
			ts.isPropertyAccessExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === 'Effect' &&
			TAP_ERROR_MEMBERS.has(node.name.text)
		) {
			found = true;
			return;
		}
		// Chained `.pipe(...)` receiver: check its pipe operator arguments for tapCause/tapError/log*
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			node.expression.name.text === 'pipe'
		) {
			for (const arg of node.arguments) {
				if (subtreeContainsEffectMember(arg, LOG_OR_TAP_MEMBERS)) {
					found = true;
					return;
				}
			}
			walk(node.expression.expression);
			return;
		}
		ts.forEachChild(node, walk);
	};
	walk(root);
	return found;
};

const findArgumentIndex = (args: ts.NodeArray<ts.Expression>, target: ts.Node): number => {
	for (let i = 0; i < args.length; i++) {
		if (args[i] === target) return i;
	}
	return -1;
};

const hasPrecedingLogOrTap = (swallowNode: ts.Node, dataFirstTarget?: ts.Expression): boolean => {
	if (dataFirstTarget !== undefined && targetHasErrorLogging(dataFirstTarget)) return true;

	let current: ts.Node = swallowNode;
	while (current.parent !== undefined) {
		const parent: ts.Node = current.parent;
		if (isFunctionNode(parent)) break;
		if (ts.isCallExpression(parent)) {
			const argIndex = findArgumentIndex(parent.arguments, current);
			if (argIndex !== -1) {
				const isMethodPipe =
					ts.isPropertyAccessExpression(parent.expression) &&
					parent.expression.name.text === 'pipe';
				const isStandalonePipe =
					ts.isIdentifier(parent.expression) && parent.expression.text === 'pipe';

				if (isMethodPipe) {
					if (targetHasErrorLogging(parent.expression.expression)) return true;
					for (let i = 0; i < argIndex; i++) {
						const prev = parent.arguments[i];
						if (prev !== undefined && subtreeContainsEffectMember(prev, LOG_OR_TAP_MEMBERS)) {
							return true;
						}
					}
				} else if (isStandalonePipe) {
					const first = parent.arguments[0];
					if (argIndex > 0 && first !== undefined && targetHasErrorLogging(first)) return true;
					for (let i = 1; i < argIndex; i++) {
						const prev = parent.arguments[i];
						if (prev !== undefined && subtreeContainsEffectMember(prev, LOG_OR_TAP_MEMBERS)) {
							return true;
						}
					}
				}
			}
		}
		current = parent;
	}
	return false;
};

const isStateRuneCall = (expr: ts.Expression): boolean => {
	const unwrapped = unwrapParens(expr);
	if (!ts.isCallExpression(unwrapped)) return false;
	const callee = unwrapped.expression;
	return (
		(ts.isIdentifier(callee) && callee.text === '$state') ||
		isMemberAccess(callee, '$state', 'raw')
	);
};

const isStringOrBooleanLiteralType = (typeNode: ts.TypeNode): boolean => {
	const unwrapped = unwrapTypeParens(typeNode);
	if (!ts.isLiteralTypeNode(unwrapped)) return false;
	return (
		ts.isStringLiteral(unwrapped.literal) ||
		ts.isNoSubstitutionTemplateLiteral(unwrapped.literal) ||
		unwrapped.literal.kind === ts.SyntaxKind.TrueKeyword ||
		unwrapped.literal.kind === ts.SyntaxKind.FalseKeyword
	);
};

const isFlatOptionalBag = (node: ts.TypeLiteralNode | ts.InterfaceDeclaration): boolean => {
	let hasDiscriminator = false;
	let optionalCount = 0;

	for (const member of node.members) {
		if (!ts.isPropertySignature(member)) continue;
		if (member.questionToken !== undefined) optionalCount += 1;

		if (!hasDiscriminator && member.questionToken === undefined && member.type !== undefined) {
			const propName =
				ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
					? member.name.text
					: undefined;
			if (propName !== undefined && DISCRIMINATOR_NAMES.has(propName)) {
				const propType = unwrapTypeParens(member.type);
				if (
					ts.isUnionTypeNode(propType) &&
					propType.types.length >= 2 &&
					propType.types.every(isStringOrBooleanLiteralType)
				) {
					hasDiscriminator = true;
				}
			}
		}
	}

	return hasDiscriminator && optionalCount >= 5;
};

/** One file's violations: each line and what it asserts. */
export const lintAssertions = (
	path: string,
	text: string
): readonly { readonly line: number; readonly message: string }[] => {
	const found: { line: number; message: string }[] = [];
	const normalizedPath = path.replaceAll('\\', '/');
	const isTestFile = TEST_PATH.test(normalizedPath);
	const isSvelte = normalizedPath.endsWith('.svelte');

	const scan = (code: string, lineOffset: number) => {
		const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
		const hasEffectImport = !isTestFile && importsFromEffect(file);
		let cachedComments: readonly CommentInfo[] | undefined;
		let cachedLineStarts: readonly number[] | undefined;
		let coupledStateCount = 0;

		const getComments = () => {
			if (cachedComments === undefined) cachedComments = collectComments(file, code);
			return cachedComments;
		};
		const getLineStarts = () => {
			if (cachedLineStarts === undefined) cachedLineStarts = computeLineStarts(code);
			return cachedLineStarts;
		};

		const isAllowed = (
			localLineIdx: number,
			rule: string,
			innerRange?: { readonly pos: number; readonly end: number }
		): boolean => {
			const comments = getComments();
			for (const comment of comments) {
				if (comment.startLine <= localLineIdx && localLineIdx <= comment.endLine) {
					if (comment.rules.has(rule)) return true;
				}
			}
			if (innerRange !== undefined) {
				for (const comment of comments) {
					if (comment.pos >= innerRange.pos && comment.end <= innerRange.end) {
						if (comment.rules.has(rule)) return true;
					}
				}
			}
			const starts = getLineStarts();
			for (let lineIdx = localLineIdx - 1; lineIdx >= 0; lineIdx--) {
				const lineComments = comments.filter(
					(comment) => comment.startLine <= lineIdx && lineIdx <= comment.endLine
				);
				if (!isCommentOnlyLine(code, starts, lineIdx, lineComments)) break;
				if (lineComments.some((comment) => comment.rules.has(rule))) return true;
			}
			return false;
		};

		const report = (
			node: ts.Node,
			rule: string,
			message: string,
			innerRange?: { readonly pos: number; readonly end: number }
		) => {
			const localLineIdx = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
			if (isAllowed(localLineIdx, rule, innerRange)) return;
			found.push({ line: localLineIdx + 1 + lineOffset, message });
		};

		const visit = (node: ts.Node): void => {
			if (ts.isNonNullExpression(node)) {
				report(node, 'non-null-assertion', 'a non-null assertion');
			} else if (
				(ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
				!(ts.isTypeReferenceNode(node.type) && node.type.typeName.getText(file) === 'const')
			) {
				report(node, 'type-assertion', 'a type assertion: decode it or fix the producer');
			} else if (ts.isCatchClause(node) && node.block.statements.length === 0) {
				report(
					node,
					'empty-catch',
					'empty catch block: handle or log the error, or annotate with // fuselage-check:allow empty-catch -- <reason>',
					{ pos: node.block.getStart(file), end: node.block.getEnd() }
				);
			} else if (ts.isVoidExpression(node)) {
				const inner = unwrapParens(node.expression);
				if (
					ts.isCallExpression(inner) &&
					ts.isIdentifier(inner.expression) &&
					inner.expression.text === 'run'
				) {
					report(
						node,
						'void-run',
						'void run(...): use fork(...) so runtime disposal interruptions do not become unhandled rejections'
					);
				}
			}

			if (!isTestFile) {
				if (ts.isThrowStatement(node) && isInsideEffectWorkflow(node)) {
					report(
						node,
						'throw-in-effect',
						'throw inside Effect generator produces an unchecked defect: yield* Effect.fail(...) instead'
					);
				} else if (ts.isCallExpression(node)) {
					const callee = node.expression;
					if (isMemberAccess(callee, 'Effect', 'ignore')) {
						const dataFirstTarget = node.arguments.length >= 1 ? node.arguments[0] : undefined;
						if (!hasPrecedingLogOrTap(node, dataFirstTarget)) {
							report(
								node,
								'unlogged-swallow',
								'unlogged silent failure swallow: propagate the error, narrow with Effect.catchTag, or log via Effect.tapCause/tapError first'
							);
						}
					} else if (isMemberAccess(callee, 'Effect', 'orElseSucceed')) {
						const dataFirstTarget = node.arguments.length >= 2 ? node.arguments[0] : undefined;
						if (!hasPrecedingLogOrTap(node, dataFirstTarget)) {
							report(
								node,
								'unlogged-swallow',
								'unlogged silent failure swallow: propagate the error, narrow with Effect.catchTag, or log via Effect.tapCause/tapError first'
							);
						}
					} else if (isMemberAccess(callee, 'Effect', 'catch')) {
						const handler =
							node.arguments.length === 1
								? node.arguments[0]
								: node.arguments.length >= 2
									? node.arguments[1]
									: undefined;
						const dataFirstTarget = node.arguments.length >= 2 ? node.arguments[0] : undefined;
						if (
							handler !== undefined &&
							isSwallowingCatchHandler(handler) &&
							!hasPrecedingLogOrTap(node, dataFirstTarget)
						) {
							report(
								node,
								'unlogged-swallow',
								'unlogged silent failure swallow: propagate the error, narrow with Effect.catchTag, or log via Effect.tapCause/tapError first'
							);
						}
					} else if (hasEffectImport && isMemberAccess(callee, 'Promise', 'withResolvers')) {
						report(
							node,
							'promise-with-resolvers',
							'Promise.withResolvers in Effect module: use Deferred.make instead'
						);
					} else if (isMemberAccess(callee, 'Date', 'now') && isInsideEffectWorkflow(node)) {
						report(
							node,
							'date-now',
							'Date.now() inside Effect workflow: use Clock.currentTimeMillis for deterministic TestClock support'
						);
					} else if (isMemberAccess(callee, 'JSON', 'parse') && isInsideEffectWorkflow(node)) {
						report(
							node,
							'raw-json-parse',
							'JSON.parse inside Effect workflow: decode with Schema.fromJsonString instead'
						);
					} else if (isMemberAccess(callee, 'Effect', 'sleep') && isInsideSameFunctionLoop(node)) {
						report(
							node,
							'sleep-retry-loop',
							'Effect.sleep inside loop: use Effect.retry(Schedule...) or Effect.repeat(Schedule...) instead'
						);
					}
				} else if (
					isMemberAccess(node, 'Effect', 'ignore') &&
					!(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
					ts.isCallExpression(node.parent) &&
					!hasPrecedingLogOrTap(node)
				) {
					report(
						node,
						'unlogged-swallow',
						'unlogged silent failure swallow: propagate the error, narrow with Effect.catchTag, or log via Effect.tapCause/tapError first'
					);
				} else if (
					isSvelte &&
					ts.isVariableDeclaration(node) &&
					ts.isIdentifier(node.name) &&
					COUPLED_STATE_NAME.test(node.name.text) &&
					node.initializer !== undefined &&
					isStateRuneCall(node.initializer) &&
					ts.isVariableDeclarationList(node.parent) &&
					ts.isVariableStatement(node.parent.parent) &&
					node.parent.parent.parent === file
				) {
					coupledStateCount += 1;
					if (coupledStateCount === 4) {
						report(
							node,
							'coupled-state',
							'4+ coupled lifecycle $state flags: model as an explicit discriminated union or use async_action'
						);
					}
				} else if (
					(ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) &&
					isFlatOptionalBag(node)
				) {
					report(
						node,
						'flat-optional-bag',
						'discriminated type with 5+ optional fields allows illegal states: split into a discriminated union'
					);
				}
			}

			ts.forEachChild(node, visit);
		};
		visit(file);
	};

	if (!isSvelte) scan(text, 0);
	else
		for (const match of text.matchAll(SCRIPT)) {
			const start = (match.index ?? 0) + (match[1]?.length ?? 0);
			scan(match[2] ?? '', text.slice(0, start).split('\n').length - 1);
		}
	return found;
};
