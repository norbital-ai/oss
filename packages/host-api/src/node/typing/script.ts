/// <reference types="node" />
// Code Mode AST safety/hygiene linter and TS→JS stripper over TypeScript 7's native AST (`@typescript/native`)
// and Rolldown's native `transformSync`. Zero TypeScript 5 dependency.
import {
	SyntaxKind,
	type CallExpression,
	type ElementAccessExpression,
	type Expression,
	type Node,
	type PropertyAccessExpression,
	type PropertyName,
	type SourceFile
} from '@typescript/native/unstable/ast';
import {
	isArrayBindingPattern,
	isArrayLiteralExpression,
	isArrowFunction,
	isAsExpression,
	isAwaitExpression,
	isBinaryExpression,
	isBindingElement,
	isBlock,
	isBreakStatement,
	isCallExpression,
	isConditionalExpression,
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
	isNewExpression,
	isNoSubstitutionTemplateLiteral,
	isNumericLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isReturnStatement,
	isShorthandPropertyAssignment,
	isSpreadAssignment,
	isSpreadElement,
	isStringLiteral,
	isThrowStatement,
	isTypeReferenceNode,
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
	'__dirname',
	'__filename'
]);

export const stringTextOf = (node: Node): string | undefined =>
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

export function propKeyName(name: PropertyName | undefined): string | undefined {
	if (name === undefined) return undefined;
	if (isIdentifier(name) || isStringLiteral(name) || isNoSubstitutionTemplateLiteral(name)) {
		return name.text;
	}
	return undefined;
}

export function toolMethodOf(call: CallExpression): string | undefined {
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

/** The function a script is checked as the body of. */
export const SCRIPT_BODY = '__codeModeMain';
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

/** Where in a call's argument `offset` stands: the tool, the object key there after every key it is under, and the keys beside it. */
type Spot = { readonly tool?: string; readonly path: readonly string[]; readonly beside: readonly (string | undefined)[] };
const keyOf = (node: Node) =>
	isPropertyAssignment(node) || isShorthandPropertyAssignment(node) ? propKeyName(node.name) : undefined;
const modelNamed = (node: Node): string | undefined => {
	const read = isPropertyAssignment(node) && isObjectLiteralExpression(node.initializer) ? node.initializer : undefined,
		model = read?.properties.find((one) => keyOf(one) === 'model');
	return model !== undefined && isPropertyAssignment(model) ? stringTextOf(model.initializer) : undefined;
};
function spotAt(sf: SourceFile, offset: number): Spot {
	let found: Spot = { path: [], beside: [] };
	const visit = (node: Node, tool: string | undefined, above: readonly string[]): void => {
		if (offset < node.getStart(sf) || offset >= node.getEnd()) return;
		if (isCallExpression(node)) {
			const called = toolMethodOf(node);
			node.forEachChild((child) => visit(child, called, []));
			return;
		}
		const key = keyOf(node),
			// a read under a name of its own is a read of the model it says
			name = above.length === 1 && above[0] === 'request' ? (modelNamed(node) ?? key) : key,
			path = name === undefined ? above : [...above, name];
		if (key !== undefined)
			found = {
				...(tool === undefined ? {} : { tool }),
				path,
				beside: isObjectLiteralExpression(node.parent) ? node.parent.properties.map(keyOf) : []
			};
		node.forEachChild((child) => visit(child, tool, path));
	};
	visit(sf, undefined, []);
	return found;
}

/** Array methods that change the list they are called on. */
const CHANGES_LIST: ReadonlySet<string> = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill']);

/** The name a statement changes in place: `x` in `x.a.b = 1` and `x.list.push(1)`. */
function changedName(node: Node): string | undefined {
	let of: Node | undefined;
	// (a member set later, `request.orders.after = next`, leaves the rest as written)
	if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) return isIdentifier(node.left) ? node.left.text : undefined;
	if (isCallExpression(node) && isPropertyAccessExpression(node.expression) && CHANGES_LIST.has(node.expression.name.text))
		of = node.expression.expression;
	while (of !== undefined && (isPropertyAccessExpression(of) || isElementAccessExpression(of))) of = of.expression;
	return of !== undefined && isIdentifier(of) ? of.text : undefined;
}

/** The objects and lists a value is written as: itself, what a function answers, or what each row of a `.map(…)` becomes. */
export function literalsOf(value: Node): readonly Expression[] {
	if (isParenthesizedExpression(value)) return literalsOf(value.expression);
	if (isConditionalExpression(value)) return [...literalsOf(value.whenTrue), ...literalsOf(value.whenFalse)];
	if (isArrowFunction(value) || isFunctionExpression(value) || isFunctionDeclaration(value)) {
		const { body } = value;
		if (body === undefined || !isBlock(body)) return body === undefined ? [] : literalsOf(body);
		// (each `return` of its own, in a branch or a loop too)
		const answered = (one: Node): readonly Expression[] => {
			if (isReturnStatement(one)) return one.expression === undefined ? [] : literalsOf(one.expression);
			if (isArrowFunction(one) || isFunctionExpression(one) || isFunctionDeclaration(one)) return [];
			const found: Expression[] = [];
			one.forEachChild((child) => void found.push(...answered(child)));
			return found;
		};
		return answered(body);
	}
	if (isObjectLiteralExpression(value)) return value.properties.length === 0 ? [] : [value];
	if (isArrayLiteralExpression(value)) return value.elements.length === 0 ? [] : [value];
	if (!isCallExpression(value) || !isPropertyAccessExpression(value.expression)) return [];
	const [each] = value.arguments;
	return /^(?:map|flatMap)$/.test(value.expression.name.text) && each !== undefined && isArrowFunction(each)
		? literalsOf(each)
		: [];
}

