// Pure zero-dependency declarative `fus_timer` parsing, cron stepping, grain scheduling, and keyed schedule conflict kernel
// (`timers.ts`, `time.ts`, `schedules.ts`, and `timers.verify.tla.ts`).

export type AtKind = 'date' | 'instant' | 'date_from' | 'date_to' | 'instant_start' | 'instant_end';

export type CompiledOffset = Readonly<{
	readonly raw: string;
	readonly pgInterval: string;
}>;

export type CompiledPeriod = Readonly<{
	readonly raw: string;
	readonly count: number;
	readonly unit: 'd' | 'w' | 'mo' | 'y';
	readonly pgInterval: string;
}>;

export type ScheduleChoice<R> =
	| { readonly kind: 'cancel'; readonly version: string | null }
	| {
			readonly kind: 'schedule';
			readonly insert: R;
			readonly update?: R | undefined;
			readonly replace: boolean;
			readonly version?: string | undefined;
	  };

export type ScheduleIntentStep<R> =
	| { readonly kind: 'cancel'; readonly version: string | null }
	| {
			readonly kind: 'schedule';
			readonly conflict: 'replace' | 'keep' | 'earliest';
			readonly row: R;
	  };

const DATE_OFFSET_RE = /^(-?\d+)(d|w|mo|y)$/;
const INSTANT_OFFSET_RE = /^(-?\d+)(s|min|h|d)$/;
const PERIOD_RE = /^([1-9]\d{0,2})(d|w|mo|y)$/;
const GRAIN_RE = /^([1-9]\d{0,2})(s|min|h)$/;
const EXACT_FLOOR_MS = 1_000;

const PG_UNIT: Readonly<Record<string, string>> = {
	s: 'seconds',
	min: 'minutes',
	h: 'hours',
	d: 'days',
	w: 'weeks',
	mo: 'months',
	y: 'years'
};

/** Parses a date (`d|w|mo|y`) or instant (`s|min|h|d`) trigger offset into its PostgreSQL interval spelling. */
export function parseOffset(raw: string, isDate: boolean): CompiledOffset | undefined {
	const match = (isDate ? DATE_OFFSET_RE : INSTANT_OFFSET_RE).exec(raw);
	if (match === null) return undefined;
	const amount = match[1];
	const unit = match[2];
	const pgUnit = unit === undefined ? undefined : PG_UNIT[unit];
	if (amount === undefined || pgUnit === undefined) return undefined;
	return { raw, pgInterval: `${amount} ${pgUnit}` };
}

/** Parses a bounded recurring `every` period (`1..999` + `d|w|mo|y`). */
export function parsePeriod(raw: string): CompiledPeriod | undefined {
	const match = PERIOD_RE.exec(raw);
	if (match === null) return undefined;
	const count = Number(match[1]);
	const unit = match[2];
	if (unit !== 'd' && unit !== 'w' && unit !== 'mo' && unit !== 'y') return undefined;
	const pgUnit = PG_UNIT[unit];
	if (pgUnit === undefined) return undefined;
	return { raw, count, unit, pgInterval: `${count} ${pgUnit}` };
}

/** Parses a trigger `grain` (`1..999` + `s|min|h`) into positive integer seconds. */
export function parseGrainSeconds(raw: string): number | undefined {
	const match = GRAIN_RE.exec(raw);
	if (match === null) return undefined;
	const n = Number(match[1]);
	const unit = match[2];
	if (unit === 's') return n;
	if (unit === 'min') return n * 60;
	if (unit === 'h') return n * 3600;
	return undefined;
}

/** Resolves a field's PostgreSQL type and optional range bound (`from`/`to`/`start`/`end`) to an `AtKind`. */
export function resolveAtKind(pgType: string, bound: string | undefined): AtKind | undefined {
	if (bound === undefined) {
		if (pgType === 'date') return 'date';
		if (pgType === 'timestamptz') return 'instant';
		return undefined;
	}
	if (pgType === 'daterange') {
		if (bound === 'from') return 'date_from';
		if (bound === 'to') return 'date_to';
	}
	if (pgType === 'tstzrange') {
		if (bound === 'start') return 'instant_start';
		if (bound === 'end') return 'instant_end';
	}
	return undefined;
}

