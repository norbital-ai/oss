// What a model meant by a tool call's input, read off the JSON Schema it was offered: a model fills a key it has no use
// for as often as it leaves it out, and every tool takes the two alike.
import { Predicate } from 'effect';

type Fields = { readonly [key: PropertyKey]: unknown };
const fields = (value: unknown): Fields => (Predicate.isObject(value) ? value : {});
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** A schema's node, the one its `$ref` names in its place, and the nodes of its `anyOf`. */
type Node = { readonly at: Fields; readonly arms: readonly Node[] };

/** Whether null is a value of the node, as of any JSON: such a key says for itself what is empty. */
const takesNull = ({ at, arms }: Node): boolean =>
	at['type'] === 'null' ||
	(at['type'] === undefined && at['anyOf'] === undefined) ||
	arms.some(takesNull);
const startsAtOne = ({ at, arms }: Node): boolean =>
	at['minimum'] === 1 || at['exclusiveMinimum'] === 0 || arms.some(startsAtOne);
/** Whether the node is a choice of literals, and whether it allows `value`. */
const chooses = ({ at, arms }: Node): boolean =>
	Array.isArray(at['enum']) || (arms.length > 0 && arms.every(chooses));
const allows = (node: Node, value: unknown): boolean =>
	!chooses(node) ||
	list(node.at['enum']).includes(value) ||
	node.arms.some((arm) => allows(arm, value));

/** Whether `value` is how a model leaves the key out. */
const blank = (node: Node, value: unknown): boolean => {
	if (takesNull(node)) return false;
	if (value === false) return node.at['default'] !== true;
	if (value === 0) return startsAtOne(node);
	return value === null || value === '' || (Array.isArray(value) && value.length === 0);
};

/** One form of an object: its keys, and those it must have. */
type Form = { readonly keys: ReadonlyMap<string, Node>; readonly required: readonly unknown[] };
const fits = ({ keys, required }: Form, given: Fields): boolean =>
	required.every((key) => typeof key === 'string' && Object.hasOwn(given, key)) &&
	[...keys].every(
		([key, node]) =>
			!Object.hasOwn(given, key) ||
			allows(node, given[key]) ||
			(!required.includes(key) && blank(node, given[key]))
	);
/** The first form that fits what was `given`, and before it one that fits with none of its required keys empty. */
const meantForm = (forms: readonly Form[], given: Fields): Form | undefined => {
	const [only, ...others] = forms;
	if (others.length === 0) return only;
	const fitting = forms.filter((form) => fits(form, given));
	return (
		fitting.find(({ keys, required }) =>
			[...keys].every(([key, node]) => !required.includes(key) || !blank(node, given[key]))
		) ?? fitting[0]
	);
};

/**
 * Reads an input of a tool offered as `schema` the way its model meant it, before the tool decodes it:
 * - an optional key sent empty (`''`, `[]`, `null`, `false`, and `0` where the least number is 1) is left out, but for
 *   one that takes null, and a `false` where the schema's `default` is `true`;
 * - of several forms it is the one that fits (`meantForm`). A key of another form is left out when it is empty, and
 *   always when a literal picked the form.
 *
 * A required key, and a key no form has, stays as it was sent, for the tool to refuse.
 */
export const model_input = (schema: unknown): ((given: unknown) => unknown) => {
	const defined = fields(fields(schema)['$defs']);
	const read = (value: unknown): Node => {
		const { $ref: ref } = fields(value),
			at = fields(typeof ref === 'string' ? defined[ref.slice('#/$defs/'.length)] : value);
		return { at, arms: list(at['anyOf']).map(read) };
	};
	const formOf = ({ at }: Node): Form => ({
		keys: new Map(Object.entries(fields(at['properties'])).map(([key, node]) => [key, read(node)])),
		required: list(at['required'])
	});
	const meant = (node: Node, given: unknown): unknown => {
		if (takesNull(node)) return given;
		const shapes = [node, ...node.arms];
		if (Array.isArray(given)) {
			const items = shapes.find(({ at }) => at['items'] !== undefined)?.at['items'];
			return items === undefined ? given : given.map((item) => meant(read(items), item));
		}
		if (!Predicate.isObject(given)) return given;
		const forms = shapes.filter(({ at }) => at['properties'] !== undefined).map(formOf),
			form = meantForm(forms, given);
		if (form === undefined) return given;
		const { keys, required } = form,
			picked = [...keys].some(([key, one]) => required.includes(key) && chooses(one));
		return Object.fromEntries(
			Object.entries(given).flatMap(([key, value]) => {
				const own = keys.get(key);
				if (own !== undefined)
					return !required.includes(key) && blank(own, value) ? [] : [[key, meant(own, value)]];
				const other = forms.find((one) => one.keys.has(key))?.keys.get(key);
				return other !== undefined && (picked || blank(other, value)) ? [] : [[key, value]];
			})
		);
	};
	const root = read(schema);
	return (given) => meant(root, given);
};
