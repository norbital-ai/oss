// Direct-import formal verification of production `timers.kernel.ts` on when a cron falls next.
// The search `timers.ts` runs is asked itself, with the clock of a zone written out here. Each cron stands beside the
// instant it falls at, worked out from the calendar: a month end, a leap day, a weekday, a clock that is put forward or
// back, and a local time such a clock skips or repeats.
// Proves as well, at every kind of moment: a leap never passes the next month, day or hour it looks for, not even when the
// clock is put forward an hour on the way, and always keeps to whole minutes.
import { cronAdvanceStepMs, nextCronMs, parseCronParts } from './timers.kernel.ts';

type Zone = 'UTC' | 'New York' | 'Kathmandu' | 'Lord Howe' | 'Santiago';
type Case =
	| 'minutes and hours'
	| 'weekdays'
	| 'dates or weekdays'
	| 'dates and weekdays'
	| 'month ends'
	| 'the end of February'
	| 'a leap day'
	| 'the next year'
	| 'a month further on'
	| 'the clock put forward'
	| 'the clock put back'
	| 'a clock off the whole hour'
	| 'a clock put forward by half an hour'
	| 'no such cron'
	| 'a time the clock skips'
	| 'a time the clock repeats'
	| 'an interval through a change';
type Slot = readonly [cron: string, zone: Zone, after: string, next: string];

