// Who may share one answer of a read. A read compiles by asking its reader three things: whether its rows carry their
// translations (`CompileOptions.i18n`), the arms that scope a level of a query (`Scope.rows`), and the value of an
// actor variable (`CompileOptions.resolve`). The rest of its statement is the read and the catalog. So readers told
// alike wherever a read asked compile to one statement with one list of parameters, and one answer serves them all;
// and since the key is what was asked, nothing the read consults is left out of it. (`share.verify.tla.ts`.)
import type { Pred, Var } from '../ir.ts';
import type { Json } from '../values-pure.ts';

/** What a read asked of its reader as it compiled, and what it was told. */
export type Told = {
	/** Whether its rows carry their translations: a print reads none. */
	readonly i18n: boolean;
	/** The arms told for each level of a query asked of; `null`: every row. */
	readonly arms: Map<string, readonly Pred[] | null>;
	/** The value told for each actor variable asked of, by its text. */
	readonly values: Map<string, Json>;
};

/**
 * The clock's variables (`lang/vars.ts`): no reader's. An answer stands for its instant, and who shares it does not
 * move with the day.
 */
const CLOCK: ReadonlySet<string> = new Set(['today', 'now']);

/** A read about to compile for a reader whose rows carry their translations, or do not. */
export const telling = (i18n: boolean): Told => ({ i18n, arms: new Map(), values: new Map() });

/** Keeps the arms a reader gives for a level of a query, and hands them on as the compiler takes them. */
export function toldRows(
	told: Told,
	path: string,
	query: string,
	arms: readonly Pred[] | undefined
): readonly Pred[] | undefined {
	told.arms.set(JSON.stringify([path, query]), arms ?? null);
	return arms;
}

/** Keeps the value a variable resolved to, unless it is the clock's, and hands it on. */
export function toldValue(told: Told, variable: Var, value: Json): Json {
	if (!CLOCK.has(variable.text)) told.values.set(variable.text, value);
	return value;
}

/**
 * The key of everything a read was told, in the order it asked: equal for two readers only where each was told what the
 * other was (a read asks the next thing by what it was told so far, so readers told alike are asked alike).
 */
export const shareKey = (told: Told): string =>
	JSON.stringify([told.i18n, [...told.arms], [...told.values]]);
