/// <reference types="node" />
// What a type takes, as one reads it to write a literal of it: `describe_workspace`'s answer for a tool's input.
import {
	NodeBuilderFlags,
	SymbolFlags,
	type Project,
	type Symbol as TsSymbol,
	type Type
} from '@typescript/native/unstable/async';

const LIMIT = { depth: 3, shape: 60, literals: 100, id: 60 } as const;
/** A type whose value may be written out: an id, of the models it may be of, a day, an instant or a time of day. */
const WRITTEN = /^(?:(?:Instance)?Id\b|(?:PlainDate|Instant|PlainTime)$)/;
/** A member no literal sets: `never`, `undefined`, or an `error:` text. */
const UNSET = /^$|^never$|^undefined$|^"error: /;
/** An object of one required key, as `structureOf` writes it: the key, and what it holds. */
const ONE_KEY = /^\{ ([$\w]+): ([^{};]+) \}$/;
/** A shape `structureOf` holds back until its uses are counted. */
const HELD = /\u0001(\d+)\u0001/g;

/**
 * The structure a literal of `root` takes: aliases opened, members of one shape written together, a long
 * shape met twice named once (`A = …`), and a shape inside itself or past `LIMIT.depth` as its keys. What no
 * literal can set (`never`, an `error:` text) is left out.
 */
export const structureOf = async (c: Project['checker'], root: Type): Promise<string> => {
	const shapes: string[] = [];
	// `root` is asked for by an alias of the asker's own, which says nothing
	const text = (type: Type) =>
		c.typeToString(
			type,
			undefined,
			NodeBuilderFlags.NoTruncation | (type.id === root.id ? NodeBuilderFlags.InTypeAlias : 0)
		);
	/** A long shape stands as `\u0001<its index>\u0001` until the whole is written and its uses are counted. */
	const held = (shape: string) => {
		if (shape.length < LIMIT.shape) return shape;
		const at = shapes.indexOf(shape);
		return `\u0001${at < 0 ? shapes.push(shape) - 1 : at}\u0001`;
	};
	const union = (said: readonly string[]): string => {
		const arms = new Set(said.filter((arm) => arm !== 'undefined' && arm !== 'never'));
		if (arms.has('true') && arms.delete('false')) (arms.delete('true'), arms.add('boolean'));
		// an id written out is an id, a day a day: the pattern its text has says nothing more
		if ([...arms].some((arm) => WRITTEN.test(arm))) for (const arm of arms) if (arm.startsWith('`')) arms.delete(arm);
		// arms of one key each (`{ a: X } | { b: X }`) are one arm of either key
		const keyed = Map.groupBy(arms, (arm) => ONE_KEY.exec(arm)?.[2]),
			literals = [...arms].filter((arm) => arm.startsWith('"'));
		// (a long list of values, every time zone, is known by its first ones)
		const values =
			literals.length <= LIMIT.literals
				? literals
				: [...literals.slice(0, 3), `… ${literals.length - 3} more`];
		return [
			...(literals.length === 0 ? [] : [held(values.join(' | '))]),
			...[...keyed].flatMap(([shape, of]) =>
				shape === undefined
					? of.filter((arm) => !arm.startsWith('"'))
					: [held(`{ ${of.map((arm) => ONE_KEY.exec(arm)?.[1]).join(' | ')}: ${shape} }`)]
			)
		].join(' | ');
	};
	// `within`: the unions and lists around a type (`Json` is a list of itself), which open no level of their own
	const open = async (
		type: Type,
		above: readonly number[],
		within: readonly number[] = []
	): Promise<string> => {
		if (within.includes(type.id)) return text(type);
		const inner = (item: Type) => open(item, above, [...within, type.id]);
		const alias = (await type.getAliasSymbol())?.name;
		if (type.isUnionType() && alias === 'Json') return 'Json';
		if (alias === 'Id' || alias === 'InstanceId') {
			// (an id of any of many models is an id)
			const id = await text(type);
			return id.length > LIMIT.id ? alias : id;
		}
		if (type.isUnionType()) return union(await Promise.all((await type.getTypes()).map(inner)));
		if (type.isTypeReference() && ((await c.isArrayType(type)) || (await c.isTupleType(type)))) {
			const of = await Promise.all((await c.getTypeArguments(type)).map(inner));
			if (await c.isTupleType(type)) return `[${of.join(', ')}]`;
			// a held shape is an object or a union; either way it is one item
			return of
				.map((item) =>
					(shapes[Number(item.slice(1, -1))] ?? item).includes('|') ? `(${item})[]` : `${item}[]`
				)
				.join();
		}
		const branded =
			type.isIntersectionType() && !(await type.getTypes()).every((part) => part.isObjectType());
		if (branded || type.isClassOrInterface() || !(type.isObjectType() || type.isIntersectionType()))
			return text(type);
		// one shape at one depth reads the same wherever it stands, unless it stands inside itself
		const at = `${type.id}:${above.length}:${above.includes(type.id)}`,
			known = opened.get(at) ?? members(type, above);
		opened.set(at, known);
		return known;
	};
	const opened = new Map<string, Promise<string>>();
	const members = async (type: Type, above: readonly number[]): Promise<string> => {
		// a brand is no key of a literal
		const properties = (await c.getPropertiesOfType(type)).filter(
			({ name }) => !name.startsWith('__@')
		);
		if (properties.length === 0) return text(type);
		const key = (property: TsSymbol) =>
			`${/^[$\w]+$/.test(property.name) ? property.name : JSON.stringify(property.name)}${property.flags & SymbolFlags.Optional ? '?' : ''}`;
		if (above.includes(type.id) || above.length >= LIMIT.depth)
			return `{ ${properties.length > 6 ? '…' : properties.map(key).join(', ')} }`;
		const said = await Promise.all(
			properties.map(async (property) => {
				const of = await c.getTypeOfSymbol(property);
				return [
					key(property),
					of === undefined ? '' : await open(of, [...above, type.id])
				] as const;
			})
		);
		const written = Map.groupBy(
			said.filter(([, shape]) => !UNSET.test(shape)),
			([, shape]) => shape
		);
		return held(
			`{ ${[...written].map(([shape, of]) => `${of.map(([name]) => name).join(', ')}: ${shape}`).join('; ')} }`
		);
	};
	const whole = await open(root, []),
		uses = new Map<string, number>(),
		names = new Map<string, string>();
	for (const [, at = ''] of [whole, ...shapes].join('').matchAll(HELD))
		uses.set(at, (uses.get(at) ?? 0) + 1);
	const written = (shape: string): string =>
		shape.replace(HELD, (_, at: string) => {
			const of = shapes[Number(at)] ?? '';
			if ((uses.get(at) ?? 0) < 2) return written(of);
			if (!names.has(at)) names.set(at, `T${names.size + 1}`);
			return names.get(at) ?? '';
		});
	const lines = [written(whole)];
	// a definition may name more: each is written as it is met
	for (const [at, name] of names) lines.push(`${name} = ${written(shapes[Number(at)] ?? '')}`);
	return lines.join('\n').replaceAll(/\((T\d+)\)\[\]/g, '$1[]');
};
