// Direct-import formal verification of production `timers.kernel.ts`, its answers one by one.
// Each spelling a workspace may declare is put to the kernel beside the whole answer written here, so what it must take
// is held as firmly as what it must refuse: an offset, a period, a grain, the bound of a field, a part of a cron, the days
// a cron names, how long a slot worked out once stands, and the moment a schedule falls due.
import {
	cronDayMatches,
	isCronSlotReusable,
	parseCronPart,
	parseGrainSeconds,
	parseOffset,
	parsePeriod,
	resolveAtKind,
	scheduleDueAt,
	selfScheduleDueAt
} from './timers.kernel.ts';

type Answer = readonly [given: string, due: string];
type Question =
	| 'offsets of a date'
	| 'offsets of an instant'
	| 'periods'
	| 'grains'
	| 'bounds of a field'
	| 'parts of a cron'
	| 'weekdays of a cron'
	| 'parts of a cron refused'
	| 'days a cron names'
	| 'how long a slot stands'
	| 'when a schedule falls due'
	| 'when a run that schedules itself falls due';

const text = (value: number | string | undefined): string =>
	value === undefined ? 'refused' : String(value);
const offset = (raw: string, isDate: boolean): string => {
	const parsed = parseOffset(raw, isDate);
	return parsed === undefined ? 'refused' : `${parsed.raw}: ${parsed.pgInterval}`;
};
const period = (raw: string): string => {
	const parsed = parsePeriod(raw);
	return parsed === undefined
		? 'refused'
		: `${parsed.raw}: ${parsed.count} of ${parsed.unit}, ${parsed.pgInterval}`;
};
const values = (set: ReadonlySet<number> | undefined): string =>
	set === undefined ? 'refused' : [...set].toSorted((a, b) => a - b).join(' ');
const minutes = (part: string): string => values(parseCronPart(part, 0, 59, false));
const hours = (part: string): string => values(parseCronPart(part, 0, 23, false));
const dates = (part: string): string => values(parseCronPart(part, 1, 31, false));
const months = (part: string): string => values(parseCronPart(part, 1, 12, false));
const weekdays = (part: string): string => values(parseCronPart(part, 0, 6, true));

const refused = (given: readonly string[]): readonly Answer[] =>
	given.map((one) => [one, 'refused']);

/** Which of the 15th and the 16th, each as a Monday and as a Tuesday, a cron of these two parts names. */
const named = (dom: '*' | '15' | '*/2' | '1-31', dow: '*' | '1' | '*/2'): string => {
	const doms = parseCronPart(dom, 1, 31, false);
	const dows = parseCronPart(dow, 0, 6, true);
	if (doms === undefined || dows === undefined) return 'refused';
	return [15, 16]
		.flatMap((day) =>
			[1, 2]
				.filter((weekday) =>
					cronDayMatches(dom.startsWith('*'), dow.startsWith('*'), doms, dows, day, weekday)
				)
				.map((weekday) => `${day} ${weekday === 1 ? 'Mon' : 'Tue'}`)
		)
		.join(', ');
};

