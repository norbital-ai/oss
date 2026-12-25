// The slips in how a refused script asks that its own words settle: each is one edit of its text, which the compiler then
// proves or undoes. What a script means by `order_by: [{ field: 'net', dir: 'desc' }]` is plain; what it means by a
// field no model has is not, and stays refused.
import {
	SyntaxKind,
	type ArrayLiteralExpression,
	type CallExpression,
	type ElementAccessExpression,
	type Expression,
	type Node,
	type ObjectLiteralExpression,
	type PropertyAccessExpression,
	type PropertyAssignment,
	type SourceFile
} from '@typescript/native/unstable/ast';
import {
	isArrayBindingPattern,
	isArrayLiteralExpression,
	isBinaryExpression,
	isCallExpression,
	isElementAccessExpression,
	isForOfStatement,
	isIdentifier,
	isObjectLiteralExpression,
	isPostfixUnaryExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isPropertySignatureDeclaration,
	isShorthandPropertyAssignment,
	isSpreadElement,
	isVariableDeclaration,
	isTypeLiteralNode
} from '@typescript/native/unstable/ast/is';
import { propKeyName, READ_OPTIONS, RECORD_NOT_ID, stringTextOf, toolMethodOf } from './script.ts';

/** Text put in place of `[start, end)`. */
export type Edit = { readonly start: number; readonly end: number; readonly text: string };
/** One slip: where it stands, the edits that say it as the API takes it, and what they made of it. `moves`: text put elsewhere as it was written. */
export type Mend = { readonly at: number; readonly edits: readonly Edit[]; readonly said: string; readonly moves?: true };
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
		if (isArrayLiteralExpression(node.initializer) && propertiesAt(sf, node.initializer.getStart(sf)).length > 0)
			lists.push(node.initializer);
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
	(isArrayLiteralExpression(order) ? order.elements : [order]).flatMap((one) => {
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
		held = inner ? outer : asked;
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
const endsNamed = (sf: SourceFile, { pos }: Complaint): readonly Mend[] => {
	const around = propertiesAt(sf, pos),
		filter = around.findIndex(({ name }) => OF_PERIOD.has(propKeyName(name) ?? '')),
		field = around[filter - 1],
		period = around[filter];
	return field === undefined || period === undefined
		? []
		: otherEnds(sf, period.initializer).map(({ named, edits }) => ({ at: pos, edits, said: `${propKeyName(field.name)} is ${named}` }));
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
	const option = (one: Node | undefined) => one !== undefined && isPropertyAssignment(one) && OF_ROWS.has(propKeyName(one.name) ?? ''),
		{ properties } = request;
	let first = properties.indexOf(at),
		last = first;
	while (option(properties[first - 1])) first--;
	while (option(properties[last + 1])) last++;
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
const NO_FIELDS = 'aggregate answers totals, without fields';
const UNSORTED = 'aggregate answers every group, unsorted: sort and slice them in the script';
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
	const aggregate = parent.properties.filter(isPropertyAssignment).find(({ name }) => propKeyName(name) === 'aggregate')?.initializer;
	if (aggregate === undefined || !isObjectLiteralExpression(aggregate)) return undefined;
	if (key === 'by' && !hasProperty(aggregate, 'by')) {
		const inside = aggregate.getStart(sf) + 1;
		return {
			said: 'by goes inside aggregate',
			edits: [leaving(sf, at), { start: inside, end: inside, text: ` by: ${at.initializer.getText(sf)},` }]
		};
	}
	if (key === 'fields') return { said: NO_FIELDS, edits: [leaving(sf, at)] };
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
/** The comparisons other query languages have, as a filter here says them: of several readings, the likeliest first. */
const OPERATORS: { readonly [name: string]: (value: Expression, sf: SourceFile) => readonly string[] } = {
	// (one value a list is held to: the list holds it)
	eq: (value, sf) => [empty(value) ? 'is_null: true' : `has: ${value.getText(sf)}`],
	ne: (value) => (empty(value) ? ['is_null: false'] : []),
	equals: (value, sf) => [empty(value) ? 'is_null: true' : `eq: ${value.getText(sf)}`],
	neq: (value, sf) => [empty(value) ? 'is_null: false' : `ne: ${value.getText(sf)}`],
	not_equals: (value, sf) => [empty(value) ? 'is_null: false' : `ne: ${value.getText(sf)}`],
	ilike: (value, sf) => [`like: ${value.getText(sf)}`],
	contains: (value, sf) => [likeText(value, sf, '%', '%'), `has: ${value.getText(sf)}`],
	includes: (value, sf) => [likeText(value, sf, '%', '%'), `has: ${value.getText(sf)}`],
	starts_with: (value, sf) => [likeText(value, sf, '', '%')],
	startsWith: (value, sf) => [likeText(value, sf, '', '%')],
	ends_with: (value, sf) => [likeText(value, sf, '%', '')],
	endsWith: (value, sf) => [likeText(value, sf, '%', '')],
	before: (value, sf) => [`lt: ${value.getText(sf)}`],
	after: (value, sf) => [`gt: ${value.getText(sf)}`],
	between: (value, sf) => {
		const [from, to, ...more] = isArrayLiteralExpression(value) ? value.elements : [];
		return from === undefined || to === undefined || more.length > 0 ? [] : [`gte: ${from.getText(sf)}, lte: ${to.getText(sf)}`];
	}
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
		const said = Object.hasOwn(OPERATORS, key) ? OPERATORS[key]?.(value, sf) : undefined;
		if (said !== undefined && said.length > 0)
			return said.map((text) => ({ at: pos, edits: [{ start, end, text }], said: `${name}: { ${key} } read as { ${text} }` }));
	}
	return [];
};

/** What a filter of a ledger's rows names their time. */
const LEDGER_TIMES: ReadonlySet<string> = new Set(['at', 'due', 'finished', 'created_at']);
/** `where: { status: { eq: 'failed' }, at: { gte: day } }` as the keys a ledger takes beside one another; `undefined` where one has no such key. */
const flatly = (sf: SourceFile, where: Expression): readonly string[] | undefined => {
	const flat: string[] = [];
	for (const [name, held] of (isObjectLiteralExpression(where) ? valuesOf(where) : undefined) ?? [['', undefined] as const]) {
		if (held === undefined) return undefined;
		const asked = isObjectLiteralExpression(held) ? valuesOf(held) : new Map([['eq', held]]);
		for (const [op, value] of asked ?? [['', held] as const]) {
			const key = LEDGER_TIMES.has(name)
				? { gt: 'since', gte: 'since', lt: 'until', lte: 'until' }[op]
				: op === 'eq' || (op === 'contains' && name === 'text')
					? name
					: undefined;
			if (key === undefined) return undefined;
			flat.push(`${key}: ${value.getText(sf)}`);
		}
	}
	return flat;
};
/** What a ledger's read says as a model's would: its filters stand beside one another, newest first, each row whole. */
const ofLedger = (sf: SourceFile, { pos }: Complaint): Mend | undefined => {
	const around = propertiesAt(sf, pos),
		holder = around.findIndex(({ name, initializer }) => {
			const asked = isObjectLiteralExpression(initializer) ? valuesOf(initializer)?.get('ledger') : undefined;
			return (propKeyName(name) ?? '').startsWith('$') || (asked !== undefined && stringTextOf(asked)?.startsWith('$') === true);
		}),
		at = holder < 0 ? undefined : around[holder + 1];
	if (at === undefined) return undefined;
	const key = propKeyName(at.name),
		mend = (said: string, edit: Edit): Mend => ({ at: pos, edits: [edit], said });
	if (key === 'where') {
		const flat = flatly(sf, at.initializer);
		return flat === undefined
			? undefined
			: mend(`a ledger takes its filters without where: ${flat.join(', ')}`, { start: at.getStart(sf), end: at.getEnd(), text: flat.join(', ') });
	}
	if (key === 'fields') return mend('a ledger answers whole rows, without fields', leaving(sf, at));
	const ways = key === 'order_by' && isObjectLiteralExpression(at.initializer) ? [...(valuesOf(at.initializer) ?? [])] : [];
	return ways.length > 0 && ways.every(([name, way]) => LEDGER_TIMES.has(name) && stringTextOf(way)?.toLowerCase() === 'desc')
		? mend('a ledger answers its newest first, without order_by', leaving(sf, at))
		: undefined;
};

/** What other query languages put a read's joins under. */
const JOINS: ReadonlySet<string> = new Set(['join', 'joins', 'include', 'with', 'relations', 'expand', 'populate']);
/** What a request says in a form of its own, by the property a complaint stands at. */
const askedOtherwise = (sf: SourceFile, { pos, message }: Complaint): Mend | undefined => {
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
		OF_ROWS.has(key) &&
		around.length === 2 &&
		request !== undefined &&
		propKeyName(request.name) === 'request' &&
		isObjectLiteralExpression(request.initializer)
	) {
		const alone = request.initializer.properties.filter((one) => isPropertyAssignment(one) && OF_ROWS.has(propKeyName(one.name) ?? '')).length === 1;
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
	if (under$ !== undefined && held?.startsWith('$') === true && isObjectLiteralExpression(under$.initializer)) {
		// (read back as `r.$runs`, it is under its own name)
		if (sf.text.includes(`.${held}`)) return mend(`a ledger is read under its own name, ${quoted(held)}`, whole(under$.getText(sf)));
		const filters = under$.initializer.properties.map((one) => one.getText(sf));
		return mend(`${key} read as ${key}: { ledger: ${quoted(held)}, … }`, {
			start: value.getStart(sf),
			end: value.getEnd(),
			text: `{ ${[`ledger: ${quoted(held)}`, ...filters].join(', ')} }`
		});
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
			said: `the script reads ${name}, so fields lists it too`
		}));
};

