// What a script may be wrong in and still run: a call whose refusal it is ready for, a field no row has, one read among
// others, and a name it only shows. Its answer says so, where a refusal would have it written again.
import { SyntaxKind, type Node, type SourceFile } from '@typescript/native/unstable/ast';
import {
	isArrayLiteralExpression,
	isBinaryExpression,
	isCallExpression,
	isConditionalExpression,
	isElementAccessExpression,
	isIdentifier,
	isNumericLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isStringLiteral,
	isTemplateSpan,
	isTryStatement,
	isTypeOfExpression
} from '@typescript/native/unstable/ast/is';
import {
	answeredAsIs,
	insideToolCall,
	MUTATING_SDK_METHODS,
	nodeAtSpan,
	propKeyName,
	toolMethodOf
} from './script.ts';

/** Where a complaint that stands is. */
export type Standing = { readonly pos: number; readonly end: number };

const isAccess = (node: Node) =>
	isPropertyAccessExpression(node) || isElementAccessExpression(node);
const isOr = (node: Node) =>
	isBinaryExpression(node) &&
	(node.operatorToken.kind === SyntaxKind.QuestionQuestionToken ||
		node.operatorToken.kind === SyntaxKind.BarBarToken);

/** Whether what stands at `[pos, end]` is given to a tool that changes nothing. */
export const asksOnly = (sf: SourceFile, pos: number, end: number): boolean =>
	readerOf(nodeAtSpan(sf, pos, end)) !== undefined;
/** The tool `node` is given to, but for one that writes. */
const readerOf = (node: Node | undefined): Node | undefined => {
	for (let at = node; at !== undefined; at = at.parent) {
		const method = isCallExpression(at) ? toolMethodOf(at) : undefined;
		if (method !== undefined) return MUTATING_SDK_METHODS.has(method) ? undefined : at;
	}
	return undefined;
};
/** What takes the refusal of a call at `node`: the `try` it stands in, or the call itself, `tools.read(…).catch(…)`. */
const takenBy = (node: Node): Node | undefined => {
	for (let at = node; at.parent !== undefined; at = at.parent) {
		const { parent } = at;
		if (isTryStatement(parent) && parent.tryBlock === at && parent.catchClause !== undefined)
			return at;
		if (
			isPropertyAccessExpression(parent) &&
			parent.expression === at &&
			parent.name.text === 'catch' &&
			isCallExpression(parent.parent)
		)
			return at;
	}
	return undefined;
};

/** Whether `[pos, end]` is a name in a read's list of fields, beside others that are none of the `standing`. */
const inFields = (
	sf: SourceFile,
	{ pos, end }: Standing,
	standing: readonly Standing[]
): boolean => {
	const name = nodeAtSpan(sf, pos, end),
		list = name?.parent,
		property = list?.parent;
	return (
		name !== undefined &&
		isStringLiteral(name) &&
		list !== undefined &&
		isArrayLiteralExpression(list) &&
		property !== undefined &&
		isPropertyAssignment(property) &&
		propKeyName(property.name) === 'fields' &&
		list.elements.some(
			(one) =>
				isStringLiteral(one) &&
				one.text !== 'id' &&
				!standing.some((wrong) => wrong.pos === one.getStart(sf))
		) &&
		insideToolCall(sf, pos, end)
	);
};

