// `@norbital-ai/ui/read`: the read helpers a host or page shares with ui's views. `label_read` reads a record label's
// own-field dependencies; `unref` turns read rows back into foreign-key ids with each target's label in `$refs`
// using lightweight non-CEL label resolution so shell chunks never pull `@marcbachmann/cel-js`.
import type { Row, Values } from '../model/types.js';
import { label_read, lightRowLabel, unrefWith, type Catalog } from '../relations/read-light.js';

export { label_read };

/**
 * Turns nested relation rows read by a list query back into foreign-key ids (and a many-relation's
 * first `MANY_SHOWN` ids unless `all`), recording each target's label in `$refs` without CEL evaluation.
 */
export function unref(
	cat: Catalog,
	of: string,
	refs: readonly string[],
	rows: readonly Row[],
	all?: boolean
): readonly Row[];
export function unref(
	cat: Catalog,
	of: string,
	refs: readonly string[],
	rows: readonly Values[],
	all?: boolean
): readonly Values[];
export function unref(
	cat: Catalog,
	of: string,
	refs: readonly string[],
	rows: readonly Values[],
	all = false
): readonly Values[] {
	return unrefWith(cat, of, refs, rows, lightRowLabel, all);
}
