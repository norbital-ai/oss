// Record titles from CEL and caller-specified display fields. Each display field is shown per kind (`show`, the
// ui's formatter where one is at hand; else a locale-free default for dates, instants, decimals and relations), empty
// terms are dropped and the rest joined with ' · '. Without a usable label, the record's id is its identifier.
import { UUID_PATTERN, type Value } from './kind.ts';
import { Result, Schema } from 'effect';
import { label_expression } from './label-expression.ts';
export { label_expression, label_text_sql } from './label-expression.ts';

/** The fields a record-label expression reads, or its compilation error. */
export function label_paths(expression: string | undefined): Result.Result<readonly string[], string> {
	if (expression === undefined) return Result.succeed([]);
	const compiled = label_expression(expression);
	return 'error' in compiled ? Result.fail(compiled.error) : Result.succeed(compiled.paths);
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The locale-free text of one value: an instant as `YYYY-MM-DD HH:mm` UTC (a UTC midnight as its day), a decimal as its exact text, a relation as its own `label`; anything structured is no title. */
function text(v: Value | undefined): string | null {
	if (v === null || v === undefined) return null;
	if (typeof v === 'object') {
		const own = members(v)?.['label'];
		return typeof own === 'string' ? text(own) : null;
	}
	const s = String(v).trim();
	if (s === '' || UUID_PATTERN.test(s) || (/^[{[]/.test(s) && isJsonContainer(s))) return null;
	if (INSTANT.test(s)) {
		const iso = new Date(s).toISOString();
		return iso.endsWith('T00:00:00.000Z')
			? iso.slice(0, 10)
			: `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
	}
	return s;
}

const decodeJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

const isJsonContainer = (s: string) => {
	const result = decodeJsonUnknown(s);
	return Result.isSuccess(result) && typeof result.success === 'object';
};

const isList = (v: Value): v is readonly Value[] => Array.isArray(v);
/** A structured value's members: a relation read `with` its target; a scalar, decimal or list has none. */
const members = (v: Value | undefined) =>
	v === null || v === undefined || typeof v !== 'object' || isList(v)
		? undefined
		: v;

/** A dotted path's value: `customer.name` reads a relation read `with` its target. */
const at = (row: Value, path: string): Value | undefined =>
	path.split('.').reduce<Value | undefined>((v, k) => members(v)?.[k], row);

/**
 * A record's title from a CEL expression or caller-selected display fields shown per kind (through `show` when given), empty terms dropped,
 * the rest joined with ` · `; the record's id is the fallback when no usable label is declared.
 * @example
 * label({ name: 'Ann', team: { name: 'Ops' } }, ['name', 'team.name']) // 'Ann · Ops'
 */
export function label(
	row: { readonly [field: string]: Value },
	paths: string | readonly string[],
	show?: (path: string, value: Value) => string
): string | null {
	const fallback = typeof row['id'] === 'string' ? row['id'] : null;
	if (typeof paths === 'string') {
		const compiled = label_expression(paths);
		if ('error' in compiled) return fallback;
		const result = Result.try(() => compiled.evaluate(row));
		if (Result.isFailure(result)) return fallback;
		const value = result.success;
		return typeof value === 'string' ||
			typeof value === 'number' ||
			typeof value === 'boolean' ||
			typeof value === 'bigint'
			? (text(String(value)) ?? fallback)
			: fallback;
	}
	const terms = paths
		.map((p) => {
			const v = at(row, p);
			return text(show === undefined || v === null || v === undefined ? v : show(p, v));
		})
		.filter((t): t is string => t !== null);
	return terms.length === 0 ? fallback : terms.join(' · ');
}