/** `host-api/tests/cron.test.ts` reads the same table with the parser the hosts' clocks run on. */
export const SLOTS: Readonly<Record<Case, readonly Slot[]>> = {
	'minutes and hours': [
		['*/15 * * * *', 'UTC', '2027-01-01T00:00:00.000Z', '2027-01-01T00:15:00.000Z'],
		['*/15 * * * *', 'UTC', '2027-01-01T00:59:59.999Z', '2027-01-01T01:00:00.000Z'],
		['*/15 * * * *', 'UTC', '2026-12-31T23:45:00.000Z', '2027-01-01T00:00:00.000Z'],
		['30 9 * * *', 'UTC', '2027-01-01T09:29:59.000Z', '2027-01-01T09:30:00.000Z'],
		['30 9 * * *', 'UTC', '2027-01-01T09:30:00.000Z', '2027-01-02T09:30:00.000Z'],
		['5,35 8-10/2 * * *', 'UTC', '2027-01-01T08:35:00.000Z', '2027-01-01T10:05:00.000Z'],
		['59 23 * * *', 'UTC', '2027-01-01T21:30:00.000Z', '2027-01-01T23:59:00.000Z']
	],
	weekdays: [
		// 1 January 2027 is a Friday
		['0 9-17 * * 1-5', 'UTC', '2027-01-01T17:00:00.000Z', '2027-01-04T09:00:00.000Z'],
		['0 0 * * 7', 'UTC', '2027-01-01T00:00:00.000Z', '2027-01-03T00:00:00.000Z'],
		['0 0 * * 5', 'UTC', '2027-01-01T00:00:00.000Z', '2027-01-08T00:00:00.000Z']
	],
	'dates or weekdays': [
		['0 0 13 * 5', 'UTC', '2027-01-08T00:00:00.000Z', '2027-01-13T00:00:00.000Z'],
		['0 0 13 * 5', 'UTC', '2027-01-13T00:00:00.000Z', '2027-01-15T00:00:00.000Z'],
		['0 12 1,15 * *', 'UTC', '2027-01-12T12:00:00.000Z', '2027-01-15T12:00:00.000Z']
	],
	'dates and weekdays': [
		// a part that starts with a star narrows the other: an odd date that is a Monday, a first that is an even weekday
		['0 0 */2 * 1', 'UTC', '2027-01-01T00:00:00.000Z', '2027-01-11T00:00:00.000Z'],
		['0 0 */2 * 1', 'UTC', '2027-01-11T00:00:00.000Z', '2027-01-25T00:00:00.000Z'],
		['0 0 1 * */2', 'UTC', '2027-01-01T00:00:00.000Z', '2027-04-01T00:00:00.000Z'],
		['0 0 */2 * */2', 'UTC', '2027-01-03T00:00:00.000Z', '2027-01-05T00:00:00.000Z'],
		['0 0 */2 * *', 'UTC', '2027-01-31T00:00:00.000Z', '2027-02-01T00:00:00.000Z'],
		['0 0 * * */2', 'UTC', '2027-01-01T00:00:00.000Z', '2027-01-02T00:00:00.000Z'],
		// every date, but by no star: either one is enough
		['0 0 1-31 * 1', 'UTC', '2027-01-01T00:00:00.000Z', '2027-01-02T00:00:00.000Z']
	],
	'month ends': [
		['0 0 31 * *', 'UTC', '2027-04-30T12:00:00.000Z', '2027-05-31T00:00:00.000Z'],
		['30 23 30 4 *', 'UTC', '2027-04-27T22:00:00.000Z', '2027-04-30T23:30:00.000Z'],
		['0 0 1 * *', 'UTC', '2027-12-31T23:59:00.000Z', '2028-01-01T00:00:00.000Z']
	],
	'the end of February': [
		['0 0 1 3 *', 'UTC', '2027-02-26T12:00:00.000Z', '2027-03-01T00:00:00.000Z'],
		['0 0 1 3 *', 'UTC', '2028-02-28T20:59:00.000Z', '2028-03-01T00:00:00.000Z'],
		['59 23 28 2 *', 'UTC', '2027-02-28T23:58:00.000Z', '2027-02-28T23:59:00.000Z']
	],
	'a leap day': [['0 0 29 2 *', 'UTC', '2028-02-20T00:00:00.000Z', '2028-02-29T00:00:00.000Z']],
	'the next year': [['0 0 1 1 *', 'UTC', '2027-12-30T20:00:00.000Z', '2028-01-01T00:00:00.000Z']],
	'a month further on': [
		['0 0 * 6 0', 'UTC', '2027-04-29T00:00:00.000Z', '2027-06-06T00:00:00.000Z']
	],
	'the clock put forward': [
		// nine in the morning stays nine in the morning
		['0 9 * * *', 'New York', '2027-03-13T14:00:00.000Z', '2027-03-14T13:00:00.000Z'],
		['0 3 * * *', 'New York', '2027-03-14T05:00:00.000Z', '2027-03-14T07:00:00.000Z'],
		['0 0 15 3 *', 'New York', '2027-03-14T04:30:00.000Z', '2027-03-15T04:00:00.000Z'],
		['0 0 1 4 *', 'New York', '2027-03-01T05:00:00.000Z', '2027-04-01T04:00:00.000Z']
	],
	'the clock put back': [
		['0 9 * * *', 'New York', '2027-11-06T13:00:00.000Z', '2027-11-07T14:00:00.000Z'],
		['0 0 * 11 0', 'New York', '2027-11-01T04:00:00.000Z', '2027-11-07T04:00:00.000Z'],
		['0 0 8 11 *', 'New York', '2027-11-07T03:00:00.000Z', '2027-11-08T05:00:00.000Z']
	],
	'a clock off the whole hour': [
		['0 0 1 * *', 'Kathmandu', '2027-01-30T00:00:00.000Z', '2027-01-31T18:15:00.000Z'],
		['0 8 * * *', 'Kathmandu', '2027-01-01T02:14:00.000Z', '2027-01-01T02:15:00.000Z']
	],
	'a clock put forward by half an hour': [
		['0 6 * * *', 'Lord Howe', '2027-04-02T19:00:00.000Z', '2027-04-03T19:30:00.000Z'],
		['0 6 * * *', 'Lord Howe', '2027-10-01T19:30:00.000Z', '2027-10-02T19:00:00.000Z']
	],
	'no such cron': [
		['0 0 * *', 'UTC', '2027-01-01T00:00:00.000Z', 'refused'],
		['0 0 * * * *', 'UTC', '2027-01-01T00:00:00.000Z', 'refused'],
		['0 24 * * *', 'UTC', '2027-01-01T00:00:00.000Z', 'refused']
	],
	// once, as long after the change as it was to come after it
	'a time the clock skips': [
		// midnight of 5 September is one o'clock in Santiago
		['0 0 * * *', 'Santiago', '2027-09-04T12:00:00.000Z', '2027-09-05T04:00:00.000Z'],
		['0 0 * * *', 'Santiago', '2027-09-05T04:00:00.000Z', '2027-09-06T03:00:00.000Z'],
		['59 0 * * *', 'Santiago', '2027-09-05T04:00:00.000Z', '2027-09-05T04:59:00.000Z'],
		// one o'clock is the midnight that was skipped: the two are one run
		['0 0,1 * * *', 'Santiago', '2027-09-05T03:59:00.000Z', '2027-09-05T04:00:00.000Z'],
		['0 0,1 * * *', 'Santiago', '2027-09-05T04:00:00.000Z', '2027-09-06T03:00:00.000Z'],
		['0 0 5 9 *', 'Santiago', '2027-06-01T00:00:00.000Z', '2027-09-05T04:00:00.000Z'],
		['0 0 * * 0', 'Santiago', '2027-09-01T00:00:00.000Z', '2027-09-05T04:00:00.000Z'],
		['15,45 2 * * *', 'New York', '2027-03-13T12:00:00.000Z', '2027-03-14T07:15:00.000Z'],
		['15,45 2 * * *', 'New York', '2027-03-14T07:15:00.000Z', '2027-03-14T07:45:00.000Z'],
		['15,45 2 * * *', 'New York', '2027-03-14T07:45:00.000Z', '2027-03-15T06:15:00.000Z'],
		['15 2 * * *', 'Lord Howe', '2027-10-01T20:00:00.000Z', '2027-10-02T15:45:00.000Z'],
		['15 2 * * *', 'Lord Howe', '2027-10-02T15:45:00.000Z', '2027-10-03T15:15:00.000Z']
	],
	// once, at its first
	'a time the clock repeats': [
		['30 1 * * *', 'New York', '2027-11-07T04:00:00.000Z', '2027-11-07T05:30:00.000Z'],
		['30 1 * * *', 'New York', '2027-11-07T05:30:00.000Z', '2027-11-08T06:30:00.000Z'],
		['45 1 * * *', 'New York', '2027-11-07T06:10:00.000Z', '2027-11-08T06:45:00.000Z'],
		['0 1,2 * * *', 'New York', '2027-11-07T05:00:00.000Z', '2027-11-07T07:00:00.000Z'],
		// its hours are named, every one of them: each time once
		['*/15 1 * * *', 'New York', '2027-11-07T05:45:00.000Z', '2027-11-08T06:00:00.000Z'],
		['*/15 0-23 * * *', 'New York', '2027-11-07T05:45:00.000Z', '2027-11-07T07:00:00.000Z'],
		['30 23 * * *', 'Santiago', '2027-04-03T12:00:00.000Z', '2027-04-04T02:30:00.000Z'],
		['30 23 * * *', 'Santiago', '2027-04-04T02:30:00.000Z', '2027-04-05T03:30:00.000Z'],
		['45 1 * * *', 'Lord Howe', '2027-04-03T00:00:00.000Z', '2027-04-03T14:45:00.000Z'],
		['45 1 * * *', 'Lord Howe', '2027-04-03T14:45:00.000Z', '2027-04-04T15:15:00.000Z']
	],
	// an hour that starts with a star names an interval, which goes on through the hour the clock repeats or skips
	'an interval through a change': [
		['*/15 * * * *', 'New York', '2027-11-07T05:45:00.000Z', '2027-11-07T06:00:00.000Z'],
		['*/15 * * * *', 'New York', '2027-11-07T06:45:00.000Z', '2027-11-07T07:00:00.000Z'],
		['0 * * * *', 'New York', '2027-11-07T05:00:00.000Z', '2027-11-07T06:00:00.000Z'],
		['0 * * * *', 'New York', '2027-11-07T06:00:00.000Z', '2027-11-07T07:00:00.000Z'],
		['*/15 * * * *', 'New York', '2027-03-14T06:45:00.000Z', '2027-03-14T07:00:00.000Z'],
		// two o'clock is skipped: an interval of two hours falls at three, then at four
		['0 */2 * * *', 'New York', '2027-03-14T05:00:00.000Z', '2027-03-14T07:00:00.000Z'],
		['0 */2 * * *', 'New York', '2027-03-14T07:00:00.000Z', '2027-03-14T08:00:00.000Z'],
		// Lord Howe's clock shows half past one twice, half an hour apart
		['30 * * * *', 'Lord Howe', '2027-04-03T14:30:00.000Z', '2027-04-03T15:00:00.000Z'],
		['30 * * * *', 'Lord Howe', '2027-04-03T15:00:00.000Z', '2027-04-03T16:00:00.000Z'],
		['0 */23 * * *', 'Santiago', '2027-04-04T02:00:00.000Z', '2027-04-04T03:00:00.000Z'],
		['0 */23 * * *', 'Santiago', '2027-04-04T03:00:00.000Z', '2027-04-04T04:00:00.000Z']
	]
};