const answers = (question: Question): readonly Answer[] => {
	switch (question) {
		case 'offsets of a date':
			return [
				[offset('-1d', true), '-1d: -1 days'],
				[offset('0d', true), '0d: 0 days'],
				[offset('3w', true), '3w: 3 weeks'],
				[offset('12mo', true), '12mo: 12 months'],
				[offset('-2y', true), '-2y: -2 years'],
				// a date has no time of day to move, and nothing but a whole signed number and its unit is read
				...refused(
					['30s', '5min', '2h', '', '1', 'd', '+1d', '1.5d', '1 d', '1days', '--1d', '1m'].map(
						(raw) => offset(raw, true)
					)
				)
			];
		case 'offsets of an instant':
			return [
				[offset('30s', false), '30s: 30 seconds'],
				[offset('-15min', false), '-15min: -15 minutes'],
				[offset('2h', false), '2h: 2 hours'],
				[offset('-1d', false), '-1d: -1 days'],
				...refused(
					['1w', '1mo', '1y', '', 'h', '1m', '1.5h', 'x2h'].map((raw) => offset(raw, false))
				)
			];
		case 'periods':
			return [
				[period('1d'), '1d: 1 of d, 1 days'],
				[period('2w'), '2w: 2 of w, 2 weeks'],
				[period('6mo'), '6mo: 6 of mo, 6 months'],
				[period('999y'), '999y: 999 of y, 999 years'],
				...refused(['0d', '1000d', '-1d', '01d', '1h', '5min', 'd', '1', ''].map(period))
			];
		case 'grains': {
			const grain = (raw: string) => text(parseGrainSeconds(raw));
			return [
				[grain('1s'), '1'],
				[grain('10s'), '10'],
				[grain('1min'), '60'],
				[grain('999min'), '59940'],
				[grain('1h'), '3600'],
				[grain('24h'), '86400'],
				...refused(['0s', '1000s', '-1s', '01s', '1d', '1m', 'h', '1', ''].map(grain))
			];
		}
		case 'bounds of a field': {
			const bounds = (pg: string) =>
				[undefined, 'from', 'to', 'start', 'end']
					.map((bound) => text(resolveAtKind(pg, bound)))
					.join(', ');
			return [
				[bounds('date'), 'date, refused, refused, refused, refused'],
				[bounds('timestamptz'), 'instant, refused, refused, refused, refused'],
				[bounds('daterange'), 'refused, date_from, date_to, refused, refused'],
				[bounds('tstzrange'), 'refused, refused, refused, instant_start, instant_end'],
				[bounds('text'), 'refused, refused, refused, refused, refused']
			];
		}
		case 'parts of a cron':
			return [
				[minutes('0'), '0'],
				[minutes('59'), '59'],
				[minutes('7,5,7'), '5 7'],
				[minutes('0-3'), '0 1 2 3'],
				[minutes('*/20'), '0 20 40'],
				[minutes('*/59'), '0 59'],
				[minutes('50/5'), '50 55'],
				[minutes('0-10/5'), '0 5 10'],
				[minutes('0-9/5'), '0 5'],
				[minutes('1-5/2,30,58-59'), '1 3 5 30 58 59'],
				[hours('*'), '0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23'],
				[hours('9-17/4'), '9 13 17'],
				[dates('7'), '7'],
				[dates('29-31'), '29 30 31'],
				[dates('*/10'), '1 11 21 31'],
				[months('*'), '1 2 3 4 5 6 7 8 9 10 11 12'],
				[months('*/3'), '1 4 7 10'],
				[months('2/5'), '2 7 12']
			];
		case 'weekdays of a cron':
			// Sunday is 0 and 7
			return [
				[weekdays('*'), '0 1 2 3 4 5 6'],
				[weekdays('0'), '0'],
				[weekdays('7'), '0'],
				[weekdays('0,7'), '0'],
				[weekdays('6'), '6'],
				[weekdays('1-5'), '1 2 3 4 5'],
				[weekdays('5-7'), '0 5 6'],
				[weekdays('0-7'), '0 1 2 3 4 5 6'],
				[weekdays('1-7/2'), '0 1 3 5'],
				[weekdays('*/2'), '0 2 4 6'],
				// a step without an end goes on to the Sunday that is 7
				[weekdays('5/1'), '0 5 6'],
				[weekdays('1/2'), '0 1 3 5'],
				[weekdays('2/2'), '2 4 6'],
				[weekdays('7/1'), '0']
			];
		case 'parts of a cron refused':
			return refused([
				...[
					'60',
					'10-60',
					'5-1',
					'*/0',
					'*/-1',
					'*/1.5',
					'1.5',
					'1.5-3',
					'1-2.5',
					'x',
					'1-x',
					'1,60'
				].map(minutes),
				hours('24'),
				...['0', '0-5', '32', '31-32'].map(dates),
				...['0', '13'].map(months),
				...['8', '5-8', '7-1'].map(weekdays)
			]);
		case 'days a cron names':
			// either one where both are named, and both where one starts with a star
			return [
				[named('*/2', '1'), '15 Mon'],
				[named('15', '*/2'), '15 Tue'],
				[named('*/2', '*/2'), '15 Tue'],
				[named('*/2', '*'), '15 Mon, 15 Tue'],
				[named('1-31', '1'), '15 Mon, 15 Tue, 16 Mon, 16 Tue'],
				[named('*', '*'), '15 Mon, 15 Tue, 16 Mon, 16 Tue'],
				[named('15', '*'), '15 Mon, 15 Tue'],
				[named('*', '1'), '15 Mon, 16 Mon'],
				[named('15', '1'), '15 Mon, 15 Tue, 16 Mon']
			];
		case 'how long a slot stands': {
			// worked out at 10 to fall at 60
			const stands = (after: number) => String(isCronSlotReusable(10, 60, after));
			return [
				[stands(9), 'false'],
				[stands(10), 'true'],
				[stands(59), 'true'],
				[stands(60), 'false'],
				[stands(61), 'false']
			];
		}
		case 'when a schedule falls due':
			return [
				// on the whole second, never before it
				[String(scheduleDueAt(10_000, 20_000)), '20000'],
				[String(scheduleDueAt(10_000, 20_001)), '21000'],
				[String(scheduleDueAt(10_000, 20_001, 0)), '21000'],
				[String(scheduleDueAt(10_000, 1_500, 1)), '10000'],
				// what is past is due now
				[String(scheduleDueAt(10_500, 3_000)), '10500'],
				[String(scheduleDueAt(70_500, 60_000, 60)), '70500'],
				// on the next whole grain, its own moment where it is one
				[String(scheduleDueAt(10_000, 20_000, 60)), '60000'],
				[String(scheduleDueAt(10_000, 60_000, 60)), '60000'],
				[String(scheduleDueAt(10_000, 60_001, 60)), '120000'],
				[String(scheduleDueAt(0, 100_000, 90)), '180000'],
				[String(scheduleDueAt(0, 1, 3_600)), '3600000']
			];
		case 'when a run that schedules itself falls due':
			return [
				// a second from now at the soonest
				[String(selfScheduleDueAt(10_000, 5_000)), '11000'],
				[String(selfScheduleDueAt(10_000, 10_000)), '11000'],
				[String(selfScheduleDueAt(10_000, 11_000)), '11000'],
				[String(selfScheduleDueAt(59_500, 60_000, 60)), '60500'],
				[String(selfScheduleDueAt(10_000, 11_001)), '12000'],
				[String(selfScheduleDueAt(10_000, 20_000, 60)), '60000']
			];
	}
};

let question: Question = 'offsets of a date';

export function ask(next: Question) {
	question = next;
}

export function everyAnswerIsTheOneDue() {
	return answers(question).every(([given, due]) => given === due);
}
