// The engine's row test: the store's meaning of a condition (`judge`) over this engine's stored values and the
// invocation's caller, and the date bounds a filter's literals take.
import { DateTime, Result } from 'effect';
import { equal_json } from '@norbital-ai/store/kind';
import type { Authority, Bindings, RowData } from '../contracts.ts';

import { FuselageError } from '../../protocol/errors.ts';
import type { Json } from '../../decl/values.ts';
import {
	judge,
	type Catalog,
	type JudgeEnv,
	type Operand,
	type Pred,
	type Stored,
	type World
} from '@norbital-ai/store';
import { operand_value } from '../access/authority.ts';
import { instantOrder, storedField, storedOrder, storedRange } from '../db/stored.ts';

const invalid = (message: string) => FuselageError.make('invalid', 'decode', message);
const day = (d: string) => new Date(`${d}T00:00:00Z`);
/** The first day of the calendar unit holding `today` (weeks start Monday), moved `shift` units: a filter's literal bound. */
export function startOfDate(
	o: { unit: 'week' | 'month' | 'quarter' | 'year'; shift?: number | undefined },
	today: string
): string {
	const d = day(today),
		n = o.shift ?? 0;
	const [y, m] = [d.getUTCFullYear(), d.getUTCMonth()];
	const out =
		o.unit === 'week'
			? new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000 + n * 7 * 86_400_000)
			: o.unit === 'month'
				? new Date(Date.UTC(y, m + n, 1))
				: o.unit === 'quarter'
					? new Date(Date.UTC(y, m - (m % 3) + 3 * n, 1))
					: new Date(Date.UTC(y + n, 0, 1));
	return out.toISOString().slice(0, 10);
}
/** The instant of 00:00 on `date` in `tz`. */
export function midnight(date: string, tz: string): string {
	return DateTime.formatIso(
		DateTime.makeZonedUnsafe(`${date}T00:00:00`, {
			timeZone: tz,
			adjustForTimeZone: true,
			disambiguation: 'compatible'
		})
	);
}
/** Resolve a tagged dynamic operand once against this invocation's caller authority. */
export function operand(
	o: Operand,
	authority: Authority | null | undefined,
	bindings: Bindings
): Json {
	switch (o._tag) {
		case 'Var': {
			if (authority == null) throw invalid('a requestor variable needs a caller');
			if (o.text === 'today') return bindings.today;
			const resolved = operand_value(o, authority);
			if (Result.isFailure(resolved)) throw resolved.failure;
			return resolved.success;
		}
		case 'Field':
			throw invalid('a field operand has no value of its own');
	}
}

const STORED: Stored = {
	field: storedField,
	order: storedOrder,
	range: storedRange,
	instant: instantOrder,
	equal: equal_json
};
/**
 * One invocation's row test over `cat` at `bindings`: operands resolve against `authority`, the caller. With the rows
 * memory holds (`world`, a build's certificate), it crosses relationships; without, those are the database's to decide.
 */
export const judging = (
	cat: Catalog,
	bindings: Bindings,
	authority?: Authority | null,
	world?: World
): JudgeEnv => ({
	models: cat.models,
	stored: STORED,
	operand: (variable) => operand(variable, authority, bindings),
	now: bindings.now,
	invalid,
	...(world === undefined ? {} : { world })
});
/** Whether `row` of `model` satisfies `p`, where memory decides it (`standing` tells before a row is at hand). */
export function evaluate(env: JudgeEnv, model: string, p: Pred, row: RowData): boolean {
	const verdict = judge(env, model, p, row);
	if (verdict === undefined) throw invalid('this condition is decided by a read, not in memory');
	return verdict;
}