/** The list a loop or a callback goes through by name, and what it binds of each: `for (const [k, a] of tasks)`, `tasks.map(([k, a]) => …)`. */
export function eachOf(node: Node): readonly [list: string, bound: Node] | undefined {
	if (isForOfStatement(node)) return isIdentifier(node.expression) ? [node.expression.text, node.initializer] : undefined;
	if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) return undefined;
	const [each] = node.arguments,
		bound = each !== undefined && isArrowFunction(each) ? each.parameters[0] : undefined;
	let list: Node = node.expression.expression;
	// (the same rows, fewer or in another order)
	while (isCallExpression(list) && isPropertyAccessExpression(list.expression) && /^(?:filter|slice|sort|toSorted|reverse|toReversed)$/.test(list.expression.name.text)) list = list.expression.expression;
	return isIdentifier(list) && bound !== undefined ? [list.text, bound] : undefined;
}
export function namesIn(node: Node): readonly string[] {
	if (isIdentifier(node)) return [node.text];
	const names: string[] = [];
	node.forEachChild((child) => void names.push(...namesIn(child)));
	return names;
}

/**
 * Where the objects and lists a `tools` call is given by name or by a condition end, those they name in turn too: declared apart from the
 * call, their literals widen (`'open'` to `string`), and `as const` there holds them as written. A function the call is
 * given through is what it answers. One the script changes is no constant, but what it pushes to a list is.
 */
export function constantsGiven(sf: SourceFile): readonly number[] {
	const declared = new Map<string, Node>(),
		given = new Set<string>(),
		changed = new Set<string | undefined>(),
		pushed = new Map<string, readonly Expression[]>(),
		/** Each name a loop or a callback binds, by the list it is taken from. */
		taken = new Map<string, string>();
	const ends: number[] = [];
	const visit = (node: Node, inCall: boolean): void => {
		// (what a call is given by a condition widens as well: `late: due ? { model: 'orders' } : undefined`)
		if (inCall && isConditionalExpression(node)) ends.push(...literalsOf(node).map((literal) => literal.getEnd()));
		changed.add(changedName(node));
		const [list, bound] = eachOf(node) ?? [];
		if (list !== undefined && bound !== undefined) for (const name of namesIn(bound)) taken.set(name, list);
		if (
			isCallExpression(node) &&
			isPropertyAccessExpression(node.expression) &&
			node.expression.name.text === 'push' &&
			isIdentifier(node.expression.expression)
		) {
			const { text } = node.expression.expression;
			pushed.set(text, [...(pushed.get(text) ?? []), ...node.arguments]);
		}
		if (isVariableDeclaration(node) && isIdentifier(node.name) && node.type === undefined && node.initializer !== undefined)
			declared.set(node.name.text, node.initializer);
		if (isFunctionDeclaration(node) && node.name !== undefined) declared.set(node.name.text, node);
		if (inCall && isIdentifier(node)) given.add(node.text);
		const inside = inCall || (isCallExpression(node) && toolMethodOf(node) !== undefined);
		node.forEachChild((child) => visit(child, inside));
	};
	visit(sf, false);
	// (a name found below is visited in its turn)
	for (const name of given) {
		const value = declared.get(name),
			list = taken.get(name);
		if (list !== undefined) given.add(list);
		if (value === undefined) continue;
		for (const literal of (changed.has(name) ? (pushed.get(name) ?? []) : [value]).flatMap(literalsOf)) {
			ends.push(literal.getEnd());
			visit(literal, true);
		}
	}
	return [...new Set(ends)].sort((a, b) => a - b);
}

/** The names the answers of `tools` calls are kept under, one or several awaited together. */
const answerNames = (sf: SourceFile): ReadonlySet<string> => {
	const names = new Set<string>();
	const visit = (node: Node): void => {
		if (isVariableDeclaration(node) && node.initializer !== undefined && isAwaitExpression(node.initializer) && isCallExpression(node.initializer.expression)) {
			const { expression: call } = node.initializer;
			if (isIdentifier(node.name) && toolMethodOf(call) !== undefined) names.add(node.name.text);
			if (isArrayBindingPattern(node.name) && call.expression.getText(sf) === 'Promise.all')
				for (const one of node.name.elements) if (isBindingElement(one) && one.name !== undefined && isIdentifier(one.name)) names.add(one.name.text);
		}
		node.forEachChild(visit);
	};
	visit(sf);
	return names;
};
/** The calls that hand a function each of a list's own rows. */
const OF_EACH = /^(?:map|flatMap|filter|find|findLast|some|every|forEach|sort|toSorted)$/;
/**
 * The casts in what a `tools` call is given (`as any`), which hide from the check what does not fit, and those of what it
 * answers (`const r: any = await tools.read(…)`, `(r as any).orders.rows`, `rows.map((row: any) => …)`), which hide what
 * it does not hold.
 */
