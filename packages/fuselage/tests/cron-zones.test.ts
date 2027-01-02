// A cron in a zone its workspace names runs on the host's clock, which is Effect's `Cron`; one in a zone a record names, on
// the engine's own search. Each cron stands here beside the instants it falls at, worked out from the calendar and the
// zone's rules, and both answer them alike.
import { Cron, Result } from 'effect';
import { expect, it } from 'vitest';
import { parse_cron } from '../src/engine/runs/cron.ts';
import { nextCronSlot } from '../src/engine/runs/timers.ts';

/** A cron, its zone, a moment, and the next instants after it, one after the other. */
type Row = readonly [cron: string, zone: string, after: string, ...due: readonly string[]];

const DAYS: readonly Row[] = [
	// 1 January 2027 is a Friday. A part that starts with a star narrows the other: an odd date that is a Monday
	['0 0 */2 * 1', 'UTC', '2027-01-01T00:00Z', '2027-01-11T00:00Z', '2027-01-25T00:00Z'],
	['0 0 1 * */2', 'UTC', '2027-01-01T00:00Z', '2027-04-01T00:00Z', '2027-05-01T00:00Z'],
	['0 0 */2 * */2', 'UTC', '2027-01-01T00:00Z', '2027-01-03T00:00Z', '2027-01-05T00:00Z'],
	['0 0 */2 * *', 'UTC', '2027-01-30T00:00Z', '2027-01-31T00:00Z', '2027-02-01T00:00Z'],
	['0 0 * * */2', 'UTC', '2027-01-01T00:00Z', '2027-01-02T00:00Z', '2027-01-03T00:00Z'],
	['0 0 */1 * 1', 'UTC', '2027-01-01T00:00Z', '2027-01-04T00:00Z', '2027-01-11T00:00Z'],
	// without a star, either one is enough
	['0 0 13 * 5', 'UTC', '2027-01-08T00:00Z', '2027-01-13T00:00Z', '2027-01-15T00:00Z'],
	['0 0 1-31 * 1', 'UTC', '2027-01-01T00:00Z', '2027-01-02T00:00Z', '2027-01-03T00:00Z']
];
const SKIPPED: readonly Row[] = [
	// Santiago's midnight of 5 September 2027 is one o'clock
	['0 0 * * *', 'America/Santiago', '2027-09-04T12:00Z', '2027-09-05T04:00Z', '2027-09-06T03:00Z'],
	['30 0 * * *', 'America/Santiago', '2027-09-04T12:00Z', '2027-09-05T04:30Z', '2027-09-06T03:30Z'],
	[
		'0 0,1 * * *',
		'America/Santiago',
		'2027-09-04T12:00Z',
		'2027-09-05T04:00Z',
		'2027-09-06T03:00Z'
	],
	// New York's two o'clock of 14 March 2027 is three
	['30 2 * * *', 'America/New_York', '2027-03-13T12:00Z', '2027-03-14T07:30Z', '2027-03-15T06:30Z'],
	[
		'*/30 * * * *',
		'America/New_York',
		'2027-03-14T06:15Z',
		'2027-03-14T06:30Z',
		'2027-03-14T07:00Z',
		'2027-03-14T07:30Z'
	],
	// Lord Howe's two o'clock of 3 October 2027 is half past two
	[
		'15 2 * * *',
		'Australia/Lord_Howe',
		'2027-10-01T20:00Z',
		'2027-10-02T15:45Z',
		'2027-10-03T15:15Z'
	]
];
const REPEATED: readonly Row[] = [
	['30 1 * * *', 'America/New_York', '2027-11-06T12:00Z', '2027-11-07T05:30Z', '2027-11-08T06:30Z'],
	[
		'0 1,2 * * *',
		'America/New_York',
		'2027-11-06T12:00Z',
		'2027-11-07T05:00Z',
		'2027-11-07T07:00Z'
	],
	[
		'*/15 1 * * *',
		'America/New_York',
		'2027-11-07T05:30Z',
		'2027-11-07T05:45Z',
		'2027-11-08T06:00Z'
	],
	// asked in the hour's second pass
	['45 1 * * *', 'America/New_York', '2027-11-07T06:10Z', '2027-11-08T06:45Z'],
	[
		'30 23 * * *',
		'America/Santiago',
		'2027-04-03T12:00Z',
		'2027-04-04T02:30Z',
		'2027-04-05T03:30Z'
	],
	[
		'45 1 * * *',
		'Australia/Lord_Howe',
		'2027-04-03T00:00Z',
		'2027-04-03T14:45Z',
		'2027-04-04T15:15Z'
	]
];

const INTERVALS: readonly Row[] = [
	[
		'*/15 * * * *',
		'America/New_York',
		'2027-11-07T05:30Z',
		'2027-11-07T05:45Z',
		'2027-11-07T06:00Z',
		'2027-11-07T06:15Z'
	],
	[
		'0 * * * *',
		'America/New_York',
		'2027-11-07T04:30Z',
		'2027-11-07T05:00Z',
		'2027-11-07T06:00Z',
		'2027-11-07T07:00Z'
	],
	[
		'30 * * * *',
		'Australia/Lord_Howe',
		'2027-04-03T14:00Z',
		'2027-04-03T14:30Z',
		'2027-04-03T15:00Z',
		'2027-04-03T16:00Z'
	],
	['0 */2 * * *', 'America/New_York', '2027-03-14T05:00Z', '2027-03-14T07:00Z', '2027-03-14T08:00Z']
];

/** The instants that follow `after`, as many as the row names. */
const falls = (next: (after: number) => number, [, , after, ...due]: Row): readonly string[] => {
	let at = Date.parse(after);
	return due.map(() => {
		at = next(at);
		return new Date(at).toISOString().replace(':00.000Z', 'Z');
	});
};
it.each([
	['a date or a weekday that starts with a star narrows the other', DAYS],
	[
		'a local time the clock skips runs once, as long after the change as it was to come after it',
		SKIPPED
	],
	['a local time the clock repeats runs once, at its first', REPEATED],
	['an interval, an hour that starts with a star, goes on through either change', INTERVALS]
])('%s', (_name, rows) => {
	for (const row of rows) {
		const [cron, zone, , ...due] = row;
		const host = Result.getOrThrow(parse_cron(cron, zone));
		expect(
			falls((after) => Cron.next(host, after).getTime(), row),
			`${cron} ${zone}, the workspace's zone`
		).toEqual(due);
		expect(
			falls((after) => Date.parse(nextCronSlot(cron, zone, after) ?? ''), row),
			`${cron} ${zone}, a record's zone`
		).toEqual(due);
	}
});

it('a date that never comes has no next instant', () => {
	expect(nextCronSlot('0 0 31 2 *', 'UTC', Date.parse('2027-01-01T00:00Z'))).toBeNull();
});
