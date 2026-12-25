// The slips in how a refused script asks that its own words settle: each is one edit of its text, which the compiler then
// proves or undoes. What a script means by `order_by: [{ field: 'net', dir: 'desc' }]` is plain; what it means by a
// field no model has is not, and stays refused.
import {
	SyntaxKind,
	type ArrayLiteralExpression,
	type CallExpression,
	type ElementAccessExpression,
	type Expression,
	type Identifier,
	type Node,
	type ObjectLiteralExpression,
	type PropertyAccessExpression,
	type PropertyAssignment,
	type SourceFile
} from '@typescript/native/unstable/ast';
import {
	isArrayBindingPattern,
	isArrayLiteralExpression,
	isArrowFunction,
	isAwaitExpression,
	isBinaryExpression,
	isBindingElement,
	isCallExpression,
	isConditionalExpression,
	isBlock,
	isElementAccessExpression,
	isExpressionStatement,
	isForOfStatement,
	isFunctionDeclaration,
	isFunctionExpression,
	isIdentifier,
	isIfStatement,
	isInterfaceDeclaration,
	isNewExpression,
	isNumericLiteral,
	isObjectLiteralExpression,
	isPostfixUnaryExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isPropertySignatureDeclaration,
	isParameterDeclaration,
	isReturnStatement,
	isShorthandPropertyAssignment,
	isSpreadAssignment,
	isSpreadElement,
	isVariableDeclaration,
	isTypeLiteralNode
} from '@typescript/native/unstable/ast/is';
import { filterWord, plainWord, saysFilled } from '../../filter-words.ts';
import { answeredAsIs, eachOf, literalsOf, namesIn, propKeyName, READ_OPTIONS, RECORD_NOT_ID, REQUEST_KEPT, stringTextOf, toolMethodOf } from './script.ts';

/** Text put in place of `[start, end)`. */
export type Edit = { readonly start: number; readonly end: number; readonly text: string };
/** One slip: where it stands, the edits that say it as the API takes it, and what they made of it. `moves`: text put elsewhere as it was written. */
export type Mend = {
	readonly at: number;
	readonly edits: readonly Edit[];
	readonly said: string;
	readonly moves?: true;
	/** Made only when no other is left: what it is about may be another's doing. */
	readonly waits?: true;
};
/** A complaint of the check, in the words its author is told. */
export type Complaint = { readonly pos: number; readonly message: string };

const quoted = (name: string) => JSON.stringify(name);
/** `key: value` for each part of `path`, the last holding `value`: `{ party: { name: 'desc' } }`. */
const under = (path: readonly string[], value: string, between = ''): string =>
	path.reduceRight((inner, key, at) => {
		const held = at === path.length - 1 || between === '' ? inner : `{ ${between}: ${inner} }`;
		return `{ ${quoted(key)}: ${held} }`;
	}, value);

/** The property assignments around `pos`, outermost first, inside the argument of a `tools.read` or of the `tool` named. */
const propertiesAt = (sf: SourceFile, pos: number, tool = 'read'): readonly PropertyAssignment[] => {
	let found: readonly PropertyAssignment[] = [];
	const visit = (node: Node, inCall: boolean, above: readonly PropertyAssignment[]): void => {
		if (pos < node.getStart(sf) || pos >= node.getEnd()) return;
		const within = inCall || (isCallExpression(node) && toolMethodOf(node) === tool),
			here = within && isPropertyAssignment(node) ? [...above, node] : above;
		found = here;
		node.forEachChild((child) => visit(child, within, here));
	};
	visit(sf, false, []);
	return found;
};
const everyNode = (sf: SourceFile, seen: (node: Node) => void): void => {
	const visit = (node: Node): void => {
		seen(node);
		node.forEachChild(visit);
	};
	visit(sf);
};
/** The values of an object's properties by name, where every one is `name: value`. */
const valuesOf = (object: ObjectLiteralExpression): ReadonlyMap<string, Expression> | undefined => {
	const values = new Map<string, Expression>();
	for (const one of object.properties) {
		const key = isPropertyAssignment(one) ? propKeyName(one.name) : undefined;
		if (key === undefined || !isPropertyAssignment(one)) return undefined;
		values.set(key, one.initializer);
	}
	return values;
};
/** Every `fields: […]` a read of the script lists. */
const fieldLists = (sf: SourceFile): readonly ArrayLiteralExpression[] => {
	const lists: ArrayLiteralExpression[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAssignment(node) || propKeyName(node.name) !== 'fields') return;
		// (of a request kept under a name too, `const req = { orders: { fields: […] } }`)
		if (isArrayLiteralExpression(node.initializer)) lists.push(node.initializer);
	});
	return lists;
};
/** What a read groups by, one name or a list of them, at every place it says so. */
const groupedBy = (sf: SourceFile): readonly Expression[] => {
	const by: Expression[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAssignment(node) || propKeyName(node.name) !== 'by') return;
		if (propertiesAt(sf, node.initializer.getStart(sf)).some((one) => propKeyName(one.name) === 'aggregate'))
			by.push(...(isArrayLiteralExpression(node.initializer) ? node.initializer.elements : [node.initializer]));
	});
	return by;
};
const elementNamed = (list: ArrayLiteralExpression, name: string) =>
	list.elements.find((one) => stringTextOf(one) === name);
/** `name` taken out of a field list (`id` is always answered) and read as `joined` beside it. */
const besideFields = (sf: SourceFile, list: ArrayLiteralExpression, name: string, joined: string): readonly Edit[] => {
	const element = elementNamed(list, name);
	if (element === undefined) return [];
	const siblings = isObjectLiteralExpression(list.parent.parent) ? valuesOf(list.parent.parent) : undefined;
	return [
		{ start: element.getStart(sf), end: element.getEnd(), text: '"id"' },
		...(siblings?.has(name) === true
			? []
			: [{ start: list.getEnd(), end: list.getEnd(), text: `, ${quoted(name)}: ${joined}` }])
	];
};

/** `{ field: 'net', dir: 'desc' }` in an order, as `{ net: 'desc' }`. */
const orders = (sf: SourceFile, order: Expression): readonly Edit[] =>
	// (`['due', 'desc']` is one field and its way)
	isArrayLiteralExpression(order) && order.elements.length === 2 && /^(?:asc|desc)$/i.test(stringTextOf(order.elements[1] ?? order) ?? '') && /^\w+$/.test(stringTextOf(order.elements[0] ?? order) ?? '')
		? [{ start: order.getStart(sf), end: order.getEnd(), text: `{ ${order.elements[0]?.getText(sf)}: ${order.elements[1]?.getText(sf).toLowerCase()} }` }]
		: (isArrayLiteralExpression(order) ? order.elements : [order]).flatMap((one) => {
		const [, down, sorted = down, wayOf] = /^(?:-(\w[\w.]*)|(\w[\w.]*) (asc|desc))$/i.exec(stringTextOf(one) ?? '') ?? [];
		if (sorted !== undefined)
			return [{ start: one.getStart(sf), end: one.getEnd(), text: under(sorted.split('.'), quoted(wayOf?.toLowerCase() ?? 'desc')) }];
		const values = isObjectLiteralExpression(one) ? valuesOf(one) : undefined,
			[only] = values?.size === 1 ? values : [],
			// `slot.start`: a period sorts by its start
			[, period] = /^(\w+)\.(?:start|from)$/.exec(only?.[0] ?? stringTextOf(one) ?? '') ?? [];
		if (period !== undefined)
			return [{ start: one.getStart(sf), end: one.getEnd(), text: `{ ${period}: ${only?.[1].getText(sf) ?? '"asc"'} }` }];
		const field = values?.get('field'),
			direction = values?.get('dir') ?? values?.get('direction');
		if (field === undefined || values?.size !== (direction === undefined ? 1 : 2)) return [];
		const name = stringTextOf(field),
			way = direction === undefined ? 'asc' : stringTextOf(direction)?.toLowerCase();
		return name === undefined || way === undefined
			? []
			: [{ start: one.getStart(sf), end: one.getEnd(), text: under(name.split('.'), quoted(way)) }];
	});
/** `{ net: true, party: { name: true } }`, the names a read answers written as a choice, as its fields and joins. */
const chosen = (value: Expression): string | undefined => {
	const values = isObjectLiteralExpression(value) ? valuesOf(value) : undefined;
	if (values === undefined || values.size === 0) return undefined;
	const fields: string[] = [],
		joins: string[] = [];
	for (const [name, one] of values) {
		const below = one.kind === SyntaxKind.TrueKeyword ? undefined : chosen(one);
		if (one.kind === SyntaxKind.TrueKeyword) fields.push(name);
		else if (below === undefined) return undefined;
		else joins.push(`${quoted(name)}: { ${below} }`);
	}
	return [`fields: ${JSON.stringify(fields.length === 0 ? ['id'] : fields)}`, ...joins].join(', ');
};
const COMPARES: ReadonlySet<string> = new Set(['ne', 'lt', 'lte', 'gt', 'gte']);
/** The filters given a period, and how its ends are named: days `from` one `to` another, a time from its `start` to its `end`. */
const OF_PERIOD: ReadonlySet<string> = new Set(['overlaps', 'contained_by', 'starts_within', 'ends_within']);
const ENDS = [['from', 'to'], ['start', 'end']] as const;
/** The names a period's ends are asked by, each with what finds a period by that end. */
const PERIOD_END: ReadonlyMap<string, 'starts_within' | 'ends_within'> = new Map([
	['start', 'starts_within'],
	['from', 'starts_within'],
	['end', 'ends_within'],
	['to', 'ends_within']
]);
/** The first moment a range open at its start is taken from, as each kind of period writes its ends. */
const EVER = [
	{ ends: ['start', 'end'], first: '"1900-01-01T00:00:00.000Z"' },
	{ ends: ['from', 'to'], first: '"1900-01-01"' }
] as const;
/** What `{ gte: a, lt: b }` holds a value between; undefined where it compares by anything else. */
const boundsOf = (filter: Expression, sf: SourceFile) => {
	const values = isObjectLiteralExpression(filter) ? valuesOf(filter) : undefined,
		text = (...keys: readonly string[]) => keys.flatMap((key) => values?.get(key)?.getText(sf) ?? []),
		[after, ...more] = text('gte', 'gt'),
		[before, ...others] = text('lte', 'lt');
	return values === undefined || more.length + others.length > 0 || [after, before].filter((one) => one !== undefined).length !== values.size || values.size === 0
		? undefined
		: { after, before, whole: values.has('gt') || values.has('lt') };
};
/** A period compared as one moment is, `slot: { gte: a, lt: b }` or `slot: { start: { gte: a } }`: by when it starts, or the end it names. */
const periodCompared = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!message.includes("to type 'never'")) return [];
	const around = propertiesAt(sf, pos),
		at = around.findLastIndex(({ initializer }) => boundsOf(initializer, sf) !== undefined),
		asked = around[at],
		bounds = asked && boundsOf(asked.initializer, sf);
	if (asked === undefined || bounds === undefined || !around.slice(0, at).some(({ name }) => propKeyName(name) === 'where')) return [];
	const [named = '', dotted] = (propKeyName(asked.name) ?? '').split('.'),
		outer = around[at - 1],
		end = PERIOD_END.get(dotted ?? named),
		inner = dotted === undefined && end !== undefined && outer !== undefined,
		held = inner ? outer : asked,
		holder = around[at - (inner ? 2 : 1)];
	// (`product: { is: { … }, quantity: { lt: 0 } }`: no field of the link, whatever it is)
	if (holder !== undefined && !HOLDS_FIELDS.has(propKeyName(holder.name) ?? '')) return [];
	if (named === '' || (dotted !== undefined && end === undefined) || (inner && (!isObjectLiteralExpression(outer.initializer) || outer.initializer.properties.length > 1)))
		return [];
	const field = inner ? (propKeyName(outer.name) ?? '') : named,
		by = end ?? 'starts_within';
	return EVER.filter(({ ends: [start] }) => start === 'start' || !bounds.whole).map(({ ends: [start, last], first }) => ({
		at: pos,
		edits: [
			{
				start: held.getStart(sf),
				end: held.getEnd(),
				text: `${quoted(field)}: { ${by}: { ${start}: ${bounds.after ?? first}, ${last}: ${bounds.before ?? 'null'} } }`
			}
		],
		said: `${field} is a period, compared by when it ${by === 'starts_within' ? 'starts' : 'ends'}: { ${by}: { ${start}, ${last} } }`
	}));
};
/** The other names a period's ends have, for a period written under `ends`. */
const endsBeside = (ends: readonly string[]) => {
	const at = ENDS.findIndex((one) => ends.length > 0 && ends.every((end) => one.some((name) => name === end))),
		written = ENDS[at],
		others = ENDS[1 - at];
	return written === undefined || others === undefined ? undefined : { written, others };
};
/** A period with its ends under the names of the other kind: one written out, or one kept under a name. */
const otherEnds = (sf: SourceFile, period: Expression): readonly { readonly named: string; readonly edits: readonly Edit[] }[] => {
	if (isIdentifier(period) || isPropertyAccessExpression(period)) {
		const text = period.getText(sf);
		return ENDS.flatMap((ends) => {
			const beside = endsBeside(ends);
			if (beside === undefined) return [];
			const [from, to] = beside.written,
				[start, end] = beside.others;
			return [
				{
					named: `{ ${start}, ${end} }`,
					edits: [{ start: period.getStart(sf), end: period.getEnd(), text: `{ ${start}: ${text}.${from}, ${end}: ${text}.${to} }` }]
				}
			];
		});
	}
	if (!isObjectLiteralExpression(period)) return [];
	const written = period.properties.filter((one) => isPropertyAssignment(one) || isShorthandPropertyAssignment(one)),
		keys = written.map(({ name }) => propKeyName(name)),
		beside = endsBeside(keys.map((key) => key ?? ''));
	if (beside === undefined) return [];
	return [
		{
			named: `{ ${beside.others.join(', ')} }`,
			edits: written.flatMap((one, i) => {
				const other = beside.others[beside.written.findIndex((end) => end === keys[i])],
					start = one.name.getStart();
				if (other === undefined) return [];
				return [isPropertyAssignment(one) ? { start, end: one.name.getEnd(), text: quoted(other) } : { start, end: start, text: `${quoted(other)}: ` }];
			})
		}
	];
};
/** A period asked by the names the other kind of period gives its ends. */
const endsNamed = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	// (`slot: { start, end }` of a record's days, `from` and `to`)
	const [, end] = /^Object literal may only specify known properties, and '(start|end|from|to)' does not exist in type '\{ readonly (?:start|from): string; readonly (?:end|to): string/.exec(message) ?? [],
		written = end === undefined ? undefined : propertiesAt(sf, pos, 'act').at(-2);
	if (written !== undefined) return otherEnds(sf, written.initializer).map(({ named, edits }) => ({ at: pos, edits, said: `${propKeyName(written.name)} is ${named}` }));
	const around = propertiesAt(sf, pos),
		filter = around.findIndex(({ name }) => OF_PERIOD.has(propKeyName(name) ?? '')),
		field = around[filter - 1],
		period = around[filter];
	return field === undefined || period === undefined
		? []
		: otherEnds(sf, period.initializer).map(({ named, edits }) => ({ at: pos, edits, said: `${propKeyName(field.name)} is ${named}` }));
};
/** A period filtered by where it begins, `slot: { from: day }`, with no word on how: those that reach past it. */
const endAlone = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const at = propertiesAt(sf, pos).findLast(({ initializer }) => isObjectLiteralExpression(initializer)),
		ends = at !== undefined && isObjectLiteralExpression(at.initializer) ? valuesOf(at.initializer) : undefined,
		names = [...(ends?.keys() ?? [])],
		from = ends?.get('from') ?? ends?.get('start'),
		to = ends?.get('to') ?? ends?.get('end');
	return at === undefined || from === undefined || !/contained_by|to type 'never'/.test(message) || !names.every((name) => PERIOD_END.has(name))
		? []
		: ENDS.map(([first, last]) => ({
				at: pos,
				edits: [{ start: at.initializer.getStart(sf), end: at.initializer.getEnd(), text: `{ overlaps: { ${first}: ${from.getText(sf)}, ${last}: ${to?.getText(sf) ?? 'null'} } }` }],
				said: `${propKeyName(at.name)} is held to a period, overlaps: { ${first}, ${last} }`
			}));
};
/** A link to one of several models filtered by an id alone, `about: { eq: id }`: the record of any of them. */
const anyLinked = (sf: SourceFile, { pos, message }: Complaint, links: Workspace['links']): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		filter = around.findIndex(({ name }) => propKeyName(name) === 'where'),
		read = around[filter - 1],
		// (the read's own name, or the model it says it is of)
		said = read !== undefined && isObjectLiteralExpression(read.initializer) ? valuesOf(read.initializer)?.get('model') : undefined,
		model = (said && stringTextOf(said)) ?? (read && propKeyName(read.name)),
		at = around.slice(filter + 1).findLast(({ name }) => links.has(`${model}.${propKeyName(name)}`)),
		field = at === undefined ? '' : (propKeyName(at.name) ?? ''),
		targets = links.get(`${model}.${field}`) ?? [];
	if (filter < 1 || !/ has no '|to type 'never'/.test(message)) return [];
	const where = at?.parent;
	if (at === undefined || targets.length < 2 || !isObjectLiteralExpression(at.initializer) || where === undefined || !isObjectLiteralExpression(where)) return [];
	const each = targets.map((target) => `{ ${field}: { ${quoted(target)}: ${at.initializer.getText(sf)} } }`).join(', '),
		free = ['or', 'and'].find((name) => !hasProperty(where, name));
	return free === undefined
		? []
		: [{ at: pos, edits: [{ start: at.getStart(sf), end: at.getEnd(), text: free === 'or' ? `or: [${each}]` : `and: [{ or: [${each}] }]` }], said: `${field} may be any of ${targets.join(', ')}: the one with this id` }];
};
/** A period's end read off a row by the other kind's name for it: `row.slot.from` of `{ start, end }`. */
const endRead = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const [, name, first] = /^Property '(from|to|start|end)' does not exist on type '\{ readonly (from|start): /.exec(message) ?? [],
		beside = name === undefined ? undefined : endsBeside([name]);
	if (name === undefined || beside === undefined || beside.others[0] !== first) return [];
	const other = beside.others[beside.written.findIndex((end) => end === name)] ?? name,
		found: Mend[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos) return;
		found.push({
			at: pos,
			edits: [{ start: pos, end: node.name.getEnd(), text: other }],
			said: `${node.expression.getText(sf)} is { ${beside.others.join(', ')} }`
		});
	});
	return found;
};