/** Parses one 5-field cron component (`*`, `a-b`, `x/step`, comma list) with Sunday `7 -> 0` wrap when enabled. */
export function parseCronPart(
	part: string,
	min: number,
	max: number,
	wrap7: boolean
): ReadonlySet<number> | undefined {
	const out = new Set<number>();
	for (const seg of part.split(',')) {
		const [rangeStr, stepStr] = seg.split('/');
		const step = stepStr === undefined ? 1 : Number(stepStr);
		if (!Number.isInteger(step) || step < 1 || rangeStr === undefined) return undefined;
		let lo = min;
		let hi = max;
		if (rangeStr !== '*') {
			const dash = rangeStr.indexOf('-');
			if (dash < 0) {
				lo = Number(rangeStr);
				hi = stepStr === undefined ? lo : max;
			} else {
				lo = Number(rangeStr.slice(0, dash));
				hi = Number(rangeStr.slice(dash + 1));
			}
		}
		if (
			!Number.isInteger(lo) ||
			!Number.isInteger(hi) ||
			lo < min ||
			hi > (wrap7 ? 7 : max) ||
			lo > hi
		) {
			return undefined;
		}
		for (let v = lo; v <= hi; v += step) out.add(wrap7 && v === 7 ? 0 : v);
	}
	return out.size > 0 ? out : undefined;
}

/** Whether a cached next cron slot computed at `knownFrom` still stands strictly after `afterMs`. */
export function isCronSlotReusable(
	knownFrom: number,
	knownSlotMs: number,
	afterMs: number
): boolean {
	return knownFrom <= afterMs && afterMs < knownSlotMs;
}

/** Standard Vixie cron day-of-month / day-of-week matching rule (OR when both are constrained, AND otherwise). */
export function cronDayMatches(
	domWild: boolean,
	dowWild: boolean,
	doms: ReadonlySet<number>,
	dows: ReadonlySet<number>,
	day: number,
	dow: number
): boolean {
	if (domWild && dowWild) return true;
	if (domWild) return dows.has(dow);
	if (dowWild) return doms.has(day);
	return doms.has(day) || dows.has(dow);
}

/** Conservative positive forward step (in ms) for cron search that never skips across a DST boundary or matching minute. */
export function cronAdvanceStepMs(
	monOk: boolean,
	dayOk: boolean,
	hrOk: boolean,
	minOk: boolean,
	day: number,
	hr: number,
	min: number
): number {
	if (!monOk) {
		return day < 27 ? (27 - day) * 86_400_000 : hr < 21 ? (21 - hr) * 3_600_000 : 60_000;
	}
	if (!dayOk) {
		return hr < 21 ? (21 - hr) * 3_600_000 : 60_000;
	}
	if (!hrOk) {
		return min < 25 ? (25 - min) * 60_000 : 60_000;
	}
	return minOk ? 0 : 60_000;
}

/** Schedule due timestamp: rounded up to `grainSeconds` (or 1s resolution when `0`), clamped at `>= nowMs`. */
export function scheduleDueAt(nowMs: number, atMs: number, grainSeconds: number = 0): number {
	const step = grainSeconds > 0 ? grainSeconds * 1_000 : 1_000;
	const target = Math.ceil(atMs / step) * step;
	return Math.max(target, nowMs);
}

/** Self-continuation schedule floor (`>= max(scheduleDueAt(...), nowMs + 1000)`) preventing synchronous spin loops. */
export function selfScheduleDueAt(nowMs: number, atMs: number, grainSeconds: number = 0): number {
	return Math.max(scheduleDueAt(nowMs, atMs, grainSeconds), nowMs + EXACT_FLOOR_MS);
}

/**
 * Reduces staged keyed schedule/cancel intents against both empty and occupied initial DB key states:
 * - `cancel` clears pending work and records the observed version guard.
 * - `replace` overrides both empty and occupied keys (keeping observed cancel version when replacing a cancel).
 * - `keep` populates only an empty key without replacing an existing row.
 * - `earliest` keeps the earliest `due_at` independently for both empty (`insert`) and occupied (`update`) outcomes.
 */
export function reduceScheduleChoice<R extends { readonly due_at: string }>(
	prev: ScheduleChoice<R> | undefined,
	incoming: ScheduleIntentStep<R>
): ScheduleChoice<R> {
	if (incoming.kind === 'cancel') {
		return { kind: 'cancel', version: incoming.version };
	}
	const { conflict, row } = incoming;
	if (conflict === 'replace') {
		return { kind: 'schedule', insert: row, update: row, replace: true };
	}
	if (prev !== undefined && prev.kind === 'cancel' && prev.version !== null) {
		return { kind: 'schedule', insert: row, update: row, replace: true, version: prev.version };
	}
	if (prev === undefined || prev.kind === 'cancel') {
		return {
			kind: 'schedule',
			insert: row,
			...(conflict === 'keep' ? {} : { update: row }),
			replace: false
		};
	}
	if (conflict === 'earliest') {
		const nextInsert = row.due_at < prev.insert.due_at ? row : prev.insert;
		const nextUpdate =
			prev.update === undefined || row.due_at < prev.update.due_at ? row : prev.update;
		return { ...prev, insert: nextInsert, update: nextUpdate };
	}
	return prev;
}
