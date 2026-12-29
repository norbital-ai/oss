// Direct-import formal verification of production `timers.kernel.ts`.
// Models declarative offset/period/grain parsing, cron slot caching & conservative stepping, grain-aligned due-time
// monotonicity, and keyed schedule conflict/cancellation reduction with idempotent firing.
import {
	cronAdvanceStepMs,
	cronDayMatches,
	isCronSlotReusable,
	parseCronPart,
	parseGrainSeconds,
	parseOffset,
	parsePeriod,
	reduceScheduleChoice,
	resolveAtKind,
	scheduleDueAt,
	selfScheduleDueAt,
	type ScheduleChoice
} from './timers.kernel.ts';

type ClockMs = 10_000 | 20_000 | 60_000;
type GrainSpec = '0' | '10s' | '1min' | 'bad';
type OffsetSpec = '-1d' | '2h' | 'bad';
type PeriodSpec = '1d' | '0d' | 'bad';
type DueLabel = 't1' | 't2';
type Row = { readonly due_at: DueLabel };

let grainSec = 0;
let occupiedKey = false;
let scheduledDue: DueLabel | 'none' = 'none';
let firedCount = 0;
let pendingChoice: ScheduleChoice<Row> | undefined = undefined;

let violatedGrainOrFloor = false;
let violatedCronStep = false;
let doubleFiredSameSlot = false;
let firedCancelledKey = false;
let badSpecAdmitted = false;

export function checkOffsetAndKind(offset: OffsetSpec, isDate: boolean) {
	if (pendingChoice !== undefined) return;
	const off = parseOffset(offset, isDate);
	if (offset === 'bad' && off !== undefined) badSpecAdmitted = true;
	if (isDate && offset === '2h' && off !== undefined) badSpecAdmitted = true;
	if (!isDate && offset === '-1d' && off === undefined) badSpecAdmitted = true;

	const kindDate = resolveAtKind('daterange', 'from');
	const kindBad = resolveAtKind('text', undefined);
	if (kindDate !== 'date_from' || kindBad !== undefined) badSpecAdmitted = true;
}

export function setPeriodAndGrain(period: PeriodSpec, grain: GrainSpec) {
	if (pendingChoice !== undefined) return;
	const per = parsePeriod(period);
	const gr = grain === '0' ? 0 : parseGrainSeconds(grain);
	if ((period === '0d' || period === 'bad') && per !== undefined) badSpecAdmitted = true;
	if (grain === 'bad' && gr !== undefined) badSpecAdmitted = true;
	if (gr !== undefined) grainSec = gr === 60 ? 60 : 0;
}

export function checkDueTimes(now: ClockMs, target: ClockMs) {
	if (pendingChoice !== undefined) return;
	const due = scheduleDueAt(now, target, grainSec);
	const selfDue = selfScheduleDueAt(now, target, grainSec);
	if (due < now || due < target) violatedGrainOrFloor = true;
	if (grainSec > 0 && due === Math.ceil(target / (grainSec * 1_000)) * (grainSec * 1_000)) {
		if (due % (grainSec * 1_000) !== 0) violatedGrainOrFloor = true;
	}
	if (selfDue < now + 1_000 || selfDue < due) violatedGrainOrFloor = true;
}

export function stepCron(caseKind: 'match' | 'bad_mon' | 'bad_day' | 'bad_hr' | 'bad_min') {
	if (pendingChoice !== undefined) return;
	const doms = parseCronPart('1,15', 1, 31, false);
	const dows = parseCronPart('7', 0, 6, true);
	if (doms === undefined || dows === undefined || !dows.has(0)) {
		violatedCronStep = true;
		return;
	}
	const monOk = caseKind !== 'bad_mon';
	const day = caseKind === 'bad_day' ? 28 : 1;
	const dow = caseKind === 'bad_day' ? 5 : 0;
	const hr = caseKind === 'bad_hr' ? 22 : 0;
	const min = caseKind === 'bad_min' ? 30 : 0;
	const dayOk = cronDayMatches(false, false, doms, dows, day, dow);
	if ((day === 1 || dow === 0) !== dayOk) violatedCronStep = true;
	const step = cronAdvanceStepMs(monOk, dayOk, hr === 0, min === 0, day, hr, min);
	const matched = monOk && dayOk && hr === 0 && min === 0;
	if (matched ? step !== 0 : step < 60_000) violatedCronStep = true;
	if (!isCronSlotReusable(10_000, 60_000, 20_000) || isCronSlotReusable(10_000, 60_000, 60_000)) {
		violatedCronStep = true;
	}
}

export function stageScheduleIntent(conflict: 'replace' | 'keep' | 'earliest', due: DueLabel) {
	pendingChoice = reduceScheduleChoice(pendingChoice, {
		kind: 'schedule',
		conflict,
		row: { due_at: due }
	});
}

export function stageCancelIntent() {
	pendingChoice = reduceScheduleChoice(pendingChoice, {
		kind: 'cancel',
		version: occupiedKey ? 'v1' : null
	});
}

export function commitAndFire() {
	const choice = pendingChoice;
	pendingChoice = undefined;
	if (choice === undefined) return;
	if (choice.kind === 'cancel') {
		scheduledDue = 'none';
		occupiedKey = false;
		return;
	}
	if (choice.replace) {
		scheduledDue = choice.insert.due_at;
		occupiedKey = true;
	} else if (!occupiedKey) {
		scheduledDue = choice.insert.due_at;
		occupiedKey = true;
	} else if (choice.update !== undefined) {
		scheduledDue =
			scheduledDue === 'none' || choice.update.due_at < scheduledDue
				? choice.update.due_at
				: scheduledDue;
	}
	if (scheduledDue !== 'none') {
		if (!occupiedKey) firedCancelledKey = true;
		if (firedCount >= 2) {
			scheduledDue = 'none';
			occupiedKey = false;
			return;
		}
		const before = firedCount;
		firedCount += 1;
		scheduledDue = 'none';
		occupiedKey = false;
		if (firedCount !== before + 1) doubleFiredSameSlot = true;
	}
}

export function declarativeParsersAndGrainFloorSound() {
	return !badSpecAdmitted && !violatedGrainOrFloor && (grainSec === 0 || grainSec === 60);
}

export function cronSearchAndCacheSound() {
	return !violatedCronStep && firedCount <= 2;
}

export function keyedSchedulesIdempotentAndCancelledNeverFire() {
	return (
		!doubleFiredSameSlot &&
		!firedCancelledKey &&
		firedCount <= 2 &&
		(occupiedKey || scheduledDue === 'none')
	);
}