/** `limit` written beside the models of a request, inside each of them that states none. */
const limitWithin = (request: ObjectLiteralExpression, limit: PropertyAssignment, sf: SourceFile): readonly Edit[] => {
	const at = request.properties.findIndex((one) => one === limit),
		before = request.properties[at - 1],
		after = request.properties[at + 1];
	return [
		{
			start: before?.getEnd() ?? limit.getStart(sf),
			end: before === undefined ? (after?.getStart(sf) ?? limit.getEnd()) : limit.getEnd(),
			text: ''
		},
		...request.properties.flatMap((one) => {
			const read = isPropertyAssignment(one) && one !== limit ? one.initializer : undefined;
			if (read === undefined || !isObjectLiteralExpression(read) || valuesOf(read)?.has('limit') !== false) return [];
			const inside = read.getStart(sf) + 1;
			return [{ start: inside, end: inside, text: ` limit: ${limit.initializer.getText(sf)},` }];
		})
	];
};

/** What says how to read, written right after a read it is not in (`orders: { … }, order_by: …, limit: 5`): inside it. */
const optionsWithin = (request: ObjectLiteralExpression, at: PropertyAssignment, sf: SourceFile): readonly Edit[] => {
	const { properties } = request;
	let first = properties.indexOf(at),
		last = first;
	while (saysHow(properties[first - 1])) first--;
	while (saysHow(properties[last + 1])) last++;
	const read = properties[first - 1],
		held = read !== undefined && isPropertyAssignment(read) && isObjectLiteralExpression(read.initializer) ? read.initializer : undefined,
		options = properties.slice(first, last + 1).filter(isPropertyAssignment),
		inside = held?.properties.at(-1);
	if (held === undefined || inside === undefined || options.some(({ name }) => hasProperty(held, propKeyName(name) ?? ''))) return [];
	return [
		{ start: inside.getEnd(), end: held.getEnd(), text: '' },
		{ start: properties[last]?.getEnd() ?? at.getEnd(), end: properties[last]?.getEnd() ?? at.getEnd(), text: ' }' }
	];
};

/** A property of a read left out, with the comma after it. */
const leaving = (sf: SourceFile, one: Node): Edit => {
	const comma = /^\s*,/.exec(sf.text.slice(one.getEnd()))?.[0].length ?? 0;
	return { start: one.getStart(sf), end: one.getEnd() + comma, text: '' };
};
const hasProperty = (object: ObjectLiteralExpression, key: string): boolean =>
	object.properties.some((one) => (isPropertyAssignment(one) || isShorthandPropertyAssignment(one)) && propKeyName(one.name) === key);
/** What a read says of rows, which its `aggregate` does not hold. */
const OF_ROWS: ReadonlySet<string> = new Set(['where', 'limit', 'order_by', 'fields']);
/** What a read says beside its model's name, which a request does not. */
const OF_READ: ReadonlySet<string> = new Set([...OF_ROWS, 'search', 'aggregate', 'history', 'approvals']);
/** Whether `one` says how to read. (`approvals: { … }` is a read of that name.) */
const saysHow = (one: Node | undefined): one is PropertyAssignment => {
	const key = one !== undefined && isPropertyAssignment(one) ? (propKeyName(one.name) ?? '') : '';
	return one !== undefined && isPropertyAssignment(one) && OF_READ.has(key) && !((key === 'history' || key === 'approvals') && isObjectLiteralExpression(one.initializer));
};
const NO_FIELDS = 'aggregate answers totals, without fields';
const UNSORTED = 'aggregate answers every group, unsorted: sort and slice them in the script';
/** A total grouped by `{ status: 'status' }`, a name for the group beside the field: by the field itself. */
const groupNamed = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		at = around.at(-1),
		unit = at && propKeyName(at.name),
		field = at === undefined ? undefined : stringTextOf(at.initializer);
	return at === undefined || unit === undefined || field === undefined || UNITS.has(unit) || propKeyName(around.at(-2)?.name ?? at.name) !== 'by' || !isObjectLiteralExpression(at.parent) || at.parent.properties.length !== 1
		? []
		: [{ at: pos, edits: [{ start: at.parent.getStart(sf), end: at.parent.getEnd(), text: quoted(field) }], said: `by takes the field itself, ${quoted(field)}` }];
};
/** What a read says beside its `aggregate`, which answers groups: `by` goes inside, rows' fields and their order go. */
const besideTotals = (
	sf: SourceFile,
	at: PropertyAssignment,
	key: string
): { readonly said: string; readonly edits: readonly Edit[] } | undefined => {
	const { parent } = at;
	if (!isObjectLiteralExpression(parent)) return undefined;
	const holder = parent.parent;
	if (isPropertyAssignment(holder) && propKeyName(holder.name) === 'aggregate' && OF_ROWS.has(key) && isObjectLiteralExpression(holder.parent)) {
		// (the first of unsorted groups are not the ones it asks for)
		const sorted = key === 'order_by' || (key === 'limit' && hasProperty(parent, 'order_by')),
			beside = !sorted && key !== 'fields' && !hasProperty(holder.parent, key);
		return {
			said: sorted ? UNSORTED : key === 'fields' ? NO_FIELDS : `${key} goes beside aggregate, not in it`,
			edits: [leaving(sf, at), ...(beside ? [{ start: holder.getEnd(), end: holder.getEnd(), text: `, ${at.getText(sf)}` }] : [])]
		};
	}
	const counted = parent.properties.filter(isPropertyAssignment).find(({ name }) => propKeyName(name) === 'aggregate'),
		aggregate = counted?.initializer;
	if (counted === undefined || aggregate === undefined || !isObjectLiteralExpression(aggregate)) return undefined;
	const asked = [...(valuesOf(aggregate)?.keys() ?? [])],
		of = isPropertyAssignment(holder) ? propKeyName(holder.name) : undefined;
	// (`aggregate: { count: true }, fields: […]`, and its rows are read: they come with how many there are)
	if (of !== undefined && key !== 'by' && hasProperty(parent, 'fields') && asked.length === 1 && asked[0] === 'count' && new RegExp(`\\.${of}\\??\\.rows\\b(?!\\??\\.?\\[0\\]\\??\\.count\\b)`).test(sf.text))
		return { said: 'rows are answered with their total: aggregate left out', edits: [leaving(sf, counted)] };
	if (key === 'by' && !hasProperty(aggregate, 'by')) {
		const inside = aggregate.getStart(sf) + 1;
		return {
			said: 'by goes inside aggregate',
			edits: [leaving(sf, at), { start: inside, end: inside, text: ` by: ${at.initializer.getText(sf)},` }]
		};
	}
	if (key === 'fields') return { said: NO_FIELDS, edits: [leaving(sf, at)] };
	if (key === 'search' && !isObjectLiteralExpression(at.initializer)) {
		const where = parent.properties.filter(isPropertyAssignment).find(({ name }) => propKeyName(name) === 'where'),
			said = 'totals of a search are of where: { $search }',
			words = `$search: ${at.initializer.getText(sf)}`;
		if (where === undefined) return { said, edits: [{ start: at.getStart(sf), end: at.getEnd(), text: `where: { ${words} }` }] };
		if (!isObjectLiteralExpression(where.initializer) || hasProperty(where.initializer, '$search')) return undefined;
		const inside = where.initializer.getStart(sf) + 1;
		return { said, edits: [leaving(sf, at), { start: inside, end: inside, text: ` ${words},` }] };
	}
	if (key !== 'order_by') return undefined;
	// (the first of unsorted groups are not the ones it asks for)
	const limit = parent.properties.find((one) => isPropertyAssignment(one) && propKeyName(one.name) === 'limit');
	return {
		said: UNSORTED,
		edits: [at, ...(limit === undefined ? [] : [limit])].map((one) => leaving(sf, one))
	};
};

/** A text that holds `value` between `before` and `after`, as `like` takes it. */
const likeText = (value: Expression, sf: SourceFile, before: string, after: string): string => {
	const text = stringTextOf(value);
	return text === undefined ? `like: \`${before}\${${value.getText(sf)}}${after}\`` : `like: ${quoted(`${before}${text}${after}`)}`;
};
const empty = (value: Expression) => value.kind === SyntaxKind.NullKeyword;
/** A day or a time held to a period, `{ start, end }` or `{ from, to }`: from its first moment, up to its end or through its last day. */
const within = (value: Expression, sf: SourceFile): readonly string[] => {
	const values = isObjectLiteralExpression(value) ? valuesOf(value) : undefined,
		written = ENDS.find((ends) => values !== undefined && values.size > 0 && [...values.keys()].every((key) => ends.some((end) => end === key)));
	if (values === undefined || written === undefined) return [];
	const bounds = [['gte', values.get(written[0])] as const, [written[1] === 'end' ? 'lt' : 'lte', values.get(written[1])] as const].flatMap(
		([op, bound]) => (bound === undefined || empty(bound) ? [] : [`${op}: ${bound.getText(sf)}`])
	);
	return bounds.length === 0 ? [] : [bounds.join(', ')];
};
/** A period held to a whole period, `slot: { gte: { from, to } }`: those that share a moment with it. */
const sharing = (value: Expression, sf: SourceFile): readonly string[] => {
	const values = isObjectLiteralExpression(value) ? valuesOf(value) : undefined;
	return values?.size === 2 && ENDS.some((ends) => ends.every((end) => values.has(end))) ? [`overlaps: ${value.getText(sf)}`] : [];
};
/** The comparisons other query languages have, by their plain words, as a filter here says them: of several readings, the likeliest first. */
const OPERATORS: { readonly [name: string]: (value: Expression, sf: SourceFile) => readonly string[] } = {
	// (one value a list is held to: the list holds it)
	eq: (value, sf) => [empty(value) ? 'is_null: true' : `has: ${value.getText(sf)}`],
	ne: (value) => (empty(value) ? ['is_null: false'] : []),
	equals: (value, sf) => [empty(value) ? 'is_null: true' : `eq: ${value.getText(sf)}`],
	neq: (value, sf) => [empty(value) ? 'is_null: false' : `ne: ${value.getText(sf)}`],
	notequals: (value, sf) => [empty(value) ? 'is_null: false' : `ne: ${value.getText(sf)}`],
	search: (value, sf) => [likeText(value, sf, '%', '%')],
	matches: (value, sf) => [likeText(value, sf, '%', '%')],
	is: (value) => (empty(value) ? ['is_null: true'] : []),
	isnot: (value) => (empty(value) ? ['is_null: false'] : []),
	contains: (value, sf) => [likeText(value, sf, '%', '%'), `has: ${value.getText(sf)}`],
	includes: (value, sf) => [likeText(value, sf, '%', '%'), `has: ${value.getText(sf)}`],
	startswith: (value, sf) => [likeText(value, sf, '', '%')],
	endswith: (value, sf) => [likeText(value, sf, '%', '')],
	before: (value, sf) => [`lt: ${value.getText(sf)}`],
	after: (value, sf) => [`gt: ${value.getText(sf)}`],
	between: (value, sf) => {
		const [from, to, ...more] = isArrayLiteralExpression(value) ? value.elements : [];
		return from === undefined || to === undefined || more.length > 0 ? [] : [`gte: ${from.getText(sf)}, lte: ${to.getText(sf)}`];
	},
	startswithin: within,
	endswithin: within,
	containedby: within,
	overlaps: within,
	gte: sharing
};
/** What `key: value` says as a comparison here, in every reading it has. */
const comparisonOf = (key: string, value: Expression, sf: SourceFile): readonly string[] => {
	const word = plainWord(key),
		said = Object.hasOwn(OPERATORS, word) ? (OPERATORS[word]?.(value, sf) ?? []) : [],
		known = filterWord(key);
	// (`$eq: 'a'` is `eq` before it is anything else; what is held to null is empty)
	if (known !== undefined && known !== key && !empty(value)) return [`${known}: ${value.getText(sf)}`, ...said];
	if (said.length > 0) return said;
	if (saysFilled(key)) return [`is_null: ${value.kind === SyntaxKind.FalseKeyword}`];
	return known === undefined ? [] : [`${known}: ${value.getText(sf)}`];
};
/** What a filter's object stands under when its keys are fields and not comparisons. */
const HOLDS_FIELDS: ReadonlySet<string> = new Set(['where', 'and', 'or', 'not', 'is', 'some', 'none', 'every']);
/** A comparison no filter here has, or a field's own `not`, by what it says elsewhere. */
const operatorMeant = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		where = around.findIndex(({ name }) => propKeyName(name) === 'where');
	if (where < 0) return [];
	const last = around.at(-1),
		holder = around.at(-2);
	// (`AND: […]`, `$or: […]`)
	const joining = around.slice(where + 1).find(({ name }) => ['and', 'or', 'not'].includes(filterWord(propKeyName(name) ?? '') ?? '') && !HOLDS_FIELDS.has(propKeyName(name) ?? '')),
		joined = joining && propKeyName(joining.name),
		word = joined === undefined ? undefined : filterWord(joined);
	if (joining !== undefined && word !== undefined)
		return [{ at: pos, edits: [{ start: joining.name.getStart(sf), end: joining.name.getEnd(), text: word }], said: `${joined} is ${word}`, moves: true }];
	// `due_on: null`: a field that is empty
	if (last !== undefined && holder !== undefined && empty(last.initializer) && HOLDS_FIELDS.has(propKeyName(holder.name) ?? '') && !HOLDS_FIELDS.has(propKeyName(last.name) ?? ''))
		return [
			{
				at: pos,
				edits: [{ start: last.initializer.getStart(sf), end: last.initializer.getEnd(), text: '{ is_null: true }' }],
				said: `${propKeyName(last.name)}: null read as { is_null: true }`
			}
		];
	for (let i = around.length - 1; i > where + 1; i--) {
		const at = around[i],
			field = around[i - 1],
			key = at && propKeyName(at.name),
			name = field && propKeyName(field.name);
		if (at === undefined || field === undefined || key === undefined || name === undefined || HOLDS_FIELDS.has(name)) continue;
		const value = at.initializer,
			start = at.getStart(sf),
			end = at.getEnd();
		if (key === 'not') {
			if (!isObjectLiteralExpression(field.initializer) || field.initializer.properties.length > 1) return [];
			const text = !isObjectLiteralExpression(value)
				? `${quoted(name)}: { ${empty(value) ? 'is_null: false' : `ne: ${value.getText(sf)}`} }`
				: isObjectLiteralExpression(field.parent) && !hasProperty(field.parent, 'not')
					? `not: { ${quoted(name)}: ${value.getText(sf)} }`
					: undefined;
			return text === undefined
				? []
				: [{ at: pos, edits: [{ start: field.getStart(sf), end: field.getEnd(), text }], said: `not stands before the field: ${isObjectLiteralExpression(value) ? `not: { ${name}: … }` : text}`, moves: true }];
		}
		const said = comparisonOf(key, value, sf);
		if (said.length > 0)
			// (a period moved under its filter may still name its ends otherwise)
			return said.map((text) => ({ at: pos, edits: [{ start, end, text }], said: `${name}: { ${key} } read as { ${text} }`, ...(key === 'gte' ? { moves: true as const } : {}) }));
	}
	return [];
};

/** What a filter's own object is asked by, and what holds other filters. */
const COMPARISONS: ReadonlySet<string> = new Set([
	...HOLDS_FIELDS, ...COMPARES, 'eq', 'in', 'not_in', 'like', 'has', 'is_null', 'overlaps', 'contains', 'contained_by', 'starts_within', 'ends_within', 'older_than', 'folded', 'digits'
]);
/** `where: { booking: { customer: { name: { like } } } }`: every link the filter goes through written as one. */
const throughLinks = (sf: SourceFile, around: readonly PropertyAssignment[]): { readonly edit: Edit; readonly said: string } | undefined => {
	const where = around.findIndex(({ name }) => propKeyName(name) === 'where'),
		first = where < 0 ? undefined : around.slice(where + 1).find(({ name }) => !HOLDS_FIELDS.has(propKeyName(name) ?? ''));
	if (first === undefined) return undefined;
	const path: string[] = [];
	const written = (value: Expression): string => {
		const values = isObjectLiteralExpression(value) ? valuesOf(value) : undefined;
		if (values === undefined || values.size === 0 || [...values.keys()].some((key) => COMPARISONS.has(key))) return value.getText(sf);
		return `{ is: { ${[...values].map(([name, one]) => `${quoted(name)}: ${written(one)}`).join(', ')} } }`;
	};
	const deep = (value: Expression): number => {
		const values = isObjectLiteralExpression(value) ? valuesOf(value) : undefined;
		return values === undefined || [...values.keys()].some((key) => COMPARISONS.has(key)) ? 0 : 1 + Math.max(0, ...[...values.values()].map(deep));
	};
	if (deep(first.initializer) < 2) return undefined;
	path.push(propKeyName(first.name) ?? '');
	return {
		edit: { start: first.initializer.getStart(sf), end: first.initializer.getEnd(), text: written(first.initializer) },
		said: `a filter through links is ${path[0]}: { is: { <link>: { is: … } } }`
	};
};

/** Joins written into the list of fields, `fields: ["name", "party", { fields: ["name"] }]` or `{ party: ["name"] }`: beside it. */
const joinsInFields = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const field = propertiesAt(sf, pos).findLast(({ name }) => propKeyName(name) === 'fields'),
		list = field?.initializer,
		read = field?.parent;
	if (field === undefined || list === undefined || !isArrayLiteralExpression(list) || read === undefined || !isObjectLiteralExpression(read)) return [];
	const names: string[] = [],
		joins = new Map<string, string>();
	for (const [i, one] of list.elements.entries()) {
		const values = isObjectLiteralExpression(one) ? valuesOf(one) : undefined;
		if (values === undefined) names.push(one.getText(sf));
		else if (values.has('fields')) {
			const link = stringTextOf(list.elements[i - 1] ?? one);
			if (link === undefined) return [];
			names.pop();
			joins.set(link, one.getText(sf));
		} else
			for (const [link, asked] of values)
				if (isArrayLiteralExpression(asked)) joins.set(link, `{ fields: ${asked.getText(sf)} }`);
				else if (isObjectLiteralExpression(asked)) joins.set(link, asked.getText(sf));
				else return [];
	}
	if (joins.size === 0) return [];
	const text = [
		`fields: [${(names.length === 0 ? ['"id"'] : names.filter((name) => !joins.has(name.slice(1, -1)))).join(', ')}]`,
		...[...joins].filter(([link]) => !hasProperty(read, link)).map(([link, asked]) => `${quoted(link)}: ${asked}`)
	].join(', ');
	return [{ at: pos, edits: [{ start: field.getStart(sf), end: field.getEnd(), text }], said: `${[...joins.keys()].join(', ')}: joined beside fields, not in it`, moves: true }];
};