export function castsGiven(sf: SourceFile): readonly { readonly start: number; readonly end: number }[] {
	const casts: { readonly start: number; readonly end: number }[] = [],
		answers = answerNames(sf);
	const ofAnswer = (node: Node): boolean =>
		isIdentifier(node)
			? answers.has(node.text)
			: (isPropertyAccessExpression(node) || isElementAccessExpression(node) || isParenthesizedExpression(node) || isAsExpression(node)) && ofAnswer(node.expression);
	const visit = (node: Node, inCall: boolean): void => {
		if (isAsExpression(node) && HIDES.has(node.type.kind) && (inCall || ofAnswer(node.expression)))
			casts.push({ start: node.expression.getEnd(), end: node.getEnd() });
		if (
			isVariableDeclaration(node) &&
			node.type !== undefined &&
			HIDES.has(node.type.kind) &&
			node.initializer !== undefined &&
			((isAwaitExpression(node.initializer) && isCallExpression(node.initializer.expression) && toolMethodOf(node.initializer.expression) !== undefined) ||
				// (`const row: any = r.orders.rows[0]`)
				ofAnswer(node.initializer))
		)
			casts.push({ start: node.name.getEnd(), end: node.type.getEnd() });
		if (answers.size > 0 && isCallExpression(node) && isPropertyAccessExpression(node.expression) && OF_EACH.test(node.expression.name.text))
			for (const each of node.arguments)
				if (isArrowFunction(each))
					for (const { name, type } of each.parameters) if (type !== undefined && HIDES.has(type.kind)) casts.push({ start: name.getEnd(), end: type.getEnd() });
		const inside = inCall || (isCallExpression(node) && toolMethodOf(node) !== undefined);
		node.forEachChild((child) => visit(child, inside));
	};
	visit(sf, false);
	return casts;
}
const HIDES: ReadonlySet<SyntaxKind> = new Set([SyntaxKind.AnyKeyword, SyntaxKind.UnknownKeyword, SyntaxKind.NeverKeyword]);

/** Said once for a request keyed by anything else: what reads its answer then fails for the same reason. */
export const REQUEST_BY_MODEL = 'request is keyed by model name: { "<model>": { fields, where } }.';
/** Said of a request that stands under a name of its own: the compiler sees that some part of it does not fit, not which. */
export const REQUEST_KEPT = 'A request kept under a name is refused whole: write it inside the call, and the part that does not fit is named.';
/** What a layer of a read takes beside its relations. */
export const READ_OPTIONS: ReadonlySet<string> = new Set([
	'output', 'where', 'fields', 'order_by', 'limit', 'after', 'search', 'aggregate', 'as_of', 'history', 'approvals'
]);
/** Those that ask for rows, which an aggregate does not answer. */
const NOT_AGGREGATED: ReadonlySet<string> = new Set(['fields', 'order_by', 'search', 'history', 'approvals']);
/** In the SDK's own words for a key that names no relation: what the model does join is said at its spot (`at`). */
const NO_RELATION = 'is no relation of';
/** How a complaint about reading an answer by the wrong key opens. */
export const ANSWER_BY_MODEL = 'A read answers by model: ';

/** How the compiler says a value or a key does not fit what a call takes. */
const MISFIT = / is not assignable to |may only specify known properties/;
/** Past this a message is the compiler spelling out types; its start says what is wrong. */
const SCRIPT_MESSAGE_CHARS = 360;

/**
 * A compiler message as the script's author can act on it: the SDK's own words where its types carry them (`error: …`),
 * how a request and a read's answer are keyed, and otherwise the compiler's, with the spot of the input it is about (`at`).
 */