const MINUTE = 60_000;
const at = (instant: string): number => Date.parse(instant);
const NEW_YORK_SUMMER = [at('2027-03-14T07:00:00.000Z'), at('2027-11-07T06:00:00.000Z')] as const;
const LORD_HOWE_WINTER = [at('2027-04-03T15:00:00.000Z'), at('2027-10-02T15:30:00.000Z')] as const;
const SANTIAGO_WINTER = [at('2027-04-04T03:00:00.000Z'), at('2027-09-05T04:00:00.000Z')] as const;
/** How far a zone's clock is ahead of UTC, in minutes, in 2027. */
const ahead = (zone: Zone, ms: number): number => {
	if (zone === 'UTC') return 0;
	if (zone === 'Kathmandu') return 345;
	if (zone === 'New York') return ms >= NEW_YORK_SUMMER[0] && ms < NEW_YORK_SUMMER[1] ? -240 : -300;
	if (zone === 'Santiago') return ms >= SANTIAGO_WINTER[0] && ms < SANTIAGO_WINTER[1] ? -240 : -180;
	return ms >= LORD_HOWE_WINTER[0] && ms < LORD_HOWE_WINTER[1] ? 630 : 660;
};

/** The instant the search stops at, or what kept it from one. */
const next = (cron: string, zone: Zone, after: number): string => {
	const parts = parseCronParts(cron);
	if (parts === undefined) return 'refused';
	const due = nextCronMs(parts, after, (ms) => ahead(zone, ms) * MINUTE);
	return due === undefined ? 'never' : new Date(due).toISOString();
};