/** The verbs `act` writes by. */
const WRITE_VERBS: ReadonlySet<string> = new Set(['create', 'update', 'delete', 'import']);
/** `acts: { orders: { create: […] } }`: each write under its model and verb, `"orders.create"`. */
const actsByModel = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos, 'act'),
		[acts, model] = around,
		input = acts?.parent;
	// (its whole input under one name, `act({ input: { acts } })`)
	if (acts !== undefined && propKeyName(acts.name) === 'input' && isObjectLiteralExpression(acts.initializer) && input !== undefined && isObjectLiteralExpression(input) && input.properties.length === 1)
		return [
			// (the writes themselves under that name, `{ input: { orders: { update: […] } } }`)
			hasProperty(acts.initializer, 'acts')
				? { at: pos, edits: [{ start: input.getStart(sf), end: input.getEnd(), text: acts.initializer.getText(sf) }], said: 'act takes acts itself, not under input', moves: true }
				: { at: pos, edits: [{ start: acts.name.getStart(sf), end: acts.name.getEnd(), text: 'acts' }], said: 'the writes stand under acts, not input', moves: true }
		];
	const verbs = model !== undefined && propKeyName(acts?.name ?? model.name) === 'acts' && isObjectLiteralExpression(model.initializer) ? valuesOf(model.initializer) : undefined,
		name = model && propKeyName(model.name);
	if (model === undefined || name === undefined || verbs === undefined || verbs.size === 0 || ![...verbs.keys()].every((verb) => WRITE_VERBS.has(verb))) return [];
	return [
		{
			at: pos,
			edits: [{ start: model.getStart(sf), end: model.getEnd(), text: [...verbs].map(([verb, rows]) => `${quoted(`${name}.${verb}`)}: ${rows.getText(sf)}`).join(', ') }],
			said: `${name}: { ${[...verbs.keys()].join(', ')} } is written ${[...verbs.keys()].map((verb) => quoted(`${name}.${verb}`)).join(', ')}`,
			moves: true
		}
	];
};

/** A relation `X` a read does not have where it asks it, `{ booking: { … }, customer: { … } }`: of a record it joins there, or of the one above. */
const joinedElsewhere = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^'(\w+)' is no relation of /.exec(message)?.[1],
		around = propertiesAt(sf, pos),
		at = around.at(-1),
		read = at?.parent;
	if (name === undefined || at === undefined || propKeyName(at.name) !== name || read === undefined || !isObjectLiteralExpression(read)) return [];
	if (!isObjectLiteralExpression(at.initializer)) return [];
	const asked = at.initializer.properties.length === 0 ? '{}' : at.initializer.getText(sf),
		found: Mend[] = [];
	const readBy = (from: RegExp, to: (before: string) => string): Edit[] =>
		[...sf.text.matchAll(from)].flatMap(({ index, 0: text, 1: before = '' }) =>
			index >= read.getStart(sf) && index < read.getEnd() ? [] : [{ start: index, end: index + text.length, text: to(before) }]
		);
	// an empty join of what is a field of the row
	if (asked === '{}') {
		const fields = read.properties.filter(isPropertyAssignment).find((one) => propKeyName(one.name) === 'fields')?.initializer;
		if (fields !== undefined && isArrayLiteralExpression(fields))
			found.push({
				at: pos,
				edits: [leaving(sf, at), ...(elementNamed(fields, name) === undefined ? [{ start: fields.getEnd() - 1, end: fields.getEnd() - 1, text: `, ${quoted(name)}` }] : [])],
				said: `${name} is a field: in fields`
			});
	}
	for (const beside of read.properties) {
		const link = isPropertyAssignment(beside) ? propKeyName(beside.name) : undefined;
		if (link === undefined || beside === at || READ_OPTIONS.has(link) || !isPropertyAssignment(beside) || !isObjectLiteralExpression(beside.initializer) || hasProperty(beside.initializer, name)) continue;
		const inside = beside.initializer.getEnd() - 1,
			comma = beside.initializer.properties.length === 0 ? '' : ', ';
		found.push({
			at: pos,
			edits: [
				leaving(sf, at),
				{ start: inside, end: inside, text: `${comma}${quoted(name)}: ${asked}` },
				...readBy(new RegExp(`(\\b(?!${link}\\b)\\w+)\\??\\.${name}\\b`, 'g'), (before) => `${before}.${link}?.${name}`)
			],
			said: `${name} is joined through ${link}: ${link}: { ${name}: … }`
		});
	}
	const above = around.at(-2),
		over = above?.parent;
	if (above !== undefined && over !== undefined && isObjectLiteralExpression(over) && !hasProperty(over, name) && around.length > 2)
		found.push({
			at: pos,
			edits: [
				leaving(sf, at),
				{ start: above.getEnd(), end: above.getEnd(), text: `, ${quoted(name)}: ${asked}` },
				...readBy(new RegExp(`\\??\\.${propKeyName(above.name)}\\??\\.${name}\\b`, 'g'), () => `.${name}`)
			],
			said: `${name} is joined beside ${propKeyName(above.name)}, not in it`
		});
	return found;
};

/** A ledger's filters by the names other logs have for them. */
const LEDGER_FILTERS: { readonly [name: string]: string } = { state: 'status', severity: 'level', name: 'automation', message: 'text', actor: 'actor_id', user: 'person', user_id: 'person', run_id: 'run', record_id: 'record' };
/** What is asked under another option's name: a search by `$similar` or `$search`, one within `where`, and an order by a field no row has. */
const askedElsewhere = (sf: SourceFile, { pos, message }: Complaint, models: readonly string[]): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		at = around.at(-1),
		key = at && propKeyName(at.name);
	if (at === undefined || key === undefined) return [];
	// (`request: { model: 'orders', fields: […] }`: one read, its model beside its options)
	const request = around.find(({ name }) => propKeyName(name) === 'request')?.initializer,
		options = request !== undefined && isObjectLiteralExpression(request) ? request.properties : undefined,
		of = options?.find((one) => isPropertyAssignment(one) && propKeyName(one.name) === 'model'),
		model = of !== undefined && isPropertyAssignment(of) ? stringTextOf(of.initializer) : undefined;
	if (request !== undefined && options !== undefined && model !== undefined && models.includes(model))
		return [
			{
				at: pos,
				edits: [{ start: request.getStart(sf), end: request.getEnd(), text: `{ ${quoted(model)}: { ${options.filter((one) => one !== of).map((one) => one.getText(sf)).join(', ')} } }` }],
				said: `a request names its models: ${model}: { … }`
			}
		];
	const filtered = around.some(({ name }) => propKeyName(name) === 'where'),
		named = (name: string) => ({ start: at.name.getStart(sf), end: at.name.getEnd(), text: name });
	if (!filtered && (key === '$similar' || key === '$search')) return [{ at: pos, edits: [named('search')], said: `${key} is asked as search` }];
	if (key === 'search' && propKeyName(around.at(-2)?.name ?? at.name) === 'where') return [{ at: pos, edits: [named('$search')], said: 'a search within where is $search' }];
	const ledger = /^'(\w+)' is no relation of \$/.exec(message)?.[1],
		meant = ledger === undefined || ledger !== key ? undefined : LEDGER_FILTERS[ledger];
	if (meant !== undefined) return [{ at: pos, edits: [named(meant)], said: `${key} is asked as ${meant}` }];
	// (`$audit: { all: true }`: every one is what no filter asks)
	if (key === 'all' && at.initializer.getText(sf) === 'true' && propKeyName(around.at(-2)?.name)?.startsWith('$') === true)
		return [{ at: pos, edits: [leaving(sf, at)], said: 'all are read where nothing is filtered: all left out' }];
	const ofLedger = around.some(({ name }) => /^\$/.test(propKeyName(name) ?? '')) && !READ_OPTIONS.has(key);
	if ((filtered || ofLedger) && /^Type '[^']* \| null' is not assignable to type '[^']* & \{ (?:readonly )?eq\?/.test(message))
		return [{ at: pos, edits: [{ start: at.initializer.getStart(sf), end: at.initializer.getEnd(), text: `{ eq: (${at.initializer.getText(sf)})! }` }], said: `${key} is filtered by { eq: … }` }];
	return [];
};

/** How few rows a read may ask for before which ones they are says something: its order is then no matter to pass over. */
const FEW = 50;
/** An order by what these rows do not have, of a read that asks for all of them, or for many: left out. */
const unordered = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const order = propertiesAt(sf, pos).find(({ name }) => propKeyName(name) === 'order_by'),
		read = order === undefined || !isObjectLiteralExpression(order.parent) ? undefined : valuesOf(order.parent),
		limit = read?.get('limit');
	return order === undefined || read === undefined || read.has('aggregate') || (limit !== undefined && !(isNumericLiteral(limit) && Number(limit.text) >= FEW))
		? []
		: [{ at: pos, edits: [leaving(sf, order)], said: `these rows cannot be ordered by ${order.initializer.getText(sf)}: they come in their own order` }];
};

/** The revisions, or the approvals, of what a read joins, which only the record it reads has: left out. */
const historyBelow = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		at = around.at(-1),
		key = at && propKeyName(at.name);
	return at === undefined || (key !== 'history' && key !== 'approvals') || around.length < 4
		? []
		: [{ at: pos, edits: [leaving(sf, at)], said: `${key} is of the records a read is of, not of those it joins: left out of ${propKeyName(around.at(-2)?.name ?? at.name)}, which has its own when read by its model` }];
};
/** A request kept under a name, `const req = { … }`, that only its calls are given: written inside them, where each part of it is checked. */
const requestInside = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = propertiesAt(sf, pos).at(-1)?.initializer;
	if (message !== REQUEST_KEPT || name === undefined || !isIdentifier(name)) return [];
	let held: Expression | undefined,
		otherwise = false;
	const calls: Node[] = [];
	everyNode(sf, (node) => {
		if (!isIdentifier(node) || node.text !== name.text) return;
		const { parent } = node;
		if (isVariableDeclaration(parent) && parent.name === node && parent.type === undefined) held = parent.initializer;
		else if (isPropertyAssignment(parent) && parent.initializer === node && propKeyName(parent.name) === 'request') calls.push(node);
		else if (!(isPropertyAssignment(parent) && parent.name === node) && !(isPropertyAccessExpression(parent) && parent.name === node)) otherwise = true;
	});
	const written = held;
	return otherwise || written === undefined || !isObjectLiteralExpression(written)
		? []
		: [{ at: pos, edits: calls.map((call) => ({ start: call.getStart(sf), end: call.getEnd(), text: written.getText(sf) })), said: `${name.text} is read as it is written`, moves: true }];
};
/** A column written with or without its `_id`: by the name the model has it. */
const columnNamed = (sf: SourceFile, { pos, message }: Complaint, fields: Workspace['fields']): readonly Mend[] => {
	const around = propertiesAt(sf, pos, 'act'),
		at = around.at(-1),
		name = at && propKeyName(at.name),
		[, write] = around,
		[model = ''] = (write === undefined ? '' : (propKeyName(write.name) ?? '')).split('.'),
		other = name === undefined ? '' : name.endsWith('_id') ? name.slice(0, -3) : `${name}_id`;
	return at === undefined || name === undefined || around.length !== 3 || !message.includes('does not exist in type') || !isObjectLiteralExpression(at.parent) ||
		fields.get(model)?.has(name) !== false || !fields.get(model)?.has(other) || hasProperty(at.parent, other)
		? []
		: [{ at: pos, edits: [{ start: at.name.getStart(sf), end: at.name.getEnd(), text: other }], said: `${model} has ${other}, not ${name}` }];
};
/** An output its model does not have, `output: 'full'`: its default, by which the rest of the read is then checked. */
const noOutput = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const at = propertiesAt(sf, pos).at(-1);
	return at === undefined || propKeyName(at.name) !== 'output' || !message.includes("to type 'never'") || [undefined, 'default'].includes(stringTextOf(at.initializer))
		? []
		: [{ at: pos, edits: [leaving(sf, at)], said: `there is no output ${at.initializer.getText(sf)}: read as its default`, moves: true }];
};
/** An output that lacks what its read names, `output: 'directory', where: { active: … }`: its default, where that has it. */
const outputLacks = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!/^'[^']+' is no field of |to type 'never'|does not exist in type/.test(message)) return [];
	const read = propertiesAt(sf, pos)
			.toReversed()
			.map(({ parent }) => parent)
			.find((one): one is ObjectLiteralExpression => isObjectLiteralExpression(one) && hasProperty(one, 'output')),
		output = read?.properties.find((one): one is PropertyAssignment => isPropertyAssignment(one) && propKeyName(one.name) === 'output'),
		name = output && stringTextOf(output.initializer);
	return output === undefined || name === undefined || name === 'default'
		? []
		: [{ at: pos, edits: [leaving(sf, output)], said: `the output ${name} lacks what this read names: read as the default` }];
};
/** What names no read in a request and asks nothing, `{ orders: { … }, _x: 0 }`: left out. */
const noRead = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const [request, at, more] = propertiesAt(sf, pos);
	return at === undefined || more !== undefined || !message.includes("to type 'never'") || propKeyName(request?.name) !== 'request' ||
		!isObjectLiteralExpression(at.parent) || at.parent.properties.length < 2 || !(isNumericLiteral(at.initializer) || at.initializer.kind === SyntaxKind.NullKeyword || at.initializer.kind === SyntaxKind.TrueKeyword || at.initializer.getText(sf) === 'undefined')
		? []
		: [{ at: pos, edits: [leaving(sf, at)], said: `${propKeyName(at.name) ?? ''} names no read: left out` }];
};
/** A time the move of a state fills, `resolved_at` beside `status: 'resolved'`: left to it. */
const stamped = (sf: SourceFile, { pos, message }: Complaint, stamps: Workspace['stamps']): readonly Mend[] => {
	const [, write, ...below] = propertiesAt(sf, pos, 'act'),
		at = below.at(-1),
		[model = ''] = (write === undefined ? '' : (propKeyName(write.name) ?? '')).split('.'),
		name = at === undefined ? '' : (propKeyName(at.name) ?? '');
	return at === undefined || !message.includes('does not exist in type') || stamps.get(model)?.has(name) !== true || !isObjectLiteralExpression(at.parent) || at.parent.properties.length < 2
		? []
		: [{ at: pos, edits: [leaving(sf, at)], said: `${name} is filled when the state moves: not written here` }];
};
/** A column written that its model does not take, with its value: without it, the rest of the write is checked. */
export const notTaken = (sf: SourceFile, { pos, message }: Complaint): readonly Edit[] => {
	const at = propertiesAt(sf, pos, 'act').slice(2).at(-1);
	return at === undefined || !message.includes('does not exist in type') || at.name.getStart(sf) !== pos ? [] : [leaving(sf, at)];
};
/** A row's file given where its id is taken, `read_file({ id: row.paper })`. */
const fileAsId = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const found: Mend[] = [];
	if (/^(?:Type|Argument of type) 'FileRef(?: \| (?:null|undefined))*' is not assignable to /.test(message))
		everyNode(sf, (node) => {
			if (!isPropertyAssignment(node) || node.name.getStart(sf) !== pos || !isPropertyAccessExpression(node.initializer)) return;
			const end = node.initializer.getEnd();
			found.push({ at: pos, edits: [{ start: end, end, text: '.id' }], said: `${node.initializer.getText(sf)} is the file: its id is ${node.initializer.getText(sf)}.id` });
		});
	return found;
};
/** What a filter says of nothing, `search: undefined`: left out. */
const saysNothing = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		at = around.at(-1);
	if (at === undefined) return [];
	const said = at.initializer.getText(sf),
		key = propKeyName(at.name) ?? '';
	// (within a filter, null is a value)
	return said === 'undefined' || (said === 'null' && READ_OPTIONS.has(key) && !around.slice(0, -1).some(({ name }) => propKeyName(name) === 'where'))
		? [{ at: pos, edits: [leaving(sf, at)], said: `${key}: ${said} asks nothing: left out` }]
		: [];
};

/** A link filtered by its id's name, `company_id: { ne: null }` or `{ name: … }`, where the model calls it `company`. */
const linkFiltered = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		where = around.findIndex(({ name }) => propKeyName(name) === 'where'),
		at = where < 0 || !message.includes("to type 'never'") ? undefined : around.slice(where + 1).find(({ name }) => !HOLDS_FIELDS.has(propKeyName(name) ?? '')),
		name = at && propKeyName(at.name);
	if (at === undefined || name === undefined) return [];
	const other = name.endsWith('_id') ? name.slice(0, -'_id'.length) : `${name}_id`,
		values = isObjectLiteralExpression(at.initializer) ? valuesOf(at.initializer) : undefined,
		[[op, value] = ['', at.initializer]] = [...(values ?? [])],
		text =
			values?.size === 1 && empty(value) && (op === 'ne' || op === 'eq' || op === 'is')
				? `{ is_null: ${op !== 'ne'} }`
				: values !== undefined && ![...values.keys()].some((key) => COMPARISONS.has(key))
					? `{ is: ${at.initializer.getText(sf)} }`
					: at.initializer.getText(sf);
	return [{ at: pos, edits: [{ start: at.getStart(sf), end: at.getEnd(), text: `${quoted(other)}: ${text}` }], said: `'${name}' is ${other}` }];
};

/** A period taken for a day's text, `row.slot.slice(0, 10)`: by when it starts. */
const periodAsText = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const start = /^Property '(?:slice|split|substring|startsWith|localeCompare|replace)' does not exist on type '\{ readonly (start|from): string/.exec(message)?.[1];
	const found: Mend[] = [];
	if (start !== undefined)
		everyNode(sf, (node) => {
			if (isPropertyAccessExpression(node) && node.name.getStart(sf) === pos)
				found.push({ at: pos, edits: [{ start: pos, end: pos, text: `${start}.` }], said: `${node.expression.getText(sf)} is a period: read by its ${start}` });
		});
	return found;
};