export function scriptMessage(
	message: string,
	sf: SourceFile | undefined,
	offset: number
): Pick<ScriptDiagnostic, 'message' | 'at'> {
	const { tool, path: spot, beside } = sf === undefined ? { path: [], beside: [] } : spotAt(sf, offset);
	// a request refused as a whole names the key inside it that does not fit
	const inner = /The types of '([^']+)' are incompatible/.exec(message)?.[1]?.split('.') ?? [],
		path = [...spot, ...inner],
		at = tool === undefined || path.length === 0 || !MISFIT.test(message) ? {} : { at: [tool, ...path] },
		record = sf === undefined ? undefined : recordAsId(message, sf, offset),
		own = record === undefined ? ownWords(message, path, beside) : `${record} is a joined record: its id is ${record}.id`;
	if (own !== undefined) return { message: own, ...(own.includes(NO_RELATION) ? at : {}) };
	const brief = message.length <= SCRIPT_MESSAGE_CHARS ? message : `${message.slice(0, SCRIPT_MESSAGE_CHARS)}…`;
	if (isWidenedLiteralMessage(message) && !message.endsWith("to type 'never'."))
		return {
			message: `${brief} (${WIDENED}: write it inline in the call, or add \`as const\`.)`
		};
	return { message: brief, ...at };
}
/** What the compiler says of a joined record: a row's type, or the row itself. */
const RECORD = /^(?:CodeModeLayerRow<|\{ readonly id: string)/;
/** `scriptMessage` on a joined record given where its id is meant. */
export const RECORD_NOT_ID = /^(\S+) is a joined record: its id is /;
/** The joined record this complaint is about, as written, where a text is taken: compared, looked up by, or handed over. */
export const recordAsId = (message: string, sf: SourceFile, offset: number): string | undefined => {
	const [, left, right] = /because the types '(.*)' and '(.*)' have no overlap/s.exec(message) ?? [],
		one = /^(?:Type '(.*)' cannot be used as an index type|Argument of type '(.*)' is not assignable to parameter of type 'string)/s.exec(message);
	const given = left ?? one?.[1] ?? one?.[2];
	if (given === undefined || (right !== undefined && !/^string\b/.test(RECORD.test(given) ? right : given))) return undefined;
	let found: string | undefined;
	const visit = (node: Node): void => {
		if (found !== undefined || offset < node.getFullStart() || offset >= node.getEnd()) return;
		if (node.getStart(sf) === offset) {
			const at =
				right === undefined ? (RECORD.test(given) ? node : undefined)
				: !isBinaryExpression(node) ? undefined
				: RECORD.test(given) ? node.left
				: RECORD.test(right) ? node.right
				: undefined;
			if (at !== undefined && (isPropertyAccessExpression(at) || isIdentifier(at))) found = at.getText(sf);
		}
		node.forEachChild(visit);
	};
	visit(sf);
	return found;
};
function ownWords(message: string, path: readonly string[], beside: Spot['beside']): string | undefined {
	// (a sentence the compiler cut short, `…...'`, is said again below)
	const own = /"error: ((?:(?!\.\.\.')[^"])+)"/.exec(message)?.[1];
	if (own !== undefined) return `${own}.`;
	const lacks = message.includes(' are incompatible') ? undefined : (/Property '(\w+)' is missing in type /.exec(message)?.[1] ?? /missing the following properties from type .*: ((?:\w+, )*\w+)(?:, and \d+ more)?\.?$/s.exec(message)?.[1]);
	if (lacks !== undefined && path[0] === 'acts' && path.length > 1)
		return `${path.slice(1).filter((one) => !/^\d+$/.test(one)).join('.')} needs ${lacks}, which is not given here.`;
	const read = /^Property '([^']+)' does not exist on type 'string'\.$/.exec(message)?.[1];
	if (read !== undefined)
		return `Property '${read}' does not exist on type 'string'. A link listed in fields is its id: join it to read more, { <link>: { fields: ["${read}"] } }.`;
	// (a model's own row starts with its label, a joined record with its id)
	const unread = /^Property '([^']+)' does not exist on type '(?:CodeModeLayerRow<|\{ readonly (?:\$label\?|id): )/.exec(message)?.[1];
	if (unread !== undefined)
		return `The rows of this read do not have '${unread}': name it in the read's fields, or join it if it is a link.`;
	const answer = /^(?:Property '([^']+)' does not exist on type|Type) '(?:ReadAnswers<CodeModeScope, \{ readonly "?(\$?\w+)"?: |\{ readonly "?(\$?\w+)"?: (?:Page<|\{ readonly (?:count|sum|avg|min|max):))/.exec(message),
		model = answer?.[2] ?? answer?.[3];
	if (answer !== null && (answer[1] !== undefined || message.includes('[Symbol.iterator]')))
		return `${ANSWER_BY_MODEL}.${model}.rows, or .${model}.count and .sum of an aggregate, not ${answer[1] === undefined ? 'the answer itself' : `.${answer[1]}`}.`;
	const key = path.at(-1),
		of = path.at(-2);
	// what the types refuse as a whole (`never`) or in words cut short: the keys say which
	const refused = message.startsWith("Type '{") || /is not assignable to type 'never'\.$/.test(message) || message.includes('"error: ');
	if (key === undefined || path[0] !== 'request' || !refused) return undefined;
	if (path.length === 1) return REQUEST_KEPT;
	if (of === 'request' && READ_OPTIONS.has(key)) return REQUEST_BY_MODEL;
	if (NOT_AGGREGATED.has(key) && beside.includes('aggregate'))
		return 'aggregate answers totals in place of rows: leave fields, order_by and search out, and sort or slice the answer in the script.';
	// (a refusal in words is held against what a text itself has by the name of an option)
	if (path.length === 3 && message.includes('(regexp: string | RegExp)'))
		return of?.startsWith('sys_') === true ? `'${of}' is a table of the platform no read opens, by this name or another.` : `'${of}' is no model or ledger you may read. A read under a name of your own says its model: ${of}: { model: '<model>', … }.`;
	if (key === 'fields' && message.startsWith("Type '{"))
		return 'fields is a list of field names: ["<field>", "<field>"].';
	if (path.length > 2 && !READ_OPTIONS.has(key) && !path.some((one) => one === 'where' || one === 'order_by' || one === 'aggregate'))
		return `'${key}' ${NO_RELATION} ${of} and no read option (fields, where, order_by, limit, search, aggregate: { count, sum, avg, min, max, by }).`;
	return undefined;
}

/** How the note on a widened literal opens. */
export const WIDENED = 'A value declared apart from its call widens to string';
/** A literal declared apart from its call widened to `string` against a literal union. */
export const isWidenedLiteralMessage = (message: string): boolean =>
	/Type 'string(\[\])?' is not assignable to type '(\(?"|"[^"]*" \|)/.test(message) ||
	/Type 'string\[\]' is not assignable to type '[^']*readonly /.test(message) ||
	(/is not assignable to/.test(message) && /\{ [a-z_]+: string(\[\])?;/.test(message));

/** Result of running Code Mode AST safety and hygiene rules over a parsed TS 7 source file. */
export type AstLintOutcome = {
	readonly diagnostics: readonly ScriptDiagnostic[];
	readonly implicitFinalExpr?: { readonly start: number; readonly end: number };
};

/** Runs all Code Mode AST safety/hygiene rules directly over a TS 7 `SourceFile`. */
export function lintScriptAst(
	sf: SourceFile,
	options: { readonly http: boolean; readonly allowMultiMutation?: boolean }
): AstLintOutcome {
	const diagnostics: ScriptDiagnostic[] = [];
	const posOf = (offset: number) => scriptLineCol(sf.text, offset);

	const mainFn = sf.statements[0];
	let implicitFinalExpr: { readonly start: number; readonly end: number } | undefined;
	if (mainFn !== undefined && isFunctionDeclaration(mainFn) && mainFn.body !== undefined) {
		let hasTopLevelReturn = false;
		let hasConsoleLog = false;
		const mutationSites: { readonly method: string; readonly line: number; readonly column: number }[] = [];

		const visit = (node: Node, parent: Node | undefined, loop: Node | undefined, fnDepth: number): void => {
			const nextLoop = isLoopNode(node) || isLoopCallback(node, parent) ? node : loop;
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
					severity: 'warning',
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
					if (method !== undefined && MUTATING_SDK_METHODS.has(method)) {
						mutationSites.push({ method, line, column });
						// (an automation takes one input: several are started one by one)
						if (loop !== undefined && method !== 'run') {
							diagnostics.push({
								code: 'code-mode/no-mutation-in-loop',
								severity: 'error',
								line,
								column,
								message: `Mutating call 'tools.${method}()' inside a loop is forbidden; batch rows into a single atomic 'tools.act({ acts: { ... } })' call.`
							});
						}
					}
					if (
						method === 'read' &&
						loop !== undefined &&
						// (a request built up in the loop pages by the `after` it is given there)
						!/\bafter\b/.test(sf.text.slice(loop.getStart(sf), loop.getEnd()))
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

		visit(mainFn.body, mainFn, undefined, 0);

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

/** A list's own changing methods, which a read-only list type leaves out. */
const CHANGES_READONLY =
	/^Property '(?:sort|reverse|push|pop|shift|unshift|splice|fill|copyWithin)' does not exist on type 'readonly /;

/**
 * A value the script left untyped (`const out = {}`, an `unknown` variable, or dynamic runtime `Json` from `input.*`
 * or an untyped host/MCP tool) states no API contract and runs as plain JS; only what the API declares is held to its types.
 */
export const isUntypedValueDiagnostic = (code: number, message: string): boolean => {
	// (one of several forms has it: a value of another gives nothing there, as it would in any script)
	const [, name, forms = ''] = /^Property '(\w+)' does not exist on type '(.*?)'\.\s+Property '\1' does not exist on type /s.exec(message) ?? [];
	if (code === 2339 && name !== undefined && new RegExp(`readonly ${name}\\??: `).test(forms)) return true;
	// an answer is the script's own to keep or change: read-only is how the API declares it, not what it is
	if (code === 4104 || code === 2540 || code === 2542) return true;
	if (code === 2339 && CHANGES_READONLY.test(message)) return true;
	// 70xx: a parameter, variable or index the script left implicitly `any`
	if (code === 18046 || code === 2571 || (code === 2538 && /'(?:unknown|null|undefined)'/.test(message)) || (code >= 7000 && code < 7100 && !message.includes("type 'Page<"))) return true;
	if (code === 2339 || code === 2551) {
		const target = extractQuotedAfter(message, "on type '");
		// `never`: a branch the types say is not reached, which a script may still guard
		return (
			target !== undefined &&
			// (a request the script puts together says nothing of what it answers; a text among records has no field of theirs)
			(target === '{}' || target === 'unknown' || target === 'never' || target === 'ReadAnswers<CodeModeScope, {}>' || /^string \| (?:number \| |null \| |boolean \| )*(?:readonly )?\{ readonly /.test(target) || isDynamicJsonTypeString(target))
		);
	}
	// gone through, spread or called
	if (code === 2488 || code === 2461 || code === 2548 || code === 2349) {
		const target = extractQuotedAfter(message, "Type '");
		return target !== undefined && isDynamicJsonTypeString(target);
	}
	// (`row.party?.id ?? row.party`, gathered in a list: a joined record always has its id)
	if ((code === 2322 || code === 2345 || code === 2719) && /^(?:Argument of type|Type) '\(string \| CodeModeLayerRow</.test(message)) return true;
	if (code === 2322 || code === 2345) {
		const src =
			extractQuotedAfter(message, "Argument of type '") ?? extractQuotedAfter(message, "Type '");
		// a list gathered from an answer cast to `any`, or that may hold nothing: the read refuses a value that does not fit
		return (
			(src !== undefined && (isDynamicJsonTypeString(src) || /^\([^()]* \| (?:null|undefined)\)\[\]$/.test(src))) ||
			/[:;] (?:unknown|\([^()]* \| (?:null|undefined)\))\[\];/.test(message)
		);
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
export function nodeAtSpan(sf: SourceFile, start: number, end: number): Node | undefined {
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

/** Whether the code at `[start, end)` says how a `sort` compares two of its rows. */
export function inSort(sf: SourceFile, start: number, end: number): boolean {
	for (let at = nodeAtSpan(sf, start, end); at?.parent !== undefined; at = at.parent)
		if (isArrowFunction(at) || isFunctionExpression(at)) {
			const call = at.parent;
			return isCallExpression(call) && isPropertyAccessExpression(call.expression) && /^(?:sort|toSorted)$/.test(call.expression.name.text);
		}
	return false;
}

/** What a value is read or written by, `out.total` or `out['total']`: a name of it. */
type Place = PropertyAccessExpression | ElementAccessExpression;
const isAccess = (node: Node): node is Place => isPropertyAccessExpression(node) || isElementAccessExpression(node);
const isFallback = (node: Node) =>
	isBinaryExpression(node) &&
	(node.operatorToken.kind === SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === SyntaxKind.BarBarToken);
/** Whether what stands at `[start, end]` is one of several a script asks in turn, `a === 2 || a === '2'`: false, it is passed over. */
export function askedInTurn(sf: SourceFile, start: number, end: number): boolean {
	let node = nodeAtSpan(sf, start, end);
	while (node !== undefined && isParenthesizedExpression(node.parent)) node = node.parent;
	return node !== undefined && isBinaryExpression(node.parent) && node.parent.operatorToken.kind === SyntaxKind.BarBarToken;
}
/**
 * Whether the name at `[start, end]`, which its value does not have, is one of several a script tries in turn
 * (`row.key['party.name'] ?? row.key.party`) while another of them is there: it reads as nothing, and that one answers.
 */
export function triedBesideAnother(
	sf: SourceFile,
	start: number,
	end: number,
	missing: readonly number[]
): boolean {
	const name = nodeAtSpan(sf, start, end),
		tried = name === undefined || isAccess(name) ? name : name.parent;
	if (tried === undefined || !isAccess(tried)) return false;
	// (`row.party?.id !== mine && row.party !== mine`: whichever of the two it is)
	const compared = tried.parent,
		both = compared.parent;
	if (
		isBinaryExpression(compared) && !isFallback(compared) && compared.left === tried && isBinaryExpression(both) &&
		[both.left, both.right].some(
			(one) =>
				one !== compared && isBinaryExpression(one) && one.operatorToken.kind === compared.operatorToken.kind &&
				one.left.getText(sf) === tried.expression.getText(sf) && one.right.getText(sf) === compared.right.getText(sf)
		)
	)
		return true;
	if (!isFallback(tried.parent)) return false;
	let chain = tried.parent;
	while (isFallback(chain.parent)) chain = chain.parent;
	const operands = (node: Node): readonly Node[] =>
		isBinaryExpression(node) && isFallback(node) ? [...operands(node.left), ...operands(node.right)] : [node];
	const [root = ''] = /^\w+/.exec(tried.getText(sf)) ?? [];
	return operands(chain).some(
		// (`answer?.output ?? answer`: what it is read from, whole)
		(one) => (isIdentifier(one) && one.text === root) || (isAccess(one) && !missing.some((at) => at >= one.getStart(sf) && at < one.getEnd()))
	);
}
/** Whether the name at `[start, end]` only decides between two that are the same: `rows.slice ? null : null`. */
export function decidesNothing(sf: SourceFile, start: number, end: number): boolean {
	let at = nodeAtSpan(sf, start, end);
	while (at !== undefined && (isAccess(at) || isAccess(at.parent) || isAwaitExpression(at.parent) || isParenthesizedExpression(at.parent))) {
		if (isConditionalExpression(at.parent)) break;
		at = at.parent;
	}
	const choice = at?.parent;
	return choice !== undefined && isConditionalExpression(choice) && choice.condition === at && choice.whenTrue.getText(sf) === choice.whenFalse.getText(sf);
}
/** Whether the name at `[start, end]` is read of a variable that starts as a value written out and is given another later: `let found = { rows: [] }; … found = await …`. */
export function givenLater(sf: SourceFile, start: number, end: number): boolean {
	const name = nodeAtSpan(sf, start, end),
		of = name === undefined ? undefined : isAccess(name) ? name.expression : isAccess(name.parent) ? name.parent.expression : undefined;
	if (of === undefined || !isIdentifier(of)) return false;
	let starts = false,
		given = false;
	const visit = (node: Node): void => {
		starts ||= isVariableDeclaration(node) && isIdentifier(node.name) && node.name.text === of.text && node.initializer !== undefined && isObjectLiteralExpression(node.initializer);
		given ||= isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken && isIdentifier(node.left) && node.left.text === of.text;
		node.forEachChild(visit);
	};
	visit(sf);
	return starts && given;
}

/** The name a place is of its value, where the script writes it out. */
const nameOf = (place: Place): string | undefined =>
	isPropertyAccessExpression(place) ? place.name.text : stringTextOf(place.argumentExpression);
/**
 * Every place the script itself sets (`out.total = …`), by its name: a name put on a value after it was made is no name
 * the value lacks.
 */
export function placesSet(sf: SourceFile): ReadonlyMap<string, readonly Place[]> {
	const places = new Map<string, Place[]>();
	const visit = (node: Node): void => {
		const place = isBinaryExpression(node) && SETS.has(node.operatorToken.kind) && isAccess(node.left) ? node.left : undefined,
			name = place && nameOf(place);
		if (place !== undefined && name !== undefined) places.set(name, [...(places.get(name) ?? []), place]);
		node.forEachChild(visit);
	};
	visit(sf);
	return places;
}
const SETS: ReadonlySet<SyntaxKind> = new Set([
	SyntaxKind.EqualsToken,
	SyntaxKind.QuestionQuestionEqualsToken,
	SyntaxKind.BarBarEqualsToken
]);
/** The value whose name at `[start, end]` is read, and those the script sets that name on. */
export function namedOf(
	sf: SourceFile,
	start: number,
	end: number,
	places: ReturnType<typeof placesSet>
): { readonly value: Expression; readonly set: readonly Expression[] } | undefined {
	const found = nodeAtSpan(sf, start, end),
		place = found === undefined || isAccess(found) ? found : found.parent,
		name = place !== undefined && isAccess(place) ? nameOf(place) : undefined;
	return place === undefined || !isAccess(place) || name === undefined
		? undefined
		: { value: place.expression, set: (places.get(name) ?? []).map(({ expression }) => expression) };
}

/** Whether the object `node` stands in goes into the script's answer as it is, so that nothing in the script reads it again. */
export function answeredAsIs(node: Node): boolean {
	for (let at = node; at.parent !== undefined; ) {
		const { parent } = at;
		if (isReturnStatement(parent)) {
			let maker: Node | undefined = parent.parent;
			while (maker !== undefined && !isArrowFunction(maker) && !isFunctionExpression(maker) && !isFunctionDeclaration(maker)) maker = maker.parent;
			// (the one the script itself is checked in)
			if (maker === undefined || (isFunctionDeclaration(maker) && maker.name?.text === SCRIPT_BODY)) return true;
			at = maker;
		} else if (isPropertyAccessExpression(parent) && parent.expression === at && parent.name.text === 'slice' && isCallExpression(parent.parent)) at = parent.parent;
		else if (isCallExpression(parent)) {
			if (parent.arguments[0] !== at || !/(?:\.(?:map|flatMap)|^JSON\.stringify)$/.test(parent.expression.getText())) return false;
			at = parent;
		} else if (
			isPropertyAssignment(parent) || isObjectLiteralExpression(parent) || isArrayLiteralExpression(parent) || isParenthesizedExpression(parent) ||
			(isArrowFunction(parent) && parent.body === at) ||
			(isConditionalExpression(parent) && parent.condition !== at)
		)
			at = parent;
		else return false;
	}
	return false;
}

/** Whether `[start, end]` is in what a tool is asked with. */
export function insideToolCall(sf: SourceFile, start: number, end: number): boolean {
	let node = nodeAtSpan(sf, start, end);
	while (node !== undefined && !(isCallExpression(node) && toolMethodOf(node) !== undefined)) node = node.parent;
	return node !== undefined;
}

/** What `[start, end]` is given to: a tool, or a function or class of the script's own or of JavaScript, which takes what it is given. */
export function givenTo(sf: SourceFile, start: number, end: number): 'tool' | 'date' | 'own' {
	let node = nodeAtSpan(sf, start, end);
	while (node !== undefined && !isCallExpression(node) && !isNewExpression(node)) node = node.parent;
	if (node === undefined) return 'own';
	if (isCallExpression(node)) return toolMethodOf(node) === undefined ? 'own' : 'tool';
	return isIdentifier(node.expression) && node.expression.text === 'Date' ? 'date' : 'own';
}
/** Whether `[start, end]` names a type, which is gone when the script runs. */
export function namesType(sf: SourceFile, start: number, end: number): boolean {
	let node = nodeAtSpan(sf, start, end);
	while (node !== undefined && !isTypeReferenceNode(node)) node = node.parent;
	return node !== undefined;
}

/** Source offset of the spread operand for TS2698 (`Spread types may only be created from object types`). */
export function spreadTargetOffset(sf: SourceFile, start: number, end: number): number | undefined {
	const node = nodeAtSpan(sf, start, end);
	if (node === undefined) return undefined;
	const target = isSpreadAssignment(node) || isSpreadElement(node) ? node.expression : node;
	return target.getStart(sf);
}

/** The operand(s) a complaint about arithmetic at `[start, end]` is of, and whether they are put together by `+`. */
export function arithmeticOperands(
	sf: SourceFile,
	start: number,
	end: number
): { readonly operands: readonly Node[]; readonly adds: boolean } {
	const node = nodeAtSpan(sf, start, end);
	if (node === undefined) return { operands: [], adds: false };
	return isBinaryExpression(node)
		? { operands: [node.left, node.right], adds: ADDS.has(node.operatorToken.kind) }
		: { operands: [node], adds: false };
}
/** Whether `node` is a number written as text, `x.toFixed(1)`: `-`, `*` and `/` take it as the number. */
export const fixedNumber = (node: Node | undefined): boolean =>
	node !== undefined && isCallExpression(node) && isPropertyAccessExpression(node.expression) && node.expression.name.text === 'toFixed';
const ADDS: ReadonlySet<SyntaxKind> = new Set([SyntaxKind.PlusToken, SyntaxKind.PlusEqualsToken]);

/** The operators that compare two texts letter by letter. */
const BY_SIZE: ReadonlySet<SyntaxKind> = new Set([
	SyntaxKind.LessThanToken,
	SyntaxKind.LessThanEqualsToken,
	SyntaxKind.GreaterThanToken,
	SyntaxKind.GreaterThanEqualsToken
]);
/** What `+` puts together in `node`, however many: `a + (b + c)` is three. */
const addends = (node: Expression): readonly Expression[] => {
	if (isParenthesizedExpression(node)) return addends(node.expression);
	return isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken
		? [...addends(node.left), ...addends(node.right)]
		: [node];
};
/** The total a `reduce` that starts at a number carries on: `s` in `rows.reduce((s, row) => s + …, 0)`. */
const runningTotal = (node: Expression): boolean => {
	if (!isIdentifier(node)) return false;
	for (let at: Node = node; at.parent !== undefined; at = at.parent) {
		if (!isArrowFunction(at) && !isFunctionExpression(at)) continue;
		const names = at.parameters.map(({ name }) => (isIdentifier(name) ? name.text : undefined)),
			call = at.parent;
		if (!names.includes(node.text)) continue;
		return (
			names[0] === node.text &&
			isCallExpression(call) &&
			isPropertyAccessExpression(call.expression) &&
			call.expression.name.text === 'reduce' &&
			call.arguments[1] !== undefined &&
			isNumericLiteral(call.arguments[1])
		);
	}
	return false;
};
/** Whether a value is a number by how the script writes it, whatever the check makes of it: `x ?? 0`, a `reduce`'s total. */
export const numberAsWritten = (node: Expression): boolean =>
	runningTotal(node) ||
	(isBinaryExpression(node) &&
		(node.operatorToken.kind === SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === SyntaxKind.BarBarToken) &&
		isNumericLiteral(node.right));
/** Each sum of a script with all it adds up, a sum of sums as one, and the two sides of each comparison by size. */
export function sumsAndComparisons(
	sf: SourceFile
): readonly { readonly of: readonly Expression[]; readonly adds: boolean }[] {
	const found: { readonly of: readonly Expression[]; readonly adds: boolean }[] = [];
	const visit = (node: Node, within: boolean): void => {
		const kind = isBinaryExpression(node) ? node.operatorToken.kind : undefined,
			adds = kind !== undefined && ADDS.has(kind);
		if (isBinaryExpression(node) && adds && !within)
			found.push({ of: [...addends(node.left), ...addends(node.right)], adds });
		if (isBinaryExpression(node) && kind !== undefined && BY_SIZE.has(kind))
			found.push({ of: [node.left, node.right], adds });
		node.forEachChild((child) => visit(child, adds || (within && isParenthesizedExpression(node))));
	};
	visit(sf, false);
	return found;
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