/** The reads of a request that asks several, each answered on its own, around `node`: the one it stands in. */
const oneOfSeveral = (node: Node | undefined): string | undefined => {
	for (let at = node; at?.parent !== undefined; at = at.parent) {
		const request = at.parent.parent;
		if (
			isPropertyAssignment(at) &&
			isObjectLiteralExpression(at.initializer) &&
			isObjectLiteralExpression(at.parent) &&
			request !== undefined &&
			isPropertyAssignment(request) &&
			propKeyName(request.name) === 'request' &&
			isObjectLiteralExpression(request.parent) &&
			isCallExpression(request.parent.parent) &&
			toolMethodOf(request.parent.parent) === 'read'
		)
			return at.parent.properties.length > 1 ? propKeyName(at.name) : undefined;
	}
	return undefined;
};
/** Whether `node` works on the rows of one of these reads, `r.<name>.rows.map(…)`: of one refused there are none. */
const ofRead = (sf: SourceFile, node: Node | undefined, names: ReadonlySet<string>): boolean => {
	for (let at = node; at?.parent !== undefined; at = at.parent) {
		const from =
			isCallExpression(at) && isAccess(at.expression)
				? at.expression.getText(sf)
				: isAccess(at)
					? at.getText(sf)
					: '';
		if ([...from.matchAll(/\.(\w+)/g)].some(([, name = '']) => names.has(name))) return true;
	}
	return false;
};
/** Whether the script changes anything. */
const writes = (sf: SourceFile): boolean => {
	let found = false;
	const visit = (node: Node): void => {
		if (found) return;
		const method = isCallExpression(node) ? toolMethodOf(node) : undefined;
		found = method !== undefined && MUTATING_SDK_METHODS.has(method);
		node.forEachChild(visit);
	};
	visit(sf);
	return found;
};

/** The whole of what is read and called from `node` on: `a.b?.slice(0, 3).length` of `a.b`. */
const chainFrom = (node: Node): Node => {
	let at = node;
	while (
		at.parent !== undefined &&
		(isAccess(at.parent) || isCallExpression(at.parent)) &&
		at.parent.expression === at
	)
		at = at.parent;
	return at;
};
/** Whether anything but the names in `wrong` is read by `key`, which a value of the script's own holds. */
const readBy = (sf: SourceFile, key: string, wrong: (node: Node) => boolean): boolean => {
	let found = false;
	const visit = (node: Node): void => {
		if (found) return;
		found =
			(isPropertyAccessExpression(node) && node.name.text === key && !wrong(node)) ||
			(isElementAccessExpression(node) &&
				isStringLiteral(node.argumentExpression) &&
				node.argumentExpression.text === key &&
				!wrong(node));
		node.forEachChild(visit);
	};
	visit(sf);
	return found;
};

const isEither = (node: Node) =>
	isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.BarBarToken;
/** The name at `[pos, end]`, which its value does not have, as one of several looked for: `row.flagged || row.status === 'open'`. */
const oneOfMany = (
	sf: SourceFile,
	{ pos, end }: Standing,
	wrong: (node: Node) => boolean
): string | undefined => {
	const found = nodeAtSpan(sf, pos, end),
		read = found === undefined || isAccess(found) ? found : found.parent;
	if (read === undefined || !isAccess(read)) return undefined;
	let at: Node = read;
	// (`row.flagged != null`)
	if (
		isBinaryExpression(at.parent) &&
		at.parent.left === at &&
		[SyntaxKind.ExclamationEqualsToken, SyntaxKind.ExclamationEqualsEqualsToken].includes(
			at.parent.operatorToken.kind
		) &&
		at.parent.right.kind === SyntaxKind.NullKeyword
	)
		at = at.parent;
	if (!isEither(at.parent)) return undefined;
	while (isEither(at.parent)) at = at.parent;
	const operands = (node: Node): readonly Node[] =>
		isEither(node) && isBinaryExpression(node)
			? [...operands(node.left), ...operands(node.right)]
			: [node];
	const holds = (node: Node): boolean => {
		let has = wrong(node);
		node.forEachChild((child) => {
			has ||= holds(child);
		});
		return has;
	};
	return operands(at).some((one) => !holds(one)) ? read.getText(sf) : undefined;
};

/**
 * The name at `[pos, end]`, which its value does not have, where the script does nothing with it but show it: under a key
 * of what it answers (`{ state: row.state }`) that nothing reads again.
 */