/** What other query languages put a read's joins under. */
const JOINS: ReadonlySet<string> = new Set(['join', 'joins', 'include', 'with', 'relations', 'expand', 'populate']);
/** What a request says in a form of its own, by the property a complaint stands at. */
const askedOtherwise = (sf: SourceFile, { pos, message }: Complaint, { models, fields: columns }: Workspace): Mend | undefined => {
	const around = propertiesAt(sf, pos),
		at = around.at(-1),
		key = at && propKeyName(at.name);
	if (at === undefined || key === undefined) return undefined;
	const mend = (said: string, ...edits: readonly Edit[]): Mend | undefined =>
		edits.length === 0 ? undefined : { at: pos, edits, said };
	const move = (said: string, ...edits: readonly Edit[]): Mend => ({ at: pos, edits, said, moves: true });
	const whole = (text: string): Edit => ({ start: at.getStart(sf), end: at.getEnd(), text });
	const value = at.initializer;

	const request = around.at(-2);
	if (
		saysHow(at) &&
		around.length === 2 &&
		request !== undefined &&
		propKeyName(request.name) === 'request' &&
		isObjectLiteralExpression(request.initializer)
	) {
		const alone = request.initializer.properties.filter(saysHow).length === 1;
		return key === 'limit' && alone
			? mend('limit goes inside each model', ...limitWithin(request.initializer, at, sf))
			: move('what says how to read goes inside the model it follows', ...optionsWithin(request.initializer, at, sf));
	}
	const totals = besideTotals(sf, at, key);
	if (totals !== undefined) return move(totals.said, ...totals.edits);
	const order = around.find(({ name }) => propKeyName(name) === 'order_by');
	if (order !== undefined)
		return mend('order_by is { <field>: "asc" | "desc" }', ...orders(sf, order.initializer));
	// `lt: { eq: x }` is `lt: x`
	const operator = around.at(-2);
	if (key === 'eq' && operator !== undefined && COMPARES.has(propKeyName(operator.name) ?? '')) {
		const { initializer } = operator;
		return mend(`${propKeyName(operator.name)} takes the value itself`, {
			start: initializer.getStart(sf),
			end: initializer.getEnd(),
			text: value.getText(sf)
		});
	}
	const nested = throughLinks(sf, around);
	if (nested !== undefined && message.includes("to type 'never'")) return mend(nested.said, nested.edit);
	const linked = around.at(-2);
	if (
		linked !== undefined &&
		around.slice(0, -2).some(({ name }) => propKeyName(name) === 'where') &&
		/ has no '|to type 'never'/.test(message) &&
		isObjectLiteralExpression(linked.initializer)
	)
		return mend(`a filter through a link is ${propKeyName(linked.name)}: { is: … }`, {
			start: linked.initializer.getStart(sf),
			end: linked.initializer.getEnd(),
			text: `{ is: ${linked.initializer.getText(sf)} }`
		});
	if (key.includes('.') && around.some(({ name }) => propKeyName(name) === 'where'))
		return mend(
			`a filter through a link is ${under(key.split('.'), '…', 'is')}`,
			whole(under(key.split('.'), value.getText(sf), 'is').slice(1, -1).trim())
		);
	const relation = /^'(\w+)' is a relation of \S+, not a field/.exec(message)?.[1];
	if (relation !== undefined && isArrayLiteralExpression(value))
		return mend(`${relation} is a relation: beside fields, ${relation}: {}`, ...besideFields(sf, value, relation, '{}'));
	if (JOINS.has(key) && isObjectLiteralExpression(value) && value.properties.length > 0)
		return move(`a link is joined by its own name beside fields, not under ${key}`, whole(value.properties.map((one) => one.getText(sf)).join(', ')));
	// (`fields: {}`, `photo: { fields: ['name'] }`, `total: true`: what a row holds is named in fields)
	if (key === 'fields' && isObjectLiteralExpression(value) && value.properties.length === 0) return mend('no fields are named, so each is read', leaving(sf, at));
	const wanted = value.kind === SyntaxKind.TrueKeyword || (isObjectLiteralExpression(value) && value.properties.length === 1 && hasProperty(value, 'fields')),
		listed = isObjectLiteralExpression(at.parent) ? valuesOf(at.parent)?.get('fields') : undefined;
	// (`company_id: { fields: ['name'] }` of a model whose link is `company` joins it)
	if (wanted && !READ_OPTIONS.has(key) && !(key.endsWith('_id') && isObjectLiteralExpression(value)) && / has no '|is no relation of /.test(message) && [...columns.values()].some((fields) => fields.has(key)))
		return mend(
			`${key} is a field: named in fields`,
			leaving(sf, at),
			...(listed === undefined || !isArrayLiteralExpression(listed) || elementNamed(listed, key) !== undefined
				? []
				: [{ start: listed.getStart(sf) + 1, end: listed.getStart(sf) + 1, text: `${quoted(key)}, ` }])
		);
	if (key === 'select' || key === 'fields') {
		const asked =
			key === 'select' && isArrayLiteralExpression(value) ? `fields: ${value.getText(sf)}` : chosen(value);
		if (asked !== undefined) return mend('fields is a list of names: fields: ["<field>"]', whole(asked));
	}
	if (!isObjectLiteralExpression(value)) return undefined;
	const model = /says its model: \w+: \{ model: '(\w+)'/.exec(message)?.[1];
	if (model !== undefined) {
		const inside = value.getStart(sf) + 1;
		return mend(`${key} read as ${key}: { model: ${quoted(model)}, … }`, {
			start: inside,
			end: inside,
			text: ` model: ${quoted(model)},`
		});
	}
	const holder = around.at(-2);
	// a request closed too early: what stands beside it is asked in it
	const beside =
		around.length === 1 && isObjectLiteralExpression(at.parent) && isCallExpression(at.parent.parent) ? at.parent : undefined,
		asked = beside?.properties.filter(isPropertyAssignment).find(({ name }) => propKeyName(name) === 'request');
	if (beside !== undefined && asked !== undefined && isObjectLiteralExpression(asked.initializer)) {
		const others = beside.properties.filter((one) => one !== asked),
			inside = asked.initializer.getStart(sf) + 1;
		return move(
			`every read goes inside request: ${key}`,
			{ start: inside, end: inside, text: others.map((one) => ` ${one.getText(sf)},`).join('') },
			...others.map((one) => leaving(sf, one))
		);
	}
	// `suppliers: { total: { model: 'suppliers', … } }`: the read it holds is the one meant
	if (
		valuesOf(value)?.has('model') === true &&
		holder?.initializer === at.parent &&
		isObjectLiteralExpression(at.parent) &&
		at.parent.properties.length === 1 &&
		propKeyName(holder.name) !== 'request'
	)
		return mend(`${propKeyName(holder.name)} read as the one read it holds, ${key}`, {
			start: at.parent.getStart(sf),
			end: at.parent.getEnd(),
			text: value.getText(sf)
		});
	const [only] = value.properties,
		under$ = value.properties.length === 1 && only !== undefined && isPropertyAssignment(only) ? only : undefined,
		held = under$ && propKeyName(under$.name);
	if (
		under$ !== undefined && held !== undefined && isObjectLiteralExpression(under$.initializer) &&
		(held.startsWith('$') || models.includes(held)) && holder?.initializer === at.parent && propKeyName(holder.name) === 'request'
	) {
		const back = held.replace('$', '\\$');
		// (read back as `r.$runs`, it is under its own name)
		if (new RegExp(`(?<!\\.${key}\\??)\\.${back}\\b`).test(sf.text)) return mend(`${held} is read under its own name`, whole(under$.getText(sf)));
		const of = held.startsWith('$') ? 'ledger' : 'model',
			filters = under$.initializer.properties.map((one) => one.getText(sf));
		return mend(
			`${key} read as ${key}: { ${of}: ${quoted(held)}, … }`,
			{ start: value.getStart(sf), end: value.getEnd(), text: `{ ${[`${of}: ${quoted(held)}`, ...filters].join(', ')} }` },
			// (read back as `r.runs.$runs.rows`)
			...[...sf.text.matchAll(new RegExp(`(?<=\\.${key})\\??\\.${back}\\b`, 'g'))].map(({ index, 0: text }) => ({
				start: index,
				end: index + text.length,
				text: ''
			}))
		);
	}
	const asModel = value.properties.filter(isPropertyAssignment).find(({ name }) => propKeyName(name) === 'model'),
		ledger = asModel && stringTextOf(asModel.initializer);
	if (asModel !== undefined && ledger?.startsWith('$') === true)
		return mend(`${ledger} is a ledger: ${key}: { ledger: ${quoted(ledger)}, … }`, {
			start: asModel.getStart(sf),
			end: asModel.getEnd(),
			text: `ledger: ${quoted(ledger)}`
		});
	return undefined;
};

/** What the script reads of a row its request left out: `row.net` where `fields` lacks it, each list on its own. */
const leftOut = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^The rows of this read do not have '(\w+)'/.exec(message)?.[1];
	if (name === undefined) return [];
	return fieldLists(sf)
		.filter((list) => elementNamed(list, name) === undefined)
		.map((list) => ({
			at: pos,
			edits: [{ start: list.getStart(sf) + 1, end: list.getStart(sf) + 1, text: `${quoted(name)}, ` }],
			said: `the script reads ${name}, so fields lists it too`,
			waits: true
		}));
};

/** What a name may be short for: a time without its ending, `updated` of `updated_at`, and the `name` of a person whose model has a `full_name`. */
const fuller = (name: string): readonly string[] => [`${name}_at`, `${name}_on`, ...(name === 'name' ? ['full_name', 'display_name'] : [])];
/** A field asked by a name it is short for, where the model has one such. */
const fullerAsked = (sf: SourceFile, { pos, message }: Complaint, { fields, links }: Workspace): readonly Mend[] => {
	const [, name = '', of = ''] = /^'(\w+)' is no field of ([\w.]+)/.exec(message) ?? [],
		// (`orders.party`: the model the link leads to)
		models = of.includes('.') ? (links.get(of) ?? []) : [of],
		[whole, second] = fuller(name).filter((one) => models.length > 0 && models.every((model) => fields.get(model)?.has(one)));
	if (whole === undefined || second !== undefined) return [];
	return fieldLists(sf).flatMap((list) => {
		const asked = elementNamed(list, name);
		return asked?.getStart(sf) === pos && elementNamed(list, whole) === undefined
			? [{ at: pos, edits: [{ start: pos, end: asked.getEnd(), text: quoted(whole) }], said: `'${name}' is ${whole}` }]
			: [];
	});
};
/** A field read by a name it is short for, `row.updated` where the read lists `updated_at`: by the name it is listed under. */
const endingLeftOut = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^The rows of this read do not have '(\w+)'/.exec(message)?.[1],
		listed = new Set(fieldLists(sf).flatMap((list) => list.elements.map((one) => stringTextOf(one) ?? ''))),
		[whole, second] = name === undefined || listed.has(name) ? [] : fuller(name).filter((one) => listed.has(one));
	if (name === undefined || whole === undefined || second !== undefined) return [];
	const edits: Edit[] = [];
	everyNode(sf, (node) => {
		if (isPropertyAccessExpression(node) && node.name.getStart(sf) === pos) edits.push({ start: pos, end: node.name.getEnd(), text: whole });
	});
	return edits.map((edit) => ({ at: pos, edits: [edit], said: `'${name}' is ${whole}` }));
};
/** Whether anything but `but` is read by `key`. */
const readAgain = (sf: SourceFile, key: string | undefined, but: Node): boolean => {
	let found = false;
	everyNode(sf, (node) => {
		// (`line.attributes.error` is of what a log's line says, whatever the row is)
		found ||= node !== but && ((isPropertyAccessExpression(node) && node.name.text === key && !/\battributes$/.test(node.expression.getText(sf))) || (isElementAccessExpression(node) && stringTextOf(node.argumentExpression) === key));
	});
	return found;
};
/** A name no row of the read has, put in the answer beside others they do have: null there. */
const nothingThere = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^(?:The rows of this read do not have|Property) '(\w+)'(?:: name it| does not exist on type '\w+LedgerRow')/.exec(message)?.[1],
		edits: Edit[] = [];
	if (name === undefined) return [];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos) return;
		const { parent } = node;
		if (
			isPropertyAssignment(parent) && isObjectLiteralExpression(parent.parent) && parent.parent.properties.length > 1 &&
			// (what reads it from there again would work with the null as if it were the data's)
			(answeredAsIs(parent) || !readAgain(sf, propKeyName(parent.name), node))
		)
			edits.push({ start: node.getStart(sf), end: node.getEnd(), text: 'null' });
	});
	return edits.map((edit) => ({ at: pos, edits: [edit], said: `the rows of this read have no '${name}': null in the answer` }));
};

/** Whether a value is only looked at for being there. */
const asCondition = (node: Node): boolean => {
	const { parent } = node;
	return (
		(isConditionalExpression(parent) && parent.condition === node) ||
		(isIfStatement(parent) && parent.expression === node) ||
		(isPrefixUnaryExpression(parent) && parent.operator === SyntaxKind.ExclamationToken) ||
		(isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken)
	);
};
/** The names that only ever stand for an object the script itself wrote into a list: `late.push({ … })`, then `for (const one of late)`. */
const ownRows = (sf: SourceFile): ((row: Node, key: string) => boolean) => {
	const lists = new Set<string>(),
		// what each row of a list made by a `.map(…)` holds of its own, every one of them
		made = new Map<string, (key: string) => boolean>(),
		given = new Set<string>(),
		bounds = new Map<Node, (key: string) => boolean>();
	everyNode(sf, (node) => {
		if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer !== undefined && isArrayLiteralExpression(node.initializer) && node.initializer.elements.length === 0)
			lists.add(node.name.text);
		else if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer !== undefined && isCallExpression(node.initializer)) {
			const rows = literalsOf(node.initializer).filter(isObjectLiteralExpression);
			if (rows.length > 0)
				made.set(node.name.text, (key) => rows.every(({ properties }) => properties.slice(properties.findLastIndex(isSpreadAssignment) + 1).some((one) => (isPropertyAssignment(one) || isShorthandPropertyAssignment(one)) && propKeyName(one.name) === key)));
		}
		// (a row put there whole, or spread, holds its link as the read answered it)
		if (isCallExpression(node) && isPropertyAccessExpression(node.expression) && ['push', 'unshift', 'splice'].includes(node.expression.name.text) &&
			!node.arguments.every((one) => isObjectLiteralExpression(one) && !one.properties.some((each) => isSpreadAssignment(each))))
			given.add(node.expression.expression.getText(sf));
	});
	everyNode(sf, (node) => {
		const [list = '', bound] = eachOf(node) ?? [],
			holds = given.has(list) ? undefined : lists.has(list) ? () => true : made.get(list);
		if (bound === undefined || holds === undefined) return;
		// (`rows.sort((a, b) => …)`: both)
		const both = isParameterDeclaration(bound) && isArrowFunction(bound.parent) && isCallExpression(node) && isPropertyAccessExpression(node.expression) && /^(?:sort|toSorted)$/.test(node.expression.name.text);
		for (const one of both ? bound.parent.parameters : [bound]) bounds.set(one, holds);
	});
	return (row, key) => isIdentifier(row) && bounds.get(boundAt(row) ?? row)?.(key) === true;
};
/** What binds the name `node` where it stands: the nearest parameter or loop around it. */
const boundAt = (node: Identifier): Node | undefined => {
	for (let at: Node | undefined = node.parent; at !== undefined; at = at.parent) {
		const around = isArrowFunction(at) || isFunctionExpression(at) || isFunctionDeclaration(at) ? [...at.parameters] : isForOfStatement(at) ? [at.initializer] : [],
			found = around.find((one) => namesIn(isParameterDeclaration(one) ? one.name : one).includes(node.text));
		if (found !== undefined) return found;
	}
	return undefined;
};
/** What the script reads of a link its request answers as an id, where it never uses the id itself: the link joined. */
/** What `node` stands in for where it is empty: `row.party?.name` for `row.party` in `row.party?.name ?? String(row.party)`. */
const insteadOf = (node: Node): Expression | undefined => {
	const { parent } = node,
		at = isCallExpression(parent) && parent.arguments[0] === node && parent.expression.getText() === 'String' ? parent : node;
	return isBinaryExpression(at.parent) && at.parent.right === at ? at.parent.left : undefined;
};
const linkRead = (sf: SourceFile, { pos, message }: Complaint, links: Workspace['links'], complaints: readonly Complaint[]): readonly Mend[] => {
	if (!message.includes('A link listed in fields is its id')) return [];
	const reads: { readonly link: string; readonly of: string; readonly pos: number }[] = [],
		alone: { readonly link: string; readonly end: number; readonly row: Node | undefined }[] = [],
		// (what holds a row of the read for certain: the link was found an id in it)
		rows = new Set<Node | undefined>(),
		wrong = new Set(complaints.filter((one) => one.message.includes('A link listed in fields is its id')).map((one) => one.pos)),
		own = ownRows(sf),
		// (`const bank = row.facility?.bank`: read by that name from there on)
		kept = new Map<string, PropertyAccessExpression>(),
		instead: { readonly link: string; readonly end: number }[] = [];
	everyNode(sf, (node) => {
		if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer !== undefined && isPropertyAccessExpression(node.initializer)) kept.set(node.name.text, node.initializer);
	});
	everyNode(sf, (node) => {
		const { parent: around } = node,
			from =
				isIdentifier(node) && !(isVariableDeclaration(around) && around.name === node) && !(isPropertyAccessExpression(around) && around.name === node) && !(isPropertyAssignment(around) && around.name === node)
					? kept.get(node.text)
					: undefined;
		if (from !== undefined && isPropertyAccessExpression(around)) reads.push({ link: from.name.text, of: around.name.text, pos: around.name.getStart(sf) });
		// (the whole record by its name, where the id was meant)
		else if (from !== undefined && !asCondition(node)) alone.push({ link: from.name.text, end: node.getEnd(), row: undefined });
		if (!isPropertyAccessExpression(node) || kept.get(isVariableDeclaration(node.parent) && isIdentifier(node.parent.name) ? node.parent.name.text : '') === node) return;
		const { parent } = node,
			link = node.name.text;
		if (isPropertyAccessExpression(parent) && parent.expression === node) {
			if (!(isIdentifier(node.expression) && own(node.expression, link))) reads.push({ link, of: parent.name.text, pos: parent.name.getStart(sf) });
			if (isIdentifier(node.expression) && wrong.has(parent.name.getStart(sf))) rows.add(boundAt(node.expression));
		}
		// (`row.party?.name ?? row.party` is the id where the name is missing)
		else if (insteadOf(node) !== undefined && new RegExp(`\\.${link}\\??\\.\\w+$`).test(insteadOf(node)?.getText(sf) ?? ''))
			instead.push({ link, end: node.getEnd() });
		// (`row.party ? … : …`, `row.party && …`, `!row.party`: whether it links one)
		else if (!asCondition(node) && !(isIdentifier(node.expression) && own(node.expression, link))) alone.push({ link, end: node.getEnd(), row: isIdentifier(node.expression) ? boundAt(node.expression) : undefined });
	});
	const link = reads.find((one) => one.pos === pos)?.link;
	// (`row.party.id`: the id it is)
	if (link !== undefined && [...links.keys()].some((one) => one.endsWith(`.${link}`)) && reads.every((one) => one.link !== link || one.of === 'id')) {
		const ids: Edit[] = [];
		everyNode(sf, (node) => {
			if (isPropertyAccessExpression(node) && node.name.getStart(sf) === pos) ids.push({ start: node.expression.getEnd(), end: node.getEnd(), text: '' });
		});
		return [{ at: pos, edits: ids, said: `${link} is the id itself` }];
	}
	if (link === undefined || alone.some((one) => one.link === link && (one.row === undefined || !rows.has(one.row)))) return [];
	const fields = [...new Set(reads.filter((one) => one.link === link).map(({ of }) => of))];
	return fieldLists(sf)
		.map((list) => besideFields(sf, list, link, `{ fields: ${JSON.stringify(fields)} }`))
		.filter((edits) => edits.length > 0)
		.map((edits) => ({
			at: pos,
			// (where it stands alone it is the id still)
			edits: [...edits, ...[...instead, ...alone].filter((one) => one.link === link).map(({ end }) => ({ start: end, end, text: '?.id' }))],
			said: `${link} is an id in fields: joined, it is ${link}: { fields: ${JSON.stringify(fields)} }`
		}));
};