let asked: Case = 'minutes and hours';
let day: 1 | 26 | 27 | 28 | 31 = 1;
let hour: 0 | 20 | 21 | 23 = 0;

export function ask(next: Case) {
	asked = next;
	day = 1;
	hour = 0;
}
export function standAt(onDay: 1 | 26 | 27 | 28 | 31, atHour: 0 | 20 | 21 | 23) {
	day = onDay;
	hour = atHour;
	asked = 'minutes and hours';
}

export function aCronFallsAtTheNextMinuteItNames() {
	return SLOTS[asked].every(([cron, zone, after, due]) => next(cron, zone, at(after)) === due);
}

/** Minutes of this day left after the one the search is at; an hour less where the clock is put forward on the way. */
const left = (minute: number): number => (23 - hour) * 60 + (59 - minute);
const MINUTES = [0, 24, 25, 59] as const;
/** One minute on is always safe: whatever comes next is looked at. */
const safe = (step: number, within: number): boolean =>
	step === MINUTE || (step > 0 && step % MINUTE === 0 && step / MINUTE <= within);

export function aLeapNeverPassesTheNextMonth() {
	// the shortest month has 28 days
	const days = Math.max(28 - day, 0);
	return MINUTES.every((minute) =>
		[true, false].every((other) =>
			safe(
				cronAdvanceStepMs(false, other, other, other, day, hour, minute),
				days * 24 * 60 + left(minute) - 60
			)
		)
	);
}
export function aLeapNeverPassesTheNextDay() {
	return MINUTES.every((minute) =>
		[true, false].every((other) =>
			safe(cronAdvanceStepMs(true, false, other, other, day, hour, minute), left(minute) - 60)
		)
	);
}
/** No clock is put forward by more than half an hour inside an hour it still has. */
export function aLeapNeverPassesTheNextHour() {
	return MINUTES.every((minute) =>
		[true, false].every((other) =>
			safe(cronAdvanceStepMs(true, true, false, other, day, hour, minute), 59 - minute - 30)
		)
	);
}
/** From its start, most of a month, a day or an hour that cannot match is leapt: a yearly cron is not walked by the minute. */
export function theSearchLeapsWhatCannotMatch() {
	if (hour !== 0) return true;
	const [month, date, clock] = [
		cronAdvanceStepMs(false, false, false, false, day, hour, 0),
		cronAdvanceStepMs(true, false, false, false, day, hour, 0),
		cronAdvanceStepMs(true, true, false, false, day, hour, 0)
	];
	return (
		month >= (day === 1 ? 20 * 24 * 60 : 12 * 60) * MINUTE &&
		date >= 12 * 60 * MINUTE &&
		clock >= 15 * MINUTE
	);
}
/** Only the minute that answers every part ends the search. */
export function theSearchEndsAtItsMinuteAlone() {
	return MINUTES.every(
		(minute) =>
			cronAdvanceStepMs(true, true, true, true, day, hour, minute) === 0 &&
			cronAdvanceStepMs(true, true, true, false, day, hour, minute) === MINUTE
	);
}