const onlyShown = (
	sf: SourceFile,
	{ pos, end }: Standing,
	wrong: (node: Node) => boolean
): string | undefined => {
	const found = nodeAtSpan(sf, pos, end),
		read = found === undefined || isAccess(found) ? found : found.parent;
	if (read === undefined || !isAccess(read)) return undefined;
	// (`row.shade ? size(row.shade) : null`: never come to, as the name it goes by is missing too)
	for (let above: Node = read; above.parent !== undefined; above = above.parent)
		if (
			isConditionalExpression(above.parent) &&
			above.parent.whenTrue === above &&
			above.parent.condition.getText(sf) === read.getText(sf)
		)
			return read.getText(sf);
	let at: Node = read,
		// whether something stands here for certain, put by the script in the place of what is missing
		given = false;
	for (;;) {
		const { parent } = at;
		if (parent === undefined) return undefined;
		if (isAccess(parent) && parent.expression === at) {
			// (what is read and called past `?.` goes by with it)
			if (!given && parent.questionDotToken === undefined) return undefined;
			at = chainFrom(at);
		} else if (isOr(parent) && isBinaryExpression(parent)) {
			// (a number put in its place would be read as counted)
			if (isNumericLiteral(parent.right)) return undefined;
			given = parent.left === at && !wrong(parent.right);
			at = parent;
		} else if (isConditionalExpression(parent)) {
			given = parent.condition === at;
			at = parent;
		} else if (isTemplateSpan(parent)) {
			given = true;
			at = parent.parent;
		} else if (isParenthesizedExpression(parent)) at = parent;
		// (`rows.map((row) => [row.name, row.email])`, answered as it is)
		else if (isArrayLiteralExpression(parent) && !insideToolCall(sf, pos, end) && answeredAsIs(parent)) return read.getText(sf);
		else if (isPropertyAssignment(parent) && isObjectLiteralExpression(parent.parent)) {
			const key = propKeyName(parent.name);
			return key === undefined ||
				insideToolCall(sf, pos, end) ||
				(!answeredAsIs(parent) && readBy(sf, key, wrong))
				? undefined
				: read.getText(sf);
		} else return undefined;
	}
};

/** Whether `node` is read only where its value is no list, `Array.isArray(p) ? p : p.rows`, of one that is a list. */
const ofNoList = (sf: SourceFile, node: Node): boolean => {
	const read = isAccess(node) ? node : node.parent;
	if (read === undefined || !isAccess(read)) return false;
	const asked = `Array.isArray(${read.expression.getText(sf)})`;
	for (let at: Node = read; at.parent !== undefined; at = at.parent)
		if (isConditionalExpression(at.parent) && at.parent.whenFalse === at && at.parent.condition.getText(sf) === asked) return true;
	return false;
};
/**
 * What the answer says of a script that runs with `standing`, all that is wrong in it; `undefined` where one of them
 * would stop it or have it answer wrongly.
 */
export const borneOf = (
	sf: SourceFile,
	standing: readonly Standing[]
): readonly string[] | undefined => {
	const nodes = standing.map(({ pos, end }) => nodeAtSpan(sf, pos, end)),
		wrong = (node: Node) =>
			standing.some(
				({ pos, end }) => pos >= node.getStart(sf) && end <= node.getEnd() && end === node.getEnd()
			),
		// (a call refused inside these leaves what comes after it unread)
		refused = nodes.flatMap((node) => {
			const taken = readerOf(node) === undefined || node === undefined ? undefined : takenBy(node);
			return taken === undefined ? [] : [taken];
		}),
		// (what a script writes goes by all it read)
		reads = !writes(sf),
		parts = new Set(reads ? nodes.flatMap((node) => oneOfSeveral(node) ?? []) : []),
		shown: string[] = [];
	for (const [i, one] of standing.entries()) {
		const node = nodes[i];
		// (`typeof tried` asks whether there is one)
		if (node?.parent !== undefined && (isTypeOfExpression(node.parent) || ofNoList(sf, node))) continue;
		if (refused.some((taken) => one.pos >= taken.getStart(sf) && one.end <= taken.getEnd()))
			continue;
		if (
			reads &&
			(inFields(sf, one, standing) || oneOfSeveral(node) !== undefined || ofRead(sf, node, parts))
		)
			continue;
		const name =
			node === undefined ? undefined : (onlyShown(sf, one, wrong) ?? oneOfMany(sf, one, wrong));
		if (name === undefined) return undefined;
		shown.push(name);
	}
	return shown.length === 0
		? []
		: [
				`Nothing has these names, so the answer leaves them undefined (which says nothing of the data): ${[...new Set(shown)].join(', ')}`
			];
};