/** What to say of a field read through a link listed by its id, where no record it leads to has that field: what they do have. */
export const linkLacks = (sf: SourceFile, { pos, message }: Complaint, { links, fields }: Pick<Workspace, 'links' | 'fields'>): string | undefined => {
	if (!message.includes('A link listed in fields is its id')) return undefined;
	let said: string | undefined;
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos || node.name.text === 'id' || !isPropertyAccessExpression(node.expression)) return;
		const link = node.expression.name.text,
			targets = new Set([...links].flatMap(([from, to]) => (from.endsWith(`.${link}`) ? to : []))),
			held = [...targets].map((model) => [model, fields.get(model)] as const);
		if (held.length > 0 && held.every(([, has]) => has !== undefined && !has.has(node.name.text)))
			said = `${link} is an id, and what it leads to has no '${node.name.text}'. Join it to read what it has, ${held.map(([model, has]) => `${model}: ${[...(has ?? [])].slice(0, 30).join(', ')}`).join('; ')}.`;
	});
	return said;
};

/** A link named with or without its `_id`: by its other name where a read asks it, and where a row is read by it. */
const linkNamed = (sf: SourceFile, { pos, message }: Complaint, { links, joins }: Workspace): readonly Mend[] => {
	const whole = /^(?:'([\w.]+)' is no (?:field|relation) of |The rows of this read do not have '(\w+)')/
		.exec(message)
		?.slice(1)
		.find((one) => one !== undefined);
	if (whole === undefined || whole === 'model' || READ_OPTIONS.has(whole)) return [];
	// (`contact_id.name`: a field of the link)
	const [name = '', ...below] = whole.split('.');
	if (below.length > 0 && !name.endsWith('_id')) return [];
	const other = [name.endsWith('_id') ? name.slice(0, -'_id'.length) : `${name}_id`, ...below].join('.'),
		[linked = ''] = other.split('.', 1),
		said = `'${whole}' is ${other}`,
		asked = [
			...fieldLists(sf).map((list) => elementNamed(list, whole)),
			propertiesAt(sf, pos).at(-1)?.name
		].find((one) => one?.getStart(sf) === pos);
	if (![...links.keys()].some((link) => link.endsWith(`.${linked}`)) && ![...joins.values()].some((names) => names.has(linked))) return [];
	if (asked !== undefined) return [{ at: pos, edits: [{ start: pos, end: asked.getEnd(), text: quoted(other) }], said, ...(below.length > 0 && { moves: true }) }];
	const edits: Edit[] = [];
	everyNode(sf, (node) => {
		if (isPropertyAccessExpression(node) && node.name.text === name && node.name.getStart(sf) === pos)
			edits.push({ start: pos, end: node.name.getEnd(), text: other });
	});
	return edits.map((edit) => ({ at: pos, edits: [edit], said }));
};

/** A link grouped by under its name with or without `_id`: by its other name there, and where a total's key is read by it. */
const linkGrouped = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const [, name, field = ''] = /^'(\w+)((?:\.\w+)*)' is no field of \w+ you may group by/.exec(message) ?? [],
		// (one name alone is complained of where `by` stands)
		asked = groupedBy(sf).find((one) => one.getStart(sf) === pos || one.parent.getStart(sf) === pos);
	if (name === undefined || asked === undefined || stringTextOf(asked) !== name + field) return [];
	const other = name.endsWith('_id') ? name.slice(0, -'_id'.length) : `${name}_id`;
	return groupedAs(sf, pos, asked, name + field, other + field, `'${name}' is ${other}`);
};
/** A total grouped by `other` where it said `name`, and its key read by that; none where the script reads `name` elsewhere, of what the check cannot tell. */
const groupedAs = (sf: SourceFile, pos: number, asked: Expression, name: string, other: string, said: string): readonly Mend[] => {
	const edits: Edit[] = [{ start: asked.getStart(sf), end: asked.getEnd(), text: quoted(other) }],
		isKey = (node: Expression) => (isPropertyAccessExpression(node) ? node.name.text : node.getText(sf)) === 'key';
	let untyped = false,
		elsewhere = false;
	everyNode(sf, (node) => {
		untyped ||= node.kind === SyntaxKind.AnyKeyword;
		if (isPropertyAccessExpression(node) && node.name.text === name) {
			if (isKey(node.expression)) edits.push({ start: node.name.getStart(sf), end: node.name.getEnd(), text: other });
			else elsewhere = true;
		} else if (isElementAccessExpression(node) && stringTextOf(node.argumentExpression) === name) {
			if (isKey(node.expression))
				edits.push({ start: node.argumentExpression.getStart(sf), end: node.argumentExpression.getEnd(), text: quoted(other) });
			else elsewhere = true;
		}
	});
	// (a script that types nothing would read the old name as nothing, and say so nowhere)
	return untyped && elsewhere ? [] : [{ at: pos, edits, said }];
};

/** Fields of a link listed as `"party.name"`: the link joined, with those. */
const linkDotted = (sf: SourceFile, { pos, message }: Complaint, links: Workspace['links']): readonly Mend[] => {
	const [, link = '', model = ''] = /^'(\w+)\.\w+' is no field of (\w+)/.exec(message) ?? [];
	if (!links.has(`${model}.${link}`)) return [];
	return fieldLists(sf)
		.filter((list) => list.elements.some((one) => one.getStart(sf) === pos) && isObjectLiteralExpression(list.parent.parent) && !hasProperty(list.parent.parent, link))
		.map((list) => {
			const below = list.elements.filter((one) => stringTextOf(one)?.startsWith(`${link}.`) === true),
				fields = below.map((one) => (stringTextOf(one) ?? '').slice(link.length + 1));
			return {
				at: pos,
				edits: [
					...[...below, ...list.elements.filter((one) => stringTextOf(one) === link)].map((one) => ({ start: one.getStart(sf), end: one.getEnd(), text: '"id"' })),
					{ start: list.getEnd(), end: list.getEnd(), text: `, ${quoted(link)}: { fields: ${JSON.stringify(fields)} }` }
				],
				said: `${link} is joined beside fields: ${link}: { fields: ${JSON.stringify(fields)} }`,
				moves: true as const
			};
		});
};
/** A join of what the model does not link that asks nothing of it, `owner: {}`, or a list of joins that stand beside it: left out. */
/** A relation the model does not have itself and one record it links does, `appointments: { customer: { … } }`: joined through that link. */
const joinedThrough = (sf: SourceFile, { pos, message }: Complaint, { links, joins }: Workspace): readonly Mend[] => {
	const [, name = '', model = ''] = /^'(\w+)' is no relation of (\w+)/.exec(message) ?? [],
		at = propertiesAt(sf, pos).at(-1),
		read = at?.parent;
	if (at === undefined || read === undefined || propKeyName(at.name) !== name || !isObjectLiteralExpression(at.initializer) || !isObjectLiteralExpression(read)) return [];
	const [link, second] = [...links].flatMap(([from, [to, other]]) =>
		from.startsWith(`${model}.`) && to !== undefined && other === undefined && joins.get(to)?.has(name) === true ? [from.slice(model.length + 1)] : []
	);
	if (link === undefined || second !== undefined || hasProperty(read, link)) return [];
	return [
		{
			at: pos,
			edits: [
				{ start: at.getStart(sf), end: at.getEnd(), text: `${quoted(link)}: { ${quoted(name)}: ${at.initializer.getText(sf)} }` },
				...[...sf.text.matchAll(new RegExp(`(\\b(?!${link}\\b)\\w+)\\??\\.${name}\\b`, 'g'))].flatMap(({ index, 0: text, 1: before = '' }) =>
					index >= read.getStart(sf) && index < read.getEnd() ? [] : [{ start: index, end: index + text.length, text: `${before}.${link}?.${name}` }]
				)
			],
			said: `${name} is joined through ${link}: ${link}: { ${name}: … }`
		}
	];
};
const noJoin = (sf: SourceFile, { pos, message }: Complaint, links: Workspace['links']): readonly Mend[] => {
	const [, name = '', model = ''] = /^'(\w+)' is no relation of ([$\w.]+)/.exec(message) ?? [],
		at = propertiesAt(sf, pos).at(-1),
		read = at?.parent;
	if (at === undefined || read === undefined || propKeyName(at.name) !== name || !isObjectLiteralExpression(read)) return [];
	// (`$runs: { ledger: '$runs' }`: said twice)
	if (name === 'ledger' && stringTextOf(at.initializer) === model) return [{ at: pos, edits: [leaving(sf, at)], said: `${model} is the ledger itself` }];
	const asked = at.initializer,
		linked = [...links.keys()].flatMap((link) => (link.startsWith(`${model}.`) ? [link.slice(model.length + 1)] : [])),
		empty = hasProperty(read, 'fields') && isObjectLiteralExpression(asked) && asked.properties.length === 0,
		listed = isArrayLiteralExpression(asked) && asked.elements.length > 0 && asked.elements.every((one) => hasProperty(read, stringTextOf(one) ?? ''));
	return empty || listed ? [{ at: pos, edits: [leaving(sf, at)], said: listed ? `${name} is no option: what it names is joined already` : `${model} joins no '${name}': left out${linked.length === 0 ? '' : `. It links ${linked.join(', ')}`}` }] : [];
};
/** `orders: { title: { eq: 'a' }, limit: 5 }`: a field the rows are held to, beside `where` and not in it. */
const heldBare = (sf: SourceFile, { pos, message }: Complaint, { fields }: Workspace): readonly Mend[] => {
	const [, name = '', model = ''] = /^'(\w+)' is no relation of ([$\w]+)/.exec(message) ?? [],
		at = propertiesAt(sf, pos).findLast((one) => propKeyName(one.name) === name),
		read = at?.parent,
		held = at !== undefined && isObjectLiteralExpression(at.initializer) ? [...(valuesOf(at.initializer)?.keys() ?? [])] : [];
	if (at === undefined || read === undefined || !isObjectLiteralExpression(read)) return [];
	// (`or: [{ … }]` beside `where`, of a model with no field of that name)
	const joins = (name === 'or' || name === 'and' || name === 'not') && fields.get(model)?.has(name) === false;
	if (!joins && (held.length === 0 || !held.every((key) => COMPARISONS.has(key)) || fields.get(model)?.has(name) !== true)) return [];
	const where = valuesOf(read)?.get('where');
	if (where !== undefined && (!isObjectLiteralExpression(where) || valuesOf(where)?.has(name) !== false)) return [];
	const start = where === undefined ? 0 : where.getStart(sf) + 1;
	return [
		{
			at: pos,
			edits:
				where === undefined
					? [{ start: at.getStart(sf), end: at.getEnd(), text: `where: { ${at.getText(sf)} }` }]
					: [leaving(sf, at), { start, end: start, text: ` ${at.getText(sf)},` }],
			said: `${name} is what the rows are held to: in where`
		}
	];
};
/** A file held to a text, `photo: { like: '%x%' }`: its name is. */
const fileNamed = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const file = propertiesAt(sf, pos).at(-2)?.initializer;
	return file !== undefined && isObjectLiteralExpression(file) && file.properties.length === 1 && ['like', 'eq', 'in'].some((one) => hasProperty(file, one)) &&
		propertiesAt(sf, pos).some(({ name }) => propKeyName(name) === 'where') && /does not exist in type '\{[^}]*\bis_null\?: [^}]*\bname\?: |to type 'never'/.test(message)
		? [{ at: pos, edits: [{ start: file.getStart(sf), end: file.getEnd(), text: `{ name: ${file.getText(sf)} }` }], said: 'a file is found by its name: { name: … }' }]
		: [];
};
/** `where: { text: { like: '%iron%' } }` of a model with no such field: the words every row that is meant holds. */
const wordsHeld = (sf: SourceFile, { pos }: Complaint, fields: Workspace['fields']): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		at = around.at(-1),
		held = at?.initializer,
		name = at === undefined ? '' : (propKeyName(at.name) ?? ''),
		[only] = held !== undefined && isObjectLiteralExpression(held) && held.properties.length === 1 ? (valuesOf(held) ?? []) : [],
		said = only === undefined ? held && stringTextOf(held) : ['like', 'eq'].includes(only[0]) ? stringTextOf(only[1]) : undefined,
		words = said?.replaceAll('%', ' ').trim() ?? '';
	return at === undefined || words === '' || !['text', 'q', 'search', 'query', 'keyword'].includes(name) ||
		propKeyName(around.at(-2)?.name) !== 'where' || fields.get(propKeyName(around.at(-3)?.name) ?? '')?.has(name) !== false
		? []
		: [{ at: pos, edits: [{ start: at.getStart(sf), end: at.getEnd(), text: `"$search": ${quoted(words)}` }], said: `there is no field ${name}: the rows that hold these words ($search)` }];
};
/** A name read in passing by a statement of its own, `r.people;`, in a script that returns its answer: left out. */
const inPassing = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		if (!isExpressionStatement(node) || !isPropertyAccessExpression(node.expression) || node.expression.name.getStart(sf) !== pos) return;
		if (!isBlock(node.parent) || !node.parent.statements.some((one) => isReturnStatement(one))) return;
		found.push({ at: pos, edits: [{ start: node.getStart(sf), end: node.getEnd(), text: '' }], said: `${node.expression.getText(sf)} is read for nothing: left out` });
	});
	return found;
};
/** A field no read has, asked beside others it does have or records it joins, and used nowhere: the read answers those. */
const noField = (sf: SourceFile, { pos, message }: Complaint, all: readonly Complaint[]): readonly Mend[] => {
	const [, name, model] = /^'([^']+)' is no field of (\S+)/.exec(message) ?? [];
	if (name === undefined) return [];
	const wrong = new Set(all.map((one) => one.pos));
	return fieldLists(sf).flatMap((list) => {
		const element = list.elements.find((one) => one.getStart(sf) === pos),
			read = isObjectLiteralExpression(list.parent.parent) ? valuesOf(list.parent.parent) : undefined,
			joins = [...(read ?? [])].some(([key, value]) => !READ_OPTIONS.has(key) && isObjectLiteralExpression(value)),
			others = joins || list.elements.some((one) => stringTextOf(one) !== 'id' && !wrong.has(one.getStart(sf)));
		const beside = /^\$?(history|approvals)$/.exec(name)?.[1];
		if (element !== undefined && beside !== undefined && read !== undefined)
			return [
				{
					at: pos,
					edits: [
						{ start: pos, end: element.getEnd(), text: '"id"' },
						...(read.has(beside) ? [] : [{ start: list.getEnd(), end: list.getEnd(), text: `, ${beside}: true` }])
					],
					said: `${name} is asked beside fields, ${beside}: true`
				}
			];
		const field = list.parent;
		if (element !== undefined && !others && model !== undefined && model.includes('.') && isPropertyAssignment(field))
			return [{ at: pos, edits: [leaving(sf, field)], said: `${model} has no '${name}': its own fields are given` }];
		return element === undefined || !others
			? []
			: [
					{
						at: pos,
						edits: [{ start: pos, end: element.getEnd(), text: '"id"' }],
						said: `${model} has no '${name}': left out`
					}
				];
	});
};

/** Which of a record's revisions, oldest first, says who wrote it. */
const WRITERS: { readonly [name: string]: string } = { updated_by: '.at(-1)', modified_by: '.at(-1)', changed_by: '.at(-1)', created_by: '.at(0)' };
/** Who wrote a row, joined as a link, `updated_by: { fields: ['name'] }`: the row holds no more than an id, its history the name. */
const writerRead = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^'(\w+)' is no relation of /.exec(message)?.[1] ?? '',
		revision = Object.hasOwn(WRITERS, name) ? WRITERS[name] : undefined,
		joined = propertiesAt(sf, pos).at(-1),
		read = joined?.parent;
	if (revision === undefined || joined === undefined || read === undefined || !isObjectLiteralExpression(read)) return [];
	const edits: Edit[] = [hasProperty(read, 'history') ? leaving(sf, joined) : { start: joined.getStart(sf), end: joined.getEnd(), text: 'history: true' }];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.text !== name) return;
		const { parent } = node,
			whole = isPropertyAccessExpression(parent) && parent.name.text === 'name' ? parent : node;
		edits.push({ start: node.name.getStart(sf), end: whole.getEnd(), text: `$history${revision}?.by` });
	});
	return [{ at: pos, edits, said: `${name} is no link: read as who wrote the ${name === 'created_by' ? 'first' : 'last'} revision ($history)` }];
};

/** What a script's workspace has: the models its actor may read, each model's fields, and the models a link may lead to. */
export type Workspace = {
	readonly models: readonly string[];
	readonly fields: ReadonlyMap<string, ReadonlySet<string>>;
	readonly links: ReadonlyMap<string, readonly string[]>;
	/** What each model's rows join: its links, and those that link to it by the names they give it. */
	readonly joins: ReadonlyMap<string, ReadonlySet<string>>;
	/** The times each model's states fill as they are entered. */
	readonly stamps: ReadonlyMap<string, ReadonlySet<string>>;
};
/** The members of the type a property of a declaration has, by their names. */
const membersOf = (of: Node | undefined): ReadonlyMap<string, Node> =>
	new Map(
		of !== undefined && isPropertySignatureDeclaration(of) && of.type !== undefined && isTypeLiteralNode(of.type)
			? of.type.members.flatMap((one) => (isPropertySignatureDeclaration(one) ? [[propKeyName(one.name) ?? '', one] as const] : []))
			: []
	);
