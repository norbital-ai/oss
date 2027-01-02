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
const MINUTE_MS = 60_000,
	DAY_MS = 86_400_000;
/** How far ahead a cron is looked for: a 29 February is at most this far, but for the years around 2100. */
const CRON_SEARCH_MS = 4 * 366 * DAY_MS;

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
				hi = stepStr === undefined ? lo : wrap7 ? 7 : max;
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

/**
 * Standard Vixie cron day-of-month / day-of-week matching rule: a day is in both where either part starts with a star
 * (`*`, a step of it too), else in either one.
 */
export function cronDayMatches(
	domStar: boolean,
	dowStar: boolean,
	doms: ReadonlySet<number>,
	dows: ReadonlySet<number>,
	day: number,
	dow: number
): boolean {
	return domStar || dowStar ? doms.has(day) && dows.has(dow) : doms.has(day) || dows.has(dow);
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

/** The five parts of a cron, read. */
type CronParts = Readonly<{
	readonly mins: ReadonlySet<number>;
	readonly hrs: ReadonlySet<number>;
	readonly doms: ReadonlySet<number>;
	readonly mons: ReadonlySet<number>;
	readonly dows: ReadonlySet<number>;
	/** Whether the part starts with a star: an hour that does names an interval, not a time of day. */
	readonly hourStar: boolean;
	readonly domStar: boolean;
	readonly dowStar: boolean;
}>;

/** Reads a cron's five parts (`undefined`: not five, or one is no part of a cron). */
export function parseCronParts(fields: string): CronParts | undefined {
	const [minute, hour, dom, month, dow, ...more] = fields.trim().split(/\s+/);
	if (
		minute === undefined ||
		hour === undefined ||
		dom === undefined ||
		month === undefined ||
		dow === undefined ||
		more.length > 0
	)
		return undefined;
	const mins = parseCronPart(minute, 0, 59, false);
	const hrs = parseCronPart(hour, 0, 23, false);
	const doms = parseCronPart(dom, 1, 31, false);
	const mons = parseCronPart(month, 1, 12, false);
	const dows = parseCronPart(dow, 0, 6, true);
	return mins && hrs && doms && mons && dows
		? {
				mins,
				hrs,
				doms,
				mons,
				dows,
				hourStar: hour.startsWith('*'),
				domStar: dom.startsWith('*'),
				dowStar: dow.startsWith('*')
			}
		: undefined;
}

/**
 * The local times an instant stands for, each a number of ms that reads as that time in UTC. A time the clock skips falls
 * as long after the change as it was to come after it, beside the time the clock then shows. A time it repeats is the
 * first of the two alone, so the second stands for none, except in an `interval`, which would be silent for that long.
 */
function localTimes(
	at: number,
	aheadMs: (at: number) => number,
	interval: boolean
): readonly number[] {
	const ahead = aheadMs(at),
		change = ahead - aheadMs(at - DAY_MS);
	if (change > 0 && aheadMs(at - change) < ahead) return [at + ahead, at + ahead - change];
	if (!interval && change < 0 && aheadMs(at + change) > ahead) return [];
	return [at + ahead];
}

/**
 * The first whole minute after `afterMs` that a cron names in a zone whose clock is `aheadMs(at)` ahead of UTC at the
 * instant `at`; `undefined` for one that names none (`0 0 31 2 *`).
 */
export function nextCronMs(
	cron: CronParts,
	afterMs: number,
	aheadMs: (at: number) => number
): number | undefined {
	let at = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
	const limit = at + CRON_SEARCH_MS;
	while (at <= limit) {
		const steps = localTimes(at, aheadMs, cron.hourStar).map((ms) => {
			const local = new Date(ms);
			const [day, hr, min] = [local.getUTCDate(), local.getUTCHours(), local.getUTCMinutes()];
			const monOk = cron.mons.has(local.getUTCMonth() + 1);
			const dayOk =
				monOk &&
				cronDayMatches(cron.domStar, cron.dowStar, cron.doms, cron.dows, day, local.getUTCDay());
			return cronAdvanceStepMs(monOk, dayOk, cron.hrs.has(hr), cron.mins.has(min), day, hr, min);
		});
		const step = steps.length === 0 ? MINUTE_MS : Math.min(...steps);
		if (step === 0) return at;
		at += step;
	}
	return undefined;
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