/** A name no row of the read has, put in the answer beside others they do have: null there. */
const nothingThere = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^The rows of this read do not have '(\w+)'/.exec(message)?.[1],
		edits: Edit[] = [];
	if (name === undefined) return [];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node) || node.name.getStart(sf) !== pos) return;
		const { parent } = node;
		if (isPropertyAssignment(parent) && isObjectLiteralExpression(parent.parent) && parent.parent.properties.length > 1)
			edits.push({ start: node.getStart(sf), end: node.getEnd(), text: 'null' });
	});
	return edits.map((edit) => ({ at: pos, edits: [edit], said: `the rows of this read have no '${name}': null in the answer` }));
};

/** What the script reads of a link its request answers as an id, where it never uses the id itself: the link joined. */
const linkRead = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	if (!message.includes('A link listed in fields is its id')) return [];
	const reads: { readonly link: string; readonly of: string; readonly pos: number }[] = [],
		alone = new Set<string>(),
		instead: { readonly link: string; readonly end: number }[] = [];
	everyNode(sf, (node) => {
		if (!isPropertyAccessExpression(node)) return;
		const { parent } = node,
			link = node.name.text;
		if (isPropertyAccessExpression(parent) && parent.expression === node)
			reads.push({ link, of: parent.name.text, pos: parent.name.getStart(sf) });
		// (`row.party?.name ?? row.party` is the id where the name is missing)
		else if (isBinaryExpression(parent) && parent.right === node && new RegExp(`\\.${link}\\??\\.\\w+$`).test(parent.left.getText(sf)))
			instead.push({ link, end: node.getEnd() });
		else alone.add(link);
	});
	const link = reads.find((one) => one.pos === pos)?.link;
	if (link === undefined || alone.has(link)) return [];
	const fields = [...new Set(reads.filter((one) => one.link === link).map(({ of }) => of))];
	return fieldLists(sf)
		.map((list) => besideFields(sf, list, link, `{ fields: ${JSON.stringify(fields)} }`))
		.filter((edits) => edits.length > 0)
		.map((edits) => ({
			at: pos,
			edits: [...edits, ...instead.filter((one) => one.link === link).map(({ end }) => ({ start: end, end, text: '?.id' }))],
			said: `${link} is an id in fields: joined, it is ${link}: { fields: ${JSON.stringify(fields)} }`
		}));
};