/** Each model's fields and links, from the names a workspace declares. */
export const namesDeclared = (names: SourceFile | undefined): Omit<Workspace, 'models'> => {
	const fields = new Map<string, ReadonlySet<string>>(),
		links = new Map<string, readonly string[]>(),
		joins = new Map<string, Set<string>>(),
		stamps = new Map<string, ReadonlySet<string>>();
	names?.forEachChild((module) =>
		module.forEachChild((block) =>
			block.forEachChild((names) => {
				if (!isInterfaceDeclaration(names)) return;
				for (const one of names.members) {
					const name = isPropertySignatureDeclaration(one) ? propKeyName(one.name) : undefined;
					if (name === 'models')
						for (const [model, declared] of membersOf(one)) {
							const own = membersOf(declared).get('fields');
							fields.set(model, new Set([...(fields.get(model) ?? []), ...membersOf(own).keys()]));
							stamps.set(model, new Set([...(own?.getText(names.getSourceFile()) ?? '').matchAll(/\bstamp["']?: ["'](\w+)["']/g)].map(([, stamp = '']) => stamp)));
						}
					if (name === 'relationships')
						for (const [link, declared] of membersOf(one)) {
							const [model = '', field = ''] = link.split('.'),
								to = membersOf(declared).get('to')?.getText(names.getSourceFile()) ?? '';
							const targets = [...to.slice(to.indexOf(':')).matchAll(/["'](\w+)["']/g)].map(([, target = '']) => target),
								[, inverse] = /:\s*["'](\w+)["']/.exec(membersOf(declared).get('inverse')?.getText(names.getSourceFile()) ?? '') ?? [];
							links.set(link, targets);
							// (a record's own rows are joined under their relation's name, or their model's)
							for (const [of, name] of [[model, field], ...targets.flatMap((target) => [[target, inverse], [target, model]])])
								if (of !== undefined && name !== undefined) joins.set(of, (joins.get(of) ?? new Set()).add(name));
							fields.set(model, new Set([...(fields.get(model) ?? []), field]));
						}
				}
			})
		)
	);
	return { fields, links, joins, stamps };
};
/** The models a scope says may be read, from its declarations. */
export function modelsRead(scope: SourceFile): readonly string[] {
	const names: string[] = [];
	everyNode(scope, (node) => {
		if (!isPropertySignatureDeclaration(node) || propKeyName(node.name) !== 'reads') return;
		if (node.type !== undefined && isTypeLiteralNode(node.type))
			names.push(...node.type.members.flatMap((one) => (isPropertySignatureDeclaration(one) ? (propKeyName(one.name) ?? []) : [])));
	});
	return names;
}
/** How many words of a read's own name begin a word of the model's (`docs` and `site_documents`), or are its initials (`ol` and `order_lines`). */
const alike = (own: string, model: string): number =>
	own.split('_').filter((word) => {
		const start = word.replace(/\d+$/, '').replace(/s$/, ''),
			words = model.split('_');
		return (
			(start.length > 1 && words.some((one) => one.startsWith(start))) ||
			// (`appts` of appointments: its letters in their order)
			(start.length > 2 && words.some((one) => one[0] === start[0] && new RegExp([...start].join('.*')).test(one))) ||
			(words.length > 1 && word === words.map((one) => one.slice(0, 1)).join(''))
		);
	}).length;
/** How many models a read under a name of its own is tried as. */
const TRIED = 3;
/** The columns every model's rows have. */
const OF_EVERY: ReadonlySet<string> = new Set(['id', 'revision', 'created_at', 'created_by', 'updated_at', 'updated_by']);
/**
 * A read under a name of its own that says no model but lists its fields: each model it may mean, the likeliest first, and
 * the only one that has them all, whatever it is called.
 */
const modelMeant = (sf: SourceFile, { pos, message }: Complaint, { models, fields: held }: Workspace): readonly Mend[] => {
	const own = /says its model: (\w+): \{ model: '<model>'/.exec(message)?.[1],
		read = propertiesAt(sf, pos).at(-1)?.initializer;
	if (own === undefined || read === undefined || !isObjectLiteralExpression(read)) return [];
	const fields = valuesOf(read)?.get('fields'),
		inside = read.getStart(sf) + 1;
	if (['runs', 'approvals', 'logs', 'audit'].includes(own) && !models.includes(own))
		return [{ at: pos, edits: [{ start: inside, end: inside, text: ` ledger: "$${own}",` }], said: `${own} read as the ledger $${own}`, moves: true }];
	if (fields === undefined || !isArrayLiteralExpression(fields)) return [];
	// (another read of the script may say it: `tx2026` beside `txCount: { model: "transactions" }`)
	const said = new Set<string>();
	everyNode(sf, (node) => {
		if (isPropertyAssignment(node) && propKeyName(node.name) === 'model') said.add(stringTextOf(node.initializer) ?? '');
	});
	const names = fields.elements.flatMap((one) => stringTextOf(one) ?? []).filter((name) => !OF_EVERY.has(name)),
		having = names.length < 2 ? [] : models.filter((model) => names.every((name) => held.get(model)?.has(name) === true));
	return models
		.map((model) => ({ model, words: alike(own, model) * 2 + (said.has(model) ? 1 : 0) + (having.includes(model) ? (having.length === 1 ? 9 : 1) : 0) }))
		.filter(({ model, words }) => words > 1 || (said.has(model) && words > 0))
		.filter(({ words }) => words > 0)
		.sort((a, b) => b.words - a.words || a.model.length - b.model.length)
		.slice(0, TRIED)
		.map(({ model }) => ({
			at: pos,
			// (its fields stand with it: one this model lacks says it was another)
			edits: [
				{ start: inside, end: inside, text: ` model: ${quoted(model)},` },
				{ start: fields.getStart(sf), end: fields.getEnd(), text: fields.getText(sf) }
			],
			said: `${own} read as ${own}: { model: ${quoted(model)}, … }`
		}));
};

/** The operators of a filter that hold one value each. */
const OF_ONE_VALUE: ReadonlySet<string> = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'like']);
/** What a script gives a filter's operators and works out as it runs. */
export const filterValues = (sf: SourceFile): readonly Expression[] => {
	const found: Expression[] = [];
	everyNode(sf, (node) => {
		if (isPropertyAssignment(node) && OF_ONE_VALUE.has(propKeyName(node.name) ?? '') && !empty(node.initializer))
			found.push(node.initializer);
	});
	return found;
};
/** A filter's value that may be null, given as it is: the read takes any other, and refuses that one by its place. */
export const neverNull = (sf: SourceFile, value: Expression): Mend => ({
	at: value.getStart(sf),
	edits: [{ start: value.getStart(sf), end: value.getEnd(), text: `(${value.getText(sf)})!` }],
	said: `${value.getText(sf)} may be null, which a filter takes as is_null: true alone: leave out the rows where it is`
});
/** A link asked only to lead somewhere, `company: { is: {} }`: one that is not null. */
export const linkedAnywhere = (sf: SourceFile): readonly Mend[] => {
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAssignment(node) || propKeyName(node.name) !== 'is') return;
		if (!isObjectLiteralExpression(node.initializer) || node.initializer.properties.length > 0) return;
		found.push({
			at: node.getStart(sf),
			edits: [{ start: node.getStart(sf), end: node.getEnd(), text: 'is_null: false' }],
			said: 'is: {} names no record: read as is_null: false, linked to any'
		});
	});
	return found;
};
/** What `Object` is asked to list, each with the call that asks. */
export const listedByObject = (sf: SourceFile): readonly { readonly call: CallExpression; readonly by: string; readonly of: Expression }[] => {
	const found: { readonly call: CallExpression; readonly by: string; readonly of: Expression }[] = [];
	everyNode(sf, (node) => {
		if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) return;
		const { expression, name } = node.expression,
			[of, ...rest] = node.arguments;
		if (!isIdentifier(expression) || expression.text !== 'Object' || !/^(?:entries|keys|values)$/.test(name.text)) return;
		if (of !== undefined && rest.length === 0) found.push({ call: node, by: name.text, of });
	});
	return found;
};
/** What a Map or a Set holds, listed by its own method: `Object` finds no names on one. */
export const listedByItself = (sf: SourceFile, { call, by, of }: ReturnType<typeof listedByObject>[number]): Mend => ({
	at: call.getStart(sf),
	edits: [{ start: call.getStart(sf), end: call.getEnd(), text: `[...(${of.getText(sf)}).${by}()]` }],
	said: `Object.${by} of a Map or a Set is always empty: read as [...${of.getText(sf)}.${by}()]`
});
/** An amount taken as the number it is. */
export const asNumber = (sf: SourceFile, node: Node): Mend => ({
	at: node.getStart(sf),
	edits: [
		{ start: node.getStart(sf), end: node.getStart(sf), text: 'Number(' },
		{ start: node.getEnd(), end: node.getEnd(), text: ')' }
	],
	said: 'an amount is exact text: read as Number(x) where it is added, compared or rounded'
});
/** A number's own method asked of an amount: `net.toFixed(2)`. */
const rounded = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!/\b(toFixed|toLocaleString|toPrecision)\b/.test(message)) return [];
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		if (isPropertyAccessExpression(node) && node.name.getStart(sf) === pos) found.push({ ...asNumber(sf, node.expression), at: pos });
	});
	return found;
};

/** A joined record given where its id is meant: compared with an id, looked up by, or handed to what takes one. */
const idOfRecord = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const record = RECORD_NOT_ID.exec(message)?.[1],
		given = / takes string(?:\[\])?$/.test(message);
	if (record === undefined && !given) return [];
	// (`row.party?.id ?? row.party`: a joined record always has its id)
	const besideId: Edit[] = [],
		inPlace: Edit[] = [];
	everyNode(sf, (node) => {
		if (!isBinaryExpression(node) || ![SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return;
		const own = node.right.getText(sf);
		if (new Set([`${own}?.id`, `${own}.id`]).has(node.left.getText(sf)))
			besideId.push({ start: node.right.getStart(sf), end: node.right.getEnd(), text: given ? "''" : 'null' });
		// (`row.party?.name ?? row.party`: its id where it has no name)
		else if (node.left.getText(sf).startsWith(`${own}?.`) || node.left.getText(sf).startsWith(`${own}.`)) inPlace.push({ start: node.right.getEnd(), end: node.right.getEnd(), text: '?.id' });
	});
	const end = record === undefined ? undefined : sf.text.indexOf(record, pos) + record.length;
	return [
		...(besideId.length === 0 ? [] : [{ at: pos, edits: besideId, said: 'a joined record always has its id: the record itself is no id' }]),
		...(inPlace.length === 0 ? [] : [{ at: pos, edits: inPlace, said: 'a joined record is no text: its id where it has no name' }]),
		...(end === undefined ? [] : [{ at: pos, edits: [{ start: end, end, text: '?.id' }], said: message }])
	];
};

/** `fields: ["name", "maker": { … }]`: the list closed before the join it runs into, and not after it. */
const listClosed = (sf: SourceFile, colon: number): readonly Mend[] => {
	const { text } = sf,
		[before = '', comma = '', name = ''] = /(,\s*)("[^"]*"|'[^']*'|\w+)\s*$/.exec(text.slice(0, colon)) ?? [],
		start = colon - before.length;
	if (name === '') return [];
	let depth = 0,
		end = colon + 1;
	for (; end < text.length; end++) {
		const at = text.charAt(end);
		if (at === '{' || at === '[') depth++;
		else if (at === '}' || at === ']') {
			if (depth === 0) break;
			depth--;
		}
	}
	return text.charAt(end) !== ']'
		? []
		: [
				{
					at: colon,
					edits: [
						{ start, end: start + comma.length, text: '], ' },
						{ start: end, end: end + 1, text: '' }
					],
					said: `the list ends before ${name}, a join beside it`,
					moves: true
				}
			];
};
/** What a browser visit calls the page it goes to elsewhere. */
const OPENS = /'(?:open|navigate|goto|visit)' does not exist in type /;
/** `tools.browser({ open: page })`, or as its first step: its `url`. */
const pageOpened = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos, 'browser'),
		at = around.at(-1),
		said = 'a page is opened by url, before the steps';
	if (at === undefined || !OPENS.test(message)) return [];
	const url = `url: ${at.initializer.getText(sf)}`;
	if (around.length === 1) return [{ at: pos, edits: [{ start: at.getStart(sf), end: at.getEnd(), text: url }], said }];
	const step = at.parent,
		list = step.parent,
		held = around.at(-2);
	return held === undefined || !isArrayLiteralExpression(list) || list.elements[0] !== step || !isObjectLiteralExpression(step) || step.properties.length > 1
		? []
		: [
				{
					at: pos,
					edits: [
						{ start: held.getStart(sf), end: held.getStart(sf), text: `${url}, ` },
						leaving(sf, step)
					],
					said
				}
			];
};
/** A join by the one or the many of the name its model has, `appointment` for `appointments`, where the script reads it by no other. */
const nearJoin = (sf: SourceFile, { pos, message }: Complaint, { joins }: Workspace): readonly Mend[] => {
	const [, name = '', model = ''] = /^'(\w+)' is no relation of (\w+)/.exec(message) ?? [],
		at = propertiesAt(sf, pos).at(-1),
		plain = (one: string) => one.replace(/ies$/, 'y').replace(/s$/, ''),
		[near, second] = [...(joins.get(model) ?? [])].filter((one) => one !== name && plain(one) === plain(name));
	if (at === undefined || near === undefined || second !== undefined || propKeyName(at.name) !== name || !isObjectLiteralExpression(at.parent) || hasProperty(at.parent, near)) return [];
	const edits: Edit[] = [{ start: at.name.getStart(sf), end: at.name.getEnd(), text: quoted(near) }];
	everyNode(sf, (node) => {
		if (isPropertyAccessExpression(node) && node.name.text === name) edits.push({ start: node.name.getStart(sf), end: node.name.getEnd(), text: near });
	});
	return [{ at: pos, edits, said: `'${name}' is ${near}` }];
};
/** `r.linked.orders.rows`, of a read named `linked`: its answer stands under that name alone. */
const modelAgain = (sf: SourceFile, { pos, message }: Complaint, models: readonly string[]): readonly Mend[] => {
	const name = /^Property '(\w+)' does not exist on type '(?:Page<|\{ readonly count: )/.exec(message)?.[1],
		edits: Edit[] = [];
	if (name === undefined || !models.includes(name)) return [];
	everyNode(sf, (node) => {
		if (isPropertyAccessExpression(node) && node.name.getStart(sf) === pos && isPropertyAccessExpression(node.expression)) edits.push({ start: node.expression.getEnd(), end: node.getEnd(), text: '' });
	});
	return edits.map((edit) => ({ at: pos, edits: [edit], said: `a read answers under the name it was given, without '${name}' again` }));
};
/** `in: {["a", "b"]}`: the list itself. */
const listInBraces = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!/^'[:,}]' expected|^Property assignment expected/.test(message)) return [];
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		const list = isObjectLiteralExpression(node) && pos >= node.getStart(sf) && pos <= node.getEnd() ? /^\{\s*(\[[^[\]{}]*\])\s*\}$/.exec(node.getText(sf))?.[1] : undefined;
		if (list !== undefined) found.push({ at: pos, edits: [{ start: node.getStart(sf), end: node.getEnd(), text: list }], said: 'a list stands without braces around it' });
	});
	return found;
};
/** `product: { is: { … }, closed: { … } }`: a filter through a link says nothing beside `is`, so what stands there is asked of the row itself. */
const besideIs = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		at = around.findLastIndex(({ name, parent }) => propKeyName(name) !== 'is' && isObjectLiteralExpression(parent) && hasProperty(parent, 'is')),
		stray = around[at],
		link = around[at - 1],
		key = stray && propKeyName(stray.name);
	if (stray === undefined || link === undefined || key === undefined || filterWord(key) !== undefined || !around.slice(0, at).some(({ name }) => propKeyName(name) === 'where')) return [];
	if (!isObjectLiteralExpression(link.parent) || hasProperty(link.parent, key)) return [];
	return [
		{
			at: pos,
			edits: [leaving(sf, stray), { start: link.getEnd(), end: link.getEnd(), text: `, ${stray.getText(sf)}` }],
			said: `${key} is asked of the row itself: beside ${propKeyName(link.name)}, not in it`,
			moves: true
		}
	];
};
/** The request whose answer `name` keeps: of a call by itself, or of one of several awaited together. */
const requestKept = (sf: SourceFile, name: string): ObjectLiteralExpression | undefined => {
	let call: Node | undefined;
	everyNode(sf, (node) => {
		if (!isVariableDeclaration(node) || node.initializer === undefined || !isAwaitExpression(node.initializer) || !isCallExpression(node.initializer.expression)) return;
		const asked = node.initializer.expression;
		if (isIdentifier(node.name)) call = node.name.text === name ? asked : call;
		else if (isArrayBindingPattern(node.name) && asked.arguments[0] !== undefined && isArrayLiteralExpression(asked.arguments[0])) {
			const at = node.name.elements.findIndex((one) => isBindingElement(one) && one.name !== undefined && isIdentifier(one.name) && one.name.text === name);
			call = asked.arguments[0].elements[at] ?? call;
		}
	});
	if (call === undefined || !isCallExpression(call) || toolMethodOf(call) !== 'read') return undefined;
	const [input] = call.arguments,
		request = input !== undefined && isObjectLiteralExpression(input) ? valuesOf(input)?.get('request') : undefined;
	return request !== undefined && isObjectLiteralExpression(request) ? request : undefined;
};
/** `r.rows` of a read of one model: the rows of that model. */
const answerOfOne = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const found: Mend[] = [];
	if (/^A read answers by model: .*, not \.(?:rows|total|next|count|sum|avg|min|max)\.$/.test(message))
		everyNode(sf, (node) => {
			if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos || !isIdentifier(node.expression)) return;
			const [one, second] = requestKept(sf, node.expression.text)?.properties ?? [],
				model = one !== undefined && isPropertyAssignment(one) ? propKeyName(one.name) : undefined;
			if (model === undefined || second !== undefined) return;
			const end = node.expression.getEnd();
			found.push({ at: pos, edits: [{ start: end, end, text: /^\w+$/.test(model) ? `.${model}` : `[${quoted(model)}]` }], said: `a read answers by model: ${node.getText(sf)} is ${node.expression.text}.${model}.${node.name.text}` });
		});
	return found;
};
/** `r.issues.rows` of what stands inside another model of the request, a bracket short of its own place: asked beside it. */
const askedApart = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^A read answers by model: .*, not \.(\w+)\.$/.exec(message)?.[1];
	if (name === undefined) return [];
	const held: { readonly at: PropertyAssignment; readonly model: PropertyAssignment }[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAssignment(node) || propKeyName(node.name) !== name || !isObjectLiteralExpression(node.initializer)) return;
		const [model, inner, ...deeper] = propertiesAt(sf, node.getStart(sf)).filter((one) => propKeyName(one.name) !== 'request');
		if (model !== undefined && inner === node && deeper.length === 0 && isObjectLiteralExpression(model.parent) && !hasProperty(model.parent, name)) held.push({ at: node, model });
	});
	const [one, second] = held;
	if (one === undefined || second !== undefined) return [];
	const { at, model } = one;
	return [
		{
			at: pos,
			edits: [leaving(sf, at), { start: model.getEnd(), end: model.getEnd(), text: `, ${at.getText(sf)}` }],
			said: `${name} is read on its own: beside ${propKeyName(model.name)}, not in it`,
			moves: true,
			waits: true
		}
	];
};
/** `memory({ search, limit })`: what is looked up in memory comes whole. */
const wholeMemory = (sf: SourceFile, { message }: Complaint): readonly Mend[] => {
	if (!/^tools\.memory has no |CodeModeMemory/.test(message)) return [];
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		const [asked] = isCallExpression(node) && toolMethodOf(node) === 'memory' ? node.arguments : [];
		if (asked === undefined || !isObjectLiteralExpression(asked) || !hasProperty(asked, 'search')) return;
		const limit = asked.properties.find((one) => isPropertyAssignment(one) && propKeyName(one.name) === 'limit');
		if (limit !== undefined) found.push({ at: limit.getStart(sf), edits: [leaving(sf, limit)], said: 'memory takes no limit: left out' });
	});
	return found;
};
/** `depot: { is: { eq: '…' } }`: an id is compared with the link itself. */
const linkCompared = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const is = propertiesAt(sf, pos).findLast(({ name }) => propKeyName(name) === 'is'),
		whole = is !== undefined && isObjectLiteralExpression(is.initializer) ? valuesOf(is.initializer) : undefined,
		id = whole?.size === 1 ? whole.get('id') : undefined,
		// (`{ is: { id: { eq } } }`)
		asked = id !== undefined && isObjectLiteralExpression(id) ? id : is?.initializer,
		held = asked !== undefined && isObjectLiteralExpression(asked) ? [...(valuesOf(asked)?.keys() ?? [])] : [];
	if (is === undefined || asked === undefined || held.length === 0 || !held.every((key) => COMPARISONS.has(key)) || !isObjectLiteralExpression(is.parent) || is.parent.properties.length !== 1) return [];
	return [{ at: pos, edits: [{ start: is.parent.getStart(sf), end: is.parent.getEnd(), text: asked.getText(sf) }], said: 'a link is compared by its id itself, without is', moves: true }];
};
/** Whether `name`, with or without its `_id`, is what some model joins. */
const joinsBy = ({ links, joins }: Pick<Workspace, 'links' | 'joins'>, name: string): boolean => {
	const other = name.endsWith('_id') ? name.slice(0, -'_id'.length) : `${name}_id`;
	return [...links.keys()].some((link) => link.endsWith(`.${name}`) || link.endsWith(`.${other}`)) || [...joins.values()].some((names) => names.has(name) || names.has(other));
};
/** `depot: { model: 'depots', fields: […] }` within a read: a join knows its model. */
const joinOfModel = (sf: SourceFile, { pos }: Complaint, workspace: Workspace): readonly Mend[] => {
	const around = propertiesAt(sf, pos).filter(({ name }) => propKeyName(name) !== 'request'),
		at = around.slice(1).findLast(({ initializer }) => isObjectLiteralExpression(initializer) && hasProperty(initializer, 'model')),
		name = at && propKeyName(at.name);
	if (at === undefined || name === undefined || !isObjectLiteralExpression(at.initializer) || READ_OPTIONS.has(name) || !joinsBy(workspace, name)) return [];
	const said = at.initializer.properties.find((one) => isPropertyAssignment(one) && propKeyName(one.name) === 'model');
	return said === undefined ? [] : [{ at: pos, edits: [leaving(sf, said)], said: `${name} is joined: its model goes without saying` }];
};
/** `aggregate: { max: […], max2: […] }`: one list for each measure. */
const measureAgain = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		held = around.findLast(({ name }) => propKeyName(name) === 'aggregate')?.initializer;
	if (held === undefined || !isObjectLiteralExpression(held)) return [];
	const lists = new Map<string, string[]>(),
		again: PropertyAssignment[] = [];
	for (const one of held.properties) {
		if (!isPropertyAssignment(one) || !isArrayLiteralExpression(one.initializer)) continue;
		const key = propKeyName(one.name) ?? '',
			measure = /^(sum|avg|min|max)(?:\d+|_\w+)?$/.exec(key)?.[1];
		if (measure === undefined) continue;
		if (key !== measure) again.push(one);
		lists.set(measure, [...(lists.get(measure) ?? []), ...one.initializer.elements.map((each) => each.getText(sf))]);
	}
	if (again.length === 0) return [];
	const rest = held.properties.filter((one) => !isPropertyAssignment(one) || !lists.has(/^(sum|avg|min|max)/.exec(propKeyName(one.name) ?? '')?.[1] ?? '')).map((one) => one.getText(sf));
	return [
		{
			at: pos,
			edits: [{ start: held.getStart(sf), end: held.getEnd(), text: `{ ${[...rest, ...[...lists].map(([measure, each]) => `${measure}: [${[...new Set(each)].join(', ')}]`)].join(', ')} }` }],
			said: `${again.map((one) => propKeyName(one.name)).join(', ')}: in the one list of its measure`
		}
	];
};
/** `inputs.files`: the files a script is given are its `input.files` (`inputs` holds the text blocks sent beside it). */
const inputNamed = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] =>
	message.startsWith("Cannot find name 'inputs'") && /^inputs\s*\??\.\s*files\b/.test(sf.text.slice(pos))
		? [{ at: pos, edits: [{ start: pos, end: pos + 'inputs'.length, text: 'input' }], said: 'inputs.files is input.files' }]
		: [];
