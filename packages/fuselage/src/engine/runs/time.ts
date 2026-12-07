// The run queue's shared time arithmetic.
import { Array as EffectArray, Result } from 'effect';
import { duration_seconds } from '@norbital-ai/store/vars';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { compile_var, evaluate_var, type ActorVars } from '@norbital-ai/store/vars';

export const BUCKET_MS = 300_000;
const EXACT_FLOOR_MS = 1_000;
export function duration(value: string): Result.Result<number, FuselageError> {
	const seconds = duration_seconds(value, true);
	if (seconds === undefined)
		return Result.fail(FuselageError.make('invalid', 'decode', `'${value}' is not a duration`));
	return Result.succeed(seconds * 1_000);
}
/** Retry backoff scheduling: exact under 5 minutes, 5-minute buckets beyond. */
export const due_at = (now: number, at: number): number =>
	at - now < BUCKET_MS ? at : Math.ceil(at / BUCKET_MS) * BUCKET_MS;
/** Schedule due time: exact (1s resolution, never earlier than `at`) unless `grainSeconds > 0`, which rounds up to the next grain multiple. */
export const schedule_due_at = (
	now: number,
	at: number,
	grainSeconds: number = 0
): number => {
	const target =
		grainSeconds > 0
			? Math.ceil(at / (grainSeconds * 1_000)) * (grainSeconds * 1_000)
			: Math.ceil(at / 1_000) * 1_000;
	return Math.max(target, now);
};
/** Self-continuation floor so rapid self-schedules cannot spin synchronously. */
export const self_schedule_due_at = (
	now: number,
	at: number,
	grainSeconds: number = 0
): number => Math.max(schedule_due_at(now, at, grainSeconds), now + EXACT_FLOOR_MS);
export const iso = (ms: number): string => new Date(ms).toISOString();
/** What an edge evaluates a read's time variables at: its day and instant, and its actor where it is known. */
type VarsAt = {
	readonly today: string;
	readonly now: string;
	readonly actor?: ActorVars;
};
/**
 * A read's time variables at the edge — a `{ var }` CEL expression reading `today` (the workspace-zone date) or `now`
 * (the instant): `{ var: 'today - days(7)' }`, `{ var: 'start_of_month(today)' }` — as the literals they are at `at`.
 */
export function materialize(v: Json, at: VarsAt): Result.Result<Json, FuselageError> {
	if (v === null || typeof v !== 'object') return Result.succeed(v);
	if (EffectArray.isArray<typeof v>(v)) {
		const out: Json[] = [];
		for (const item of v) {
			const next = materialize(item, at);
			if (Result.isFailure(next)) return next;
			out.push(next.success);
		}
		return Result.succeed(out);
	}
	const text = v['var'];
	if (typeof text === 'string' && Object.keys(v).length === 1) {
		const c = compile_var(text);
		if ('error' in c || !c.time) return Result.succeed(v);
		return Result.try({
			try: () => evaluate_var(c, at),
			catch: (cause) =>
				FuselageError.make(
					'invalid',
					'decode',
					`'${text}': ${cause instanceof Error ? cause.message : String(cause)}`
				)
		});
	}
	return materializeEach(v, at);
}
/** `materialize` over an object's members (a `where`). */
export function materializeEach(
	o: { readonly [key: string]: Json },
	at: VarsAt
): Result.Result<{ readonly [key: string]: Json }, FuselageError> {
	const entries: [string, Json][] = [];
	for (const [k, x] of Object.entries(o)) {
		const next = materialize(x, at);
		if (Result.isFailure(next)) return Result.fail(next.failure);
		entries.push([k, next.success]);
	}
	return Result.succeed(Object.fromEntries(entries));
}