/** A link named with or without its `_id`: by its other name where a read asks it, and where a row is read by it. */
const linkNamed = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const name = /^(?:'(\w+)' is no (?:field|relation) of |The rows of this read do not have '(\w+)')/
		.exec(message)
		?.slice(1)
		.find((one) => one !== undefined);
	if (name === undefined) return [];
	const other = name.endsWith('_id') ? name.slice(0, -'_id'.length) : `${name}_id`,
		said = `'${name}' is ${other}`,
		asked = [
			...fieldLists(sf).map((list) => elementNamed(list, name)),
			propertiesAt(sf, pos).at(-1)?.name
		].find((one) => one?.getStart(sf) === pos);
	if (asked !== undefined) return [{ at: pos, edits: [{ start: pos, end: asked.getEnd(), text: quoted(other) }], said }];
	const edits: Edit[] = [];
	everyNode(sf, (node) => {
		if (isPropertyAccessExpression(node) && node.name.text === name && node.name.getStart(sf) === pos)
			edits.push({ start: pos, end: node.name.getEnd(), text: other });
	});
	return edits.map((edit) => ({ at: pos, edits: [edit], said }));
};

/**
 * A link grouped by under its name with or without `_id`: by its other name there, and where a total's key is read by it.
 * One whose record this read does not name is grouped by itself: as many groups, each under an id.
 */