/** `return { due }` of a read named `due`, `const r = await tools.read({ request: { due: … } })`: `r.due`. */
const aliasAlone = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^No value exists in scope for the shorthand property '(\w+)'/.exec(message)?.[1],
		answers: string[] = [];
	if (name === undefined) return [];
	everyNode(sf, (node) => {
		if (!isVariableDeclaration(node) || !isIdentifier(node.name) || node.initializer === undefined) return;
		const call = isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer,
			[input] = isCallExpression(call) && toolMethodOf(call) === 'read' ? call.arguments : [],
			request = input !== undefined && isObjectLiteralExpression(input) ? valuesOf(input)?.get('request') : undefined;
		if (request !== undefined && isObjectLiteralExpression(request) && hasProperty(request, name)) answers.push(node.name.text);
	});
	const [answer, second] = answers;
	return answer === undefined || second !== undefined ? [] : [{ at: pos, edits: [{ start: pos, end: pos + name.length, text: `${name}: ${answer}.${name}` }], said: `${name} is ${answer}.${name}` }];
};
/** A name of the script's own, written otherwise than where it was given: `row.actualSlip` of `{ actual_slip }`. */
const ownKey = ({ pos, message }: Complaint): readonly Mend[] => {
	const [, name = '', meant = ''] = /^Property '(\w+)' does not exist on type .* Did you mean '(\w+)'\?$/s.exec(message) ?? [];
	return name === '' || plainWord(name) !== plainWord(meant) ? [] : [{ at: pos, edits: [{ start: pos, end: pos + name.length, text: meant }], said: `'${name}' is ${meant}` }];
};
/** An order through a link said in one name, `{ 'order.ordered_on': 'desc' }`: `{ order: { ordered_on: 'desc' } }`. */
const orderThroughLink = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const order = propertiesAt(sf, pos).find(({ name }) => propKeyName(name) === 'order_by')?.initializer,
		asked = order === undefined ? undefined : isArrayLiteralExpression(order) && order.elements.length === 1 ? order.elements[0] : order;
	if (order === undefined || asked === undefined) return [];
	const [[name, way] = [], second] = isObjectLiteralExpression(asked) ? [...(valuesOf(asked) ?? [])].map(([key, value]) => [key, value.getText(sf)] as const) : [[stringTextOf(asked) ?? '', "'asc'"] as const],
		[link = '', field, ...more] = (name ?? '').split('.');
	return field === undefined || way === undefined || second !== undefined || more.length > 0
		? []
		: [{ at: pos, edits: [{ start: order.getStart(sf), end: order.getEnd(), text: `{ ${link}: { ${field}: ${way} } }` }], said: `an order through a link is { ${link}: { ${field}: … } }` }];
};
const CALL_ENDS = 'a closing bracket is missing at the end of the call: added';
/** A bracket too many, or one left out before the next read of a request. */
/** `bookings: { … } }, limit: 100 }`: the brackets that end a read before what still says how to read. */
const closedEarly = (sf: SourceFile, pos: number): readonly Edit[] => {
	const edits: Edit[] = [];
	everyNode(sf, (node) => {
		if (!saysHow(node) || !isObjectLiteralExpression(node.parent) || node.getStart(sf) > pos) return;
		const { properties } = node.parent,
			before = properties[properties.indexOf(node) - 1];
		if (before === undefined || !isPropertyAssignment(before) || !isObjectLiteralExpression(before.initializer) || OF_READ.has(propKeyName(before.name) ?? '')) return;
		const key = propKeyName(node.name) ?? '',
			holder = propertiesAt(sf, node.getStart(sf)).filter((one) => propKeyName(one.name) !== 'request');
		// (beside a model, never within one)
		if (holder.length !== 1 || hasProperty(before.initializer, key)) return;
		edits.push({ start: before.getEnd() - 1, end: before.getEnd(), text: '' });
	});
	return edits;
};
const brackets = (sf: SourceFile, { pos, message }: Complaint, all: readonly Complaint[], workspace: Workspace): readonly Mend[] => {
	const [ending] = /\.\s*\}?\s*$/.exec(sf.text) ?? [];
	if (message.startsWith('Identifier expected') && ending !== undefined)
		return [{ at: pos, edits: [{ start: sf.text.length - ending.length, end: sf.text.length - ending.length + 1, text: '' }], said: 'the script ends in a stray dot: left out' }];
	if (message.startsWith('Declaration or statement expected')) {
		// (the script ends before its last bracket: the one said to be wrong is what holds the script)
		const last = sf.text.slice(0, pos).replace(/[\s;]+$/, '').length - 1;
		return sf.text.charAt(last) === '}' && sf.text.slice(pos).trim() === '}'
			? [{ at: last, edits: [{ start: last, end: last + 1, text: '' }], said: 'one closing bracket too many at the end: left out' }]
			: [];
	}
	// (`{ …, p = undefined }`)
	if (message.startsWith("Did you mean to use a ':'")) {
		const edits: Edit[] = [];
		everyNode(sf, (node) => {
			if (!isShorthandPropertyAssignment(node) || pos < node.getStart(sf) || pos > node.getEnd()) return;
			const equals = sf.text.indexOf('=', node.name.getEnd());
			if (equals >= 0 && equals < node.getEnd()) edits.push({ start: equals, end: equals + 1, text: ':' });
		});
		return edits.length === 0 ? [] : [{ at: pos, edits, said: "an object's value follows a colon", moves: true }];
	}
	if (message.startsWith('An identifier or keyword cannot immediately follow a numeric literal')) {
		// (`{ 15th: … }`)
		const [key, digits] = /(?<![\w.])(\d+)\w+(?=\s*:)/.exec(sf.text.slice(Math.max(0, pos - 12), pos + 24)) ?? [],
			start = digits === undefined ? -1 : pos - digits.length;
		return key === undefined || !sf.text.startsWith(key, start) ? [] : [{ at: pos, edits: [{ start, end: start + key.length, text: quoted(key) }], said: `a name that starts with a digit is written ${quoted(key)}`, moves: true }];
	}
	// (the script goes on where the call should have ended)
	if (message.startsWith("')' expected") && /[\])}]\s*$/.test(sf.text.slice(0, pos)))
		return [{ at: pos, edits: [{ start: pos, end: pos, text: ')' }], said: 'a closing bracket is missing at the end of a call: added', moves: true }];
	if (message.startsWith("',' expected") && sf.text.charAt(pos) === ':') {
		const early = closedEarly(sf, pos);
		if (early.length > 0) return [{ at: pos, edits: early, said: 'what says how to read goes inside the model it follows: one closing bracket too many left out', moves: true }];
		const [last] = /\}\s*,\s*\w+\s*$/.exec(sf.text.slice(0, pos)) ?? [];
		let call: Node | undefined;
		everyNode(sf, (node) => {
			if (isCallExpression(node) && toolMethodOf(node) !== undefined && node.getStart(sf) < pos && node.getEnd() > pos) call = node;
		});
		// (`act({ acts: { … } }, key: '…')`: what stands past the call's one input is of it)
		if (last !== undefined && call !== undefined && sf.text.charAt(call.getEnd() - 1) === ')')
			return [{ at: pos, edits: [{ start: pos - last.length, end: pos - last.length + 1, text: '' }, { start: call.getEnd() - 1, end: call.getEnd() - 1, text: '}' }], said: 'a call takes one input: its last closing bracket goes to the end', moves: true }];
		return listClosed(sf, pos);
	}
	if (message.startsWith("',' expected") && sf.text.charAt(pos) === ')' && /\}\s*(?:as (?:any|const)\s*)?$/.test(sf.text.slice(0, pos)))
		return all.some((one) => one.pos !== pos && brackets(sf, one, [], workspace).some(({ said }) => said !== CALL_ENDS))
			? []
			: [{ at: pos, edits: [{ start: pos, end: pos, text: '}' }], said: CALL_ENDS, moves: true }];
	// (`rows.filter((row) => row.open))) }))`: one more than was opened)
	if (message.startsWith("',' expected") && sf.text.charAt(pos) === ')' && /\)\s*$/.test(sf.text.slice(0, pos)))
		return [{ at: pos, edits: [{ start: pos, end: pos + 1, text: '' }], said: 'one closing bracket too many: left out' }];
	if (message.startsWith("',' expected"))
		return sf.text.charAt(pos) === '}'
			? [{ at: pos, edits: [{ start: pos, end: pos + 1, text: '' }], said: 'one closing bracket too many: left out' }]
			: [];
	const at = propertiesAt(sf, pos).at(-1),
		read = at?.parent;
	if (at === undefined || read === undefined || !isObjectLiteralExpression(read) || !message.includes('is no relation of')) return [];
	const name = propKeyName(at.name) ?? '',
		apart = isObjectLiteralExpression(at.initializer) && hasProperty(at.initializer, 'model') && !joinsBy(workspace, name);
	if (!isObjectLiteralExpression(at.initializer) || (!apart && !workspace.models.includes(name))) return [];
	const end = read.properties[read.properties.indexOf(at) - 1]?.getEnd();
	return end === undefined
		? []
		: [{ at: pos, edits: [{ start: end, end, text: ' }' }], said: `a closing bracket is missing before ${propKeyName(at.name)}: added` }];
};

const UNITS: ReadonlySet<string> = new Set(['day', 'week', 'month', 'quarter', 'year']);
/** A group's key read by the unit it was cut to, `key.month` of `by: [{ month: 'placed' }]`: it is named for its field. */
const unitRead = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const unit = /^Property '(\w+)' does not exist on type '\{ readonly /.exec(message)?.[1];
	if (unit === undefined || !UNITS.has(unit)) return [];
	const fields = new Set<string>(),
		reads: Expression[] = [];
	everyNode(sf, (node) => {
		if (isPropertyAssignment(node) && propKeyName(node.name) === unit) fields.add(stringTextOf(node.initializer) ?? '');
		if (isPropertyAccessExpression(node) && node.name.getStart(sf) === pos && /\bkey\??$/.test(node.expression.getText(sf)))
			reads.push(node);
	});
	return reads.flatMap((node) =>
		[...fields].map((field) => {
			const own = `${sf.text.slice(node.getStart(sf), pos).replace(/\??\.\s*$/, '')}[${quoted(field)}]`;
			return {
				at: pos,
				edits: [{ start: node.getStart(sf), end: node.getEnd(), text: unit === 'year' ? `Number(${own}?.slice(0, 4))` : own }],
				said: `a group by { ${unit}: ${quoted(field)} } is keyed ${quoted(field)}, the first day of its ${unit}`
			};
		})
	);
};

/** A page taken as the list of its rows: `r.orders.map(…)`, `for (const o of r.orders)`, `r.orders[0]`. */
const pageOfRows = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!PAGE_AS_LIST.test(message)) return [];
	const found: number[] = [];
	everyNode(sf, (node) => {
		// (the innermost at that place stands last)
		if (isPropertyAccessExpression(node) && node.name.getStart(sf) === pos) found.push(node.expression.getEnd());
		else if (isElementAccessExpression(node) && (node.getStart(sf) === pos || node.argumentExpression.getStart(sf) === pos))
			found.push(node.expression.getEnd());
		else if (isForOfStatement(node) && node.expression.getStart(sf) === pos) found.push(node.expression.getEnd());
		else if (isSpreadElement(node) && node.expression.getStart(sf) === pos) found.push(node.expression.getEnd());
	});
	return found
		.slice(-1)
		.map((end) => ({ at: pos, edits: [{ start: end, end, text: '.rows' }], said: 'a read answers a page: its rows are <read>.rows' }));
};
const PAGE_AS_LIST =
	/^(?:Type 'Page<.*\[Symbol\.iterator\]|Property '(?:at|concat|entries|every|filter|find|findIndex|findLast|flat|flatMap|forEach|includes|indexOf|join|length|map|reduce|reverse|slice|some|sort|toSorted|values)' does not exist on type 'Page<|Element implicitly has an 'any' type.*type 'Page<)/s;

/**
 * What a script reads of a value that may be missing, which would stop it there: `row.done_on.slice(0, 7)` read as
 * `row.done_on?.slice(0, 7)`, an order of texts by an empty one, and a list gone through as an empty one.
 */
export const guardOf = (sf: SourceFile, start: number, end: number): readonly Edit[] => {
	const found: Edit[] = [];
	everyNode(sf, (node) => {
		if (found.length > 0 || node.getStart(sf) !== start || node.getEnd() !== end) return;
		const { parent } = node;
		if (isArrayBindingPattern(node) && isVariableDeclaration(parent) && parent.initializer !== undefined)
			found.push({ start: parent.initializer.getStart(sf), end: parent.initializer.getEnd(), text: `(${parent.initializer.getText(sf)} ?? [])` });
		if ((isForOfStatement(parent) || isSpreadElement(parent)) && parent.expression === node)
			found.push({ start, end, text: `(${sf.text.slice(start, end)} ?? [])` });
		if (!isAccess(parent) || parent.expression !== node || parent.questionDotToken !== undefined) return;
		const chain = [parent];
		for (let at = parent.parent; isAccess(at) && at.expression === chain.at(-1); at = at.parent) chain.push(at);
		if (writtenTo(chain.at(-1) ?? parent)) return;
		const order = chain.find((one) => isPropertyAccessExpression(one) && one.name.text === 'localeCompare')?.expression;
		if (order !== node)
			found.push(
				isPropertyAccessExpression(parent)
					? { start: sf.text.lastIndexOf('.', parent.name.getStart(sf)), end: sf.text.lastIndexOf('.', parent.name.getStart(sf)), text: '?' }
					: { start: end, end, text: '?.' }
			);
		if (order !== undefined) found.push({ start, end: start, text: '(' }, { start: order.getEnd(), end: order.getEnd(), text: ' ?? "")' });
	});
	return found;
};
const isAccess = (node: Node): node is PropertyAccessExpression | ElementAccessExpression =>
	isPropertyAccessExpression(node) || isElementAccessExpression(node);
/** The name an access reads, `row.net` or `row['net']`. */
const accessed = (node: PropertyAccessExpression | ElementAccessExpression): string | undefined =>
	isPropertyAccessExpression(node) ? node.name.text : stringTextOf(node.argumentExpression);
/** Whether a place is written to, `row.party.name = …`: nothing is written through `?.`. */
const writtenTo = (place: Node): boolean => {
	const { parent } = place;
	return (
		(isPrefixUnaryExpression(parent) &&
			(parent.operator === SyntaxKind.PlusPlusToken || parent.operator === SyntaxKind.MinusMinusToken)) ||
		isPostfixUnaryExpression(parent) ||
		(isBinaryExpression(parent) &&
			parent.left === place &&
			parent.operatorToken.kind >= SyntaxKind.FirstAssignment &&
			parent.operatorToken.kind <= SyntaxKind.LastAssignment)
	);
};

/** Numbers ordered as texts are, `a.count.localeCompare(b.count)`: by their difference. */
const orderedNumbers = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!message.startsWith("Property 'localeCompare' does not exist on type 'number'")) return [];
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression) || node.expression.name.getStart(sf) !== pos) return;
		const [other] = node.arguments;
		if (other === undefined) return;
		found.push({
			at: pos,
			edits: [
				{
					start: node.getStart(sf),
					end: node.getEnd(),
					text: `(${node.expression.expression.getText(sf)} - (${other.getText(sf)}))`
				}
			],
			said: 'numbers have no localeCompare: ordered by a - b'
		});
	});
	return found;
};

