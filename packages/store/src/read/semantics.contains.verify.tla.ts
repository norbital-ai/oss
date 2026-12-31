// Direct-import formal verification of production `semantics.kernel.ts` `contains` (jsonb `@>`).
// Proves containment is an order below the top level (every value holds itself; what holds a holder holds what it
// holds), grows with the holder, and that only a top-level list holds a bare scalar, a null among them (PostgreSQL:
// `'[1, null]'::jsonb @> 'null'::jsonb`). Bounds: thirteen values, three deep.
import { contains } from './semantics.kernel.ts';
import type { Json } from '../values-pure.ts';

type Doc =
	| 'null'
	| 'one'
	| 'x'
	| 'none'
	| 'list_one'
	| 'list_one_x'
	| 'list_one_null'
	| 'list_of_list'
	| 'list_of_object'
	| 'empty'
	| 'k_one'
	| 'k_one_j_list'
	| 'k_list';

let left: Doc = 'null';
let right: Doc = 'null';

export function hold(a: Doc, b: Doc) {
	left = a;
	right = b;
}

const DOCS: { readonly [D in Doc]: Json } = {
	null: null,
	one: 1,
	x: 'x',
	none: [],
	list_one: [1],
	list_one_x: [1, 'x'],
	list_one_null: [1, null],
	list_of_list: [[1]],
	list_of_object: [{ k: 1 }],
	empty: {},
	k_one: { k: 1 },
	k_one_j_list: { k: 1, j: [1] },
	k_list: { k: [1, 'x'] }
};
const ALL: readonly Json[] = Object.values(DOCS);
const isList = (value: Json): value is readonly Json[] => Array.isArray(value);

/** Below the top level containment is an order: reflexive and transitive. */
export function containmentIsAnOrder() {
	const a = DOCS[left],
		b = DOCS[right];
	return contains(a, a) && ALL.every((c) => !(contains(a, b) && contains(b, c)) || contains(a, c));
}

/** A holder that gains an element or a key still holds what it held. */
export function aLargerHolderHoldsNoLess() {
	const a = DOCS[left],
		b = DOCS[right];
	if (!contains(a, b)) return true;
	if (isList(a)) return contains([...a, 'new'], b);
	return typeof a !== 'object' || a === null || contains({ ...a, new: 1 }, b);
}

/** Only a top-level list holds a bare scalar, and a column that is null holds nothing. */
export function aBareScalarIsHeldOnlyAtTheTop() {
	const a = DOCS[left],
		b = DOCS[right];
	if (contains(null, b, true) || contains(undefined, b)) return false;
	if (!isList(a) || (b !== null && typeof b !== 'number' && typeof b !== 'string')) return true;
	return contains(a, b, true) === a.includes(b) && !contains(a, b);
}
