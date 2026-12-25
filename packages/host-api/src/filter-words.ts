// The words other query languages hold a field by, as a filter here says them: `$gte`, `ge`, `isNull`, `AND`. The check
// of a script and the read of a request the script put together as it ran go by the same list.

const WORDS: ReadonlyMap<string, string> = new Map([
	...[
		'and',
		'or',
		'not',
		'eq',
		'ne',
		'lt',
		'lte',
		'gt',
		'gte',
		'in',
		'like',
		'has',
		'is_null',
		'not_in',
		'overlaps',
		'contained_by',
		'starts_within',
		'ends_within',
		'older_than'
	].map((word) => [word.replaceAll('_', ''), word] as const),
	...Object.entries({
		equal: 'eq',
		equals: 'eq',
		neq: 'ne',
		noteq: 'ne',
		notequal: 'ne',
		notequals: 'ne',
		le: 'lte',
		lessthan: 'lt',
		lessthanorequal: 'lte',
		lessthanorequalto: 'lte',
		ge: 'gte',
		greaterthan: 'gt',
		greaterthanorequal: 'gte',
		greaterthanorequalto: 'gte',
		anyof: 'in',
		oneof: 'in',
		nin: 'not_in',
		noneof: 'not_in',
		ilike: 'like'
	})
]);
/** `key` without what its language adds to it: `$gte`, `isNull` and `is_null` are `gte` and `isnull`. */
export const plainWord = (key: string): string =>
	key.replace(/^\$/, '').replaceAll('_', '').toLowerCase();
/** The word of a filter here that `key` says, where it says one: its own, for one written as it is. */
export const filterWord = (key: string): string | undefined => WORDS.get(plainWord(key));
/** Whether `key` says that a field is not empty: `is_not_null`, `notNull`, `exists`. */
export const saysFilled = (key: string): boolean =>
	['isnotnull', 'notnull', 'exists', 'isnotempty'].includes(plainWord(key));