/** A count of a page's own: `page.total.count`, of a total that is the number itself. */
const countOfTotal = (sf: SourceFile, { pos, message }: Complaint, models: readonly string[]): readonly Mend[] => {
	// (`r.total.orders`, of `total: { model: 'orders', aggregate: { count: true } }`)
	const [, model = ''] = /^Property '(\w+)' does not exist on type '\{ readonly count: number;/.exec(message) ?? [];
	if (models.includes(model)) return [{ at: pos, edits: [{ start: pos, end: pos + model.length, text: 'count' }], said: `the total of ${model} is its count` }];
	if (!message.startsWith("Property 'count' does not exist on type 'number'")) return [];
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos) return;
		const of = node.expression;
		if (!isPropertyAccessExpression(of) || of.name.text !== 'total') return;
		found.push({ at: pos, edits: [{ start: of.getEnd(), end: node.getEnd(), text: '' }], said: `${of.getText(sf)} is the count` });
	});
	return found;
};
/** How many a page says there are, by a name it does not have: the groups' `total`, or the `count` of its rows or groups together. */
const counted = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const [, name = '', of = ''] = /^Property '(total|count)' does not exist on type '(?:Page<|\{ readonly rows: )(.*)/s.exec(message) ?? [];
	if (name === '') return [];
	const read = (text: string, said: string): readonly Mend[] => [
		{ at: pos, edits: [{ start: pos, end: pos + name.length, text }], said }
	];
	if (name === 'total' && message.includes("on type '{ readonly rows: "))
		return read('rows.length', 'a page of $logs or $audit has no total: read as how many rows this page holds, and more follow where next is not null');
	if (!/^\{[^}]*\bcount\b/.test(of)) return name === 'count' ? read('total', 'a page says how many rows match as total') : [];
	return name === 'total'
		? read('rows.length', 'an aggregate has no total: read as how many groups there are')
		: read('rows.reduce((all, group) => all + group.count, 0)', 'grouped totals have no count of their own: read as the counts of the groups together');
};
const OF_FIELDS: ReadonlySet<string> = new Set(['sum', 'avg', 'min', 'max']);
const MEASURES: readonly string[] = ['count', ...OF_FIELDS];
/** A measure the script reads of totals that never asked for it, `row.avg.net` or `t.count`: asked for as well. */
const measureRead = (sf: SourceFile, { pos, message }: Complaint, complaints: readonly Complaint[]): readonly Mend[] => {
	const [, name = '', of = ''] = /^Property '(\w+)' does not exist on type '(\{ readonly .*)/s.exec(message) ?? [],
		reads: { readonly measure: string; readonly field?: string }[] = [],
		aggregates: ObjectLiteralExpression[] = [],
		wrong = new Set(complaints.map((one) => one.pos)),
		complained = (node: Node) => isAccess(node) && wrong.has((isPropertyAccessExpression(node) ? node.name : node.argumentExpression).getStart(sf));
	if (name === '') return [];
	everyNode(sf, (node) => {
		if (isPropertyAssignment(node) && propKeyName(node.name) === 'aggregate' && isObjectLiteralExpression(node.initializer)) aggregates.push(node.initializer);
		if (!isAccess(node)) return;
		const key = accessed(node),
			measured = isAccess(node.expression) ? accessed(node.expression) : undefined;
		// (all the script reads of the measure and was told of: `avg.net` here, `avg.cost` further on)
		if (measured !== undefined && key !== undefined && OF_FIELDS.has(measured) && (complained(node) ? key : complained(node.expression) && measured) === name)
			reads.push({ measure: measured, field: key });
		else if (key === 'count' && name === 'count' && /\b(?:sum|avg|min|max)\b/.test(of)) reads.push({ measure: 'count' });
	});
	const asked = [...Map.groupBy(reads, ({ measure }) => measure)].map(([measure, all]) => ({
		measure,
		fields: [...new Set(all.flatMap(({ field }) => field ?? []))]
	}));
	// (the totals that are read, where the type of the row says which: those that ask what it holds)
	const holds = MEASURES.filter((measure) => new RegExp(`\\breadonly ${measure}: `).test(of)),
		same = aggregates.filter((aggregate) => MEASURES.every((measure) => hasProperty(aggregate, measure) === holds.includes(measure)));
	return (same.length === 0 ? aggregates : same).flatMap((aggregate): readonly Mend[] =>
		asked.flatMap(({ measure, fields }) => {
			const inside = aggregate.getStart(sf) + 1,
				own = valuesOf(aggregate)?.get(measure),
				list = own !== undefined && isArrayLiteralExpression(own) ? own : undefined,
				missing = fields.filter((field) => list === undefined || elementNamed(list, field) === undefined);
			if (measure === 'count' ? own !== undefined : (own !== undefined && list === undefined) || missing.length === 0) return [];
			const names = missing.map(quoted).join(', '),
				start = list === undefined ? inside : list.getStart(sf) + 1,
				text = measure === 'count' ? ' count: true,' : list === undefined ? ` ${measure}: [${names}],` : `${names}${list.elements.length === 0 ? '' : ', '}`;
			return [{ at: pos, edits: [{ start, end: start, text }], said: `the script reads ${measure}${fields.length === 0 ? '' : ` of ${fields.join(', ')}`}, so the aggregate asks for it too` }];
		})
	);
};
/** What a ledger's rows call what other tables, and other logs, call otherwise. */
const LEDGER_FIELDS: { readonly [row: string]: { readonly [name: string]: string } } = {
	RunLedgerRow: { at: 'due', created_at: 'due', started: 'due', started_at: 'due', due_at: 'due', queued_at: 'due', finished_at: 'finished', ended_at: 'finished', completed_at: 'finished', name: 'automation', state: 'status', trigger: 'cause', output: 'result' },
	LogLedgerRow: { created_at: 'at', time: 'at', timestamp: 'at', ts: 'at', severity: 'level', run_id: 'run', conversation_id: 'conversation', text: 'event', message: 'event', name: 'event', actor: 'by' },
	AuditLedgerRow: { created_at: 'at', time: 'at', timestamp: 'at', by: 'actor?.label', who: 'actor?.label', actor_name: 'actor?.label', actor_id: 'actor?.id', person: 'actor?.id', actor_kind: 'actor?.kind', record_id: 'record', run_id: 'run', verb: 'action', event: 'action', text: 'action' },
	ApprovalLedgerRow: { created_at: 'at', requested_at: 'at', submitted_at: 'at', time: 'at', state: 'status', verb: 'action', record_id: 'record', requested_by: 'requester', actor: 'requester', by: 'requester', person: 'requester' }
};
/** A field of a ledger's row by the name another table gives it: `run.created_at` is when it was `due`. */
const ledgerField = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const [, name = '', row = ''] = /^Property '(\w+)' does not exist on type '(?:readonly )?(\w+)'/.exec(message) ?? [],
		names = Object.hasOwn(LEDGER_FIELDS, row) ? LEDGER_FIELDS[row] : undefined,
		own = names !== undefined && Object.hasOwn(names, name) ? names[name] : undefined;
	return own === undefined || sf.text.slice(pos, pos + name.length) !== name
		? []
		: [{ at: pos, edits: [{ start: pos, end: pos + name.length, text: own }], said: `a ledger's row has no ${name}: read as ${own}` }];
};
/** `rows` asked of what is none of a page: totals without `by` are one row, and what a row joins is a list as it is. */
const rowsOfNoPage = (sf: SourceFile, { pos, message }: Complaint, complaints: readonly Complaint[]): readonly Mend[] => {
	// (a `by` still to go inside its aggregate, or an aggregate still to go, makes them the rows they are read as)
	const totals =
			/^Property 'rows' does not exist on type '\{ readonly (?:count|sum|avg|min|max)\b/.test(message) &&
			!complaints.some((one) => one.message.includes("'by' goes inside aggregate") || one.message.startsWith('aggregate answers totals in place of rows')),
		list = /^The rows of this read do not have '(rows|total|count)'/.exec(message)?.[1];
	if (!totals && list === undefined) return [];
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos) return;
		const of = node.expression;
		// (how many rows one row of totals has says nothing of what was counted)
		if (totals && isPropertyAccessExpression(node.parent) && node.parent.name.text === 'length') return;
		found.push(
			totals
				? {
						at: pos,
						edits: [{ start: node.getStart(sf), end: node.getEnd(), text: `[${of.getText(sf)}]` }],
						said: 'an aggregate without by answers one row of totals, not rows'
					}
				: {
						at: pos,
						edits: [{ start: of.getEnd(), end: node.getEnd(), text: list === 'rows' ? '' : `${node.questionDotToken === undefined ? '' : '?'}.length` }],
						said: `what a row joins is a list of its own, without ${list}`
					}
		);
	});
	return found;
};
/** A group's key by a field reached through a link, read as if it were joined: `key.maker.name` of `by: ['maker.name']`. */
const keyThroughLink = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!/^Property '\w+' does not exist on type '\{ readonly /.test(message)) return [];
	const paths = new Set<string>();
	everyNode(sf, (node) => {
		if (!isPropertyAssignment(node) || propKeyName(node.name) !== 'by') return;
		const by = isArrayLiteralExpression(node.initializer) ? node.initializer.elements : [node.initializer];
		for (const one of by) paths.add(stringTextOf(one) ?? '');
	});
	const found: Mend[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos || !/\bkey\??$/.test(node.expression.getText(sf))) return;
		const { parent } = node,
			whole = isPropertyAccessExpression(parent) && parent.expression === node ? parent : undefined,
			name = node.name.text,
			path = whole === undefined ? undefined : `${name}.${whole.name.text}`,
			[only, ...more] = [...paths].filter((one) => one.split('.').length > 1 && (one.startsWith(`${name}.`) || one.endsWith(`.${name}`)));
		const [by, read] = path !== undefined && paths.has(path) ? [path, whole] : more.length === 0 ? [only, node] : [];
		if (by === undefined || read === undefined) return;
		found.push({
			at: pos,
			edits: [{ start: node.expression.getEnd(), end: read.getEnd(), text: `${node.questionDotToken === undefined ? '' : '?.'}[${quoted(by)}]` }],
			said: `a group by ${quoted(by)} is keyed ${quoted(by)}`
		});
	});
	return found;
};

/** `read_file({ path })` names a file of the workspace's source, which another tool reads. */
const sourceFile = (sf: SourceFile, { pos, message }: Complaint): Mend | undefined => {
	if (!message.endsWith("required in type 'CodeModeReadFileById'.")) return undefined;
	let callee: Node | undefined;
	everyNode(sf, (node) => {
		if (
			isCallExpression(node) &&
			toolMethodOf(node) === 'read_file' &&
			isPropertyAccessExpression(node.expression) &&
			pos >= node.getStart(sf) &&
			pos < node.getEnd()
		)
			callee = node.expression.name;
	});
	return callee === undefined || !isIdentifier(callee)
		? undefined
		: {
				at: pos,
				edits: [{ start: callee.getStart(sf), end: callee.getEnd(), text: 'workspace_read' }],
				said: 'workspace_read reads a source file by path; read_file takes an id'
			};
};

/** A tool called by its bare name, `describe_workspace(…)`: the script's calls are all of `tools`. */
const bareTool = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const described = /^Property '(describe\w*)' does not exist on type 'CodeModeTools'/.exec(message)?.[1];
	if (described !== undefined)
		return [{ at: pos, edits: [{ start: pos, end: pos + described.length, text: 'describe_workspace' }], said: `tools.${described} is tools.describe_workspace` }];
	const name = /^Cannot find name '(\w+)'/.exec(message)?.[1];
	if (name === 'setTimeout') {
		const waits: Node[] = [];
		everyNode(sf, (node) => {
			if (isNewExpression(node) && node.expression.getText(sf) === 'Promise' && node.getStart(sf) < pos && node.getEnd() > pos) waits.push(node);
		});
		return waits.map((node) => ({ at: pos, edits: [{ start: node.getStart(sf), end: node.getEnd(), text: 'Promise.resolve()' }], said: 'a script has no timers, so it did not wait here. The wait tool does' }));
	}
	let called = false;
	everyNode(sf, (node) => {
		called ||= isCallExpression(node) && isIdentifier(node.expression) && node.expression.getStart(sf) === pos;
	});
	return name === undefined || !called
		? []
		: [{ at: pos, edits: [{ start: pos, end: pos, text: 'tools.' }], said: `${name} is called as tools.${name}` }];
};

/** What a visit of the browser does once its steps are done, each beside them. */
const AFTER_STEPS: ReadonlySet<string> = new Set(['evaluate', 'screenshot', 'download', 'find', 'from']);
/** The last of a visit's steps that is none, `steps: [{ click }, { evaluate }]`: what the visit does after them. */
const afterSteps = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos, 'browser'),
		steps = around.find(({ name }) => propKeyName(name) === 'steps'),
		at = around[steps === undefined ? -1 : around.indexOf(steps) + 1],
		key = at && propKeyName(at.name);
	if (steps === undefined || at === undefined || key === undefined || !AFTER_STEPS.has(key)) return [];
	const { initializer: list, parent: visit } = steps,
		step = at.parent;
	if (!isArrayLiteralExpression(list) || !isObjectLiteralExpression(visit) || !isObjectLiteralExpression(step)) return [];
	if (step.properties.length !== 1 || list.elements.at(-1) !== step || hasProperty(visit, key)) return [];
	const before = list.elements.at(-2);
	return [
		{
			at: pos,
			edits:
				before === undefined
					? [{ start: steps.getStart(sf), end: steps.getEnd(), text: at.getText(sf) }]
					: [
							{ start: before.getEnd(), end: step.getEnd(), text: '' },
							{ start: steps.getEnd(), end: steps.getEnd(), text: `, ${at.getText(sf)}` }
						],
			said: `${key} is no step: it goes beside steps, and is done after them`
		}
	];
};

/** The slips among a refused script's complaints: of several readings of one place, the likeliest first. */
export function mendsOf(
	sf: SourceFile,
	complaints: readonly Complaint[],
	workspace: Workspace
): readonly Mend[] {
	// (one bracket wrong puts every other out of its place)
	const bracket = complaints.toSorted((a, b) => a.pos - b.pos).map((one) => brackets(sf, one, complaints, workspace)).find((mends) => mends.length > 0) ?? [];
	const outputs = complaints.flatMap((one) => noOutput(sf, one));
	if (outputs.length > 0) return outputs;
	// (what is read of a writer is a slip of its own no more: its mend writes that place anew)
	const writers = complaints.flatMap((one) => writerRead(sf, one)),
		anew = writers.flatMap(({ edits }) => edits);
	const found = complaints.filter(({ pos }) => !anew.some(({ start, end }) => pos >= start && pos < end)).flatMap((one) => [
		...linkCompared(sf, one),
		...fileAsId(sf, one),
		...heldBare(sf, one, workspace),
		...besideIs(sf, one),
		...periodCompared(sf, one),
		// (a day held to a period before a period by its ends' other names: the compiler sees the first where it is wrong)
		...operatorMeant(sf, one),
		...endsNamed(sf, one),
		...pageOpened(sf, one),
		...endRead(sf, one),
		...bareTool(sf, one),
		...afterSteps(sf, one),
		...actsByModel(sf, one),
		...joinsInFields(sf, one),
		...saysNothing(sf, one),
		...askedElsewhere(sf, one, workspace.models),
		...groupNamed(sf, one),
		...historyBelow(sf, one),
		...requestInside(sf, one),
		...columnNamed(sf, one, workspace.fields),
		...stamped(sf, one, workspace.stamps),
		...anyLinked(sf, one, workspace.links),
		...endAlone(sf, one),
		...periodAsText(sf, one),
		...[askedOtherwise(sf, one, workspace) ?? sourceFile(sf, one)].filter((mend) => mend !== undefined),
		...rounded(sf, one),
		...counted(sf, one),
		...countOfTotal(sf, one, workspace.models),
		...measureRead(sf, one, complaints),
		...ledgerField(sf, one),
		...rowsOfNoPage(sf, one, complaints),
		...keyThroughLink(sf, one),
		...orderedNumbers(sf, one),
		...pageOfRows(sf, one),
		...unitRead(sf, one),
		...idOfRecord(sf, one),
		...modelMeant(sf, one, workspace),
		...linkNamed(sf, one, workspace),
		...nearJoin(sf, one, workspace),
		...modelAgain(sf, one, workspace.models),
		...inputNamed(sf, one),
		...measureAgain(sf, one),
		...joinOfModel(sf, one, workspace),
		...wholeMemory(sf, one),
		...answerOfOne(sf, one),
		...askedApart(sf, one),
		...listInBraces(sf, one),
		...aliasAlone(sf, one),
		...ownKey(one),
		...linkFiltered(sf, one),
		...joinedElsewhere(sf, one),
		...joinedThrough(sf, one, workspace),
		...linkGrouped(sf, one),
		...endingLeftOut(sf, one),
		...leftOut(sf, one),
		...linkRead(sf, one, workspace.links, complaints),
		...linkDotted(sf, one, workspace.links),
		...fullerAsked(sf, one, workspace),
		...noField(sf, one, complaints),
		...noJoin(sf, one, workspace.links),
		...inPassing(sf, one),
		...fileNamed(sf, one),
		...wordsHeld(sf, one, workspace.fields),
		...nothingThere(sf, one),
		...orderThroughLink(sf, one),
		...unordered(sf, one),
		...noRead(sf, one),
		...outputLacks(sf, one)
	]);
	const taken = new Set<string>();
	return [...bracket, ...writers, ...found].filter(({ edits }) => {
		// (one that changes nothing would stand before those that do)
		if (edits.every(({ start, end, text }) => sf.text.slice(start, end) === text)) return false;
		const key = edits.map(({ start, end, text }) => `${start}:${end}:${text}`).join('|');
		return !taken.has(key) && taken.add(key);
	});
}

/** The text with these edits in it, and where each mend's own text landed. */
export function mended(
	text: string,
	mends: readonly Pick<Mend, 'edits'>[]
): { readonly text: string; readonly spans: readonly (readonly { readonly start: number; readonly end: number }[])[] } {
	const edits = mends
		.flatMap(({ edits }, of) => edits.map((edit) => ({ ...edit, of })))
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const spans = mends.map((): { start: number; end: number }[] => []);
	let out = '',
		at = 0;
	for (const edit of edits) {
		// (two edits of one place cannot both be meant: the first stands)
		if (edit.start < at) continue;
		out += text.slice(at, edit.start);
		spans[edit.of]?.push({ start: out.length, end: out.length + edit.text.length });
		out += edit.text;
		at = edit.end;
	}
	return { text: out + text.slice(at), spans };
}