const linkGrouped = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
	const [, name, field = ''] = /^'(\w+)(\.\w+)?' is no field of \w+ you may group by/.exec(message) ?? [],
		// (one name alone is complained of where `by` stands)
		asked = groupedBy(sf).find((one) => one.getStart(sf) === pos || one.parent.getStart(sf) === pos);
	if (name === undefined || asked === undefined || stringTextOf(asked) !== name + field) return [];
	const other = name.endsWith('_id') ? name.slice(0, -'_id'.length) : `${name}_id`,
		named = groupedAs(sf, pos, asked, name + field, other + field, `'${name}' is ${other}`);
	return !/^\.(?:\w+_)?(?:name|title|label|number|email)$/.test(field) ? named : [...named, ...[name, other].flatMap((link) => groupedAs(sf, pos, asked, name + field, link, `'${name}${field}' cannot be grouped by: ${link} is, an id`))];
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
			(words.length > 1 && word === words.map((one) => one.slice(0, 1)).join(''))
		);
	}).length;
/** How many models a read under a name of its own is tried as. */
const TRIED = 3;
/** A read under a name of its own that says no model but lists its fields: each model it may mean, the likeliest first. */
const modelMeant = (sf: SourceFile, { pos, message }: Complaint, models: readonly string[]): readonly Mend[] => {
	const own = /says its model: (\w+): \{ model: '<model>'/.exec(message)?.[1],
		read = propertiesAt(sf, pos).at(-1)?.initializer;
	if (own === undefined || read === undefined || !isObjectLiteralExpression(read)) return [];
	const fields = valuesOf(read)?.get('fields'),
		inside = read.getStart(sf) + 1;
	if (fields === undefined || !isArrayLiteralExpression(fields)) return [];
	// (another read of the script may say it: `tx2026` beside `txCount: { model: "transactions" }`)
	const said = new Set<string>();
	everyNode(sf, (node) => {
		if (isPropertyAssignment(node) && propKeyName(node.name) === 'model') said.add(stringTextOf(node.initializer) ?? '');
	});
	return models
		.map((model) => ({ model, words: alike(own, model) * 2 + (said.has(model) ? 1 : 0) }))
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
	const besideId: Edit[] = [];
	everyNode(sf, (node) => {
		if (!isBinaryExpression(node) || ![SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return;
		const own = node.right.getText(sf);
		if (new Set([`${own}?.id`, `${own}.id`]).has(node.left.getText(sf)))
			besideId.push({ start: node.right.getStart(sf), end: node.right.getEnd(), text: given ? "''" : 'null' });
	});
	const end = record === undefined ? undefined : sf.text.indexOf(record, pos) + record.length;
	return [
		...(besideId.length === 0 ? [] : [{ at: pos, edits: besideId, said: 'a joined record always has its id: the record itself is no id' }]),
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
/** A bracket too many, or one left out before the next read of a request. */
const brackets = (sf: SourceFile, { pos, message }: Complaint, all: readonly Complaint[]): readonly Mend[] => {
	if (message.startsWith('Declaration or statement expected')) {
		// (the script ends before its last bracket: the one said to be wrong is what holds the script)
		const last = sf.text.slice(0, pos).trimEnd().length - 1;
		return sf.text.charAt(last) === '}' && sf.text.slice(pos).trim() === '}'
			? [{ at: last, edits: [{ start: last, end: last + 1, text: '' }], said: 'one closing bracket too many at the end: left out' }]
			: [];
	}
	if (message.startsWith("',' expected") && sf.text.charAt(pos) === ':') return listClosed(sf, pos);
	if (message.startsWith("',' expected") && sf.text.charAt(pos) === ')' && /\}\s*$/.test(sf.text.slice(0, pos)))
		return all.some((one) => one.pos !== pos && brackets(sf, one, []).length > 0)
			? []
			: [{ at: pos, edits: [{ start: pos, end: pos, text: '}' }], said: 'a closing bracket is missing at the end of the call: added', moves: true }];
	if (message.startsWith("',' expected"))
		return sf.text.charAt(pos) === '}'
			? [{ at: pos, edits: [{ start: pos, end: pos + 1, text: '' }], said: 'one closing bracket too many: left out' }]
			: [];
	const at = propertiesAt(sf, pos).at(-1),
		read = at?.parent;
	if (at === undefined || read === undefined || !isObjectLiteralExpression(read) || !message.includes('is no relation of')) return [];
	if (!isObjectLiteralExpression(at.initializer) || valuesOf(at.initializer)?.has('model') !== true) return [];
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
const countOfTotal = (sf: SourceFile, { pos, message }: Complaint): readonly Mend[] => {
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
	const [, name = '', of = ''] = /^Property '(total|count)' does not exist on type 'Page<(.*)/s.exec(message) ?? [];
	if (name === '') return [];
	const read = (text: string, said: string): readonly Mend[] => [
		{ at: pos, edits: [{ start: pos, end: pos + name.length, text }], said }
	];
	if (!/^\{[^}]*\bcount\b/.test(of)) return name === 'count' ? read('total', 'a page says how many rows match as total') : [];
	return name === 'total'
		? read('rows.length', 'an aggregate has no total: read as how many groups there are')
		: read('rows.reduce((all, group) => all + group.count, 0)', 'grouped totals have no count of their own: read as the counts of the groups together');
};
/** `rows` asked of what is none of a page: totals without `by` are one row, and what a row joins is a list as it is. */
const rowsOfNoPage = (sf: SourceFile, { pos, message }: Complaint, complaints: readonly Complaint[]): readonly Mend[] => {
	// (a `by` still to go inside its aggregate makes them the rows they are read as)
	const totals =
			/^Property 'rows' does not exist on type '\{ readonly (?:count|sum|avg|min|max)\b/.test(message) &&
			!complaints.some((one) => one.message.includes("'by' goes inside aggregate")),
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
	const name = /^Cannot find name '(\w+)'/.exec(message)?.[1];
	let called = false;
	everyNode(sf, (node) => {
		called ||= isCallExpression(node) && isIdentifier(node.expression) && node.expression.getStart(sf) === pos;
	});
	return name === undefined || !called
		? []
		: [{ at: pos, edits: [{ start: pos, end: pos, text: 'tools.' }], said: `${name} is called as tools.${name}` }];
};

/** The slips among a refused script's complaints: of several readings of one place, the likeliest first. */
export function mendsOf(
	sf: SourceFile,
	complaints: readonly Complaint[],
	models: readonly string[]
): readonly Mend[] {
	const found = complaints.flatMap((one) => [
		...periodCompared(sf, one),
		...endsNamed(sf, one),
		...operatorMeant(sf, one),
		...pageOpened(sf, one),
		...endRead(sf, one),
		...bareTool(sf, one),
		...[ofLedger(sf, one) ?? askedOtherwise(sf, one) ?? sourceFile(sf, one)].filter((mend) => mend !== undefined),
		...rounded(sf, one),
		...counted(sf, one),
		...countOfTotal(sf, one),
		...rowsOfNoPage(sf, one, complaints),
		...keyThroughLink(sf, one),
		...orderedNumbers(sf, one),
		...pageOfRows(sf, one),
		...unitRead(sf, one),
		...idOfRecord(sf, one),
		...brackets(sf, one, complaints),
		...modelMeant(sf, one, models),
		...linkNamed(sf, one),
		...linkGrouped(sf, one),
		...leftOut(sf, one),
		...linkRead(sf, one),
		...noField(sf, one, complaints),
		...nothingThere(sf, one)
	]);
	const taken = new Set<string>();
	return found.filter(({ edits }) => {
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
