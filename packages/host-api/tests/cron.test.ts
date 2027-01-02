// The parser a host's clock runs on and the engine's own search (`timers.kernel.ts`, for a zone a record names) state one
// rule each in their own way. Both answer one table: here the parser does, in its spec the search.
import { Cron, Result } from 'effect';
import { expect, it } from 'vitest';
import { SLOTS } from '../../fuselage/src/engine/runs/timers.cron.verify.tla.ts';
import { zoned_cron } from '../src/cron.ts';

const ZONES = {
	UTC: 'UTC',
	'New York': 'America/New_York',
	Kathmandu: 'Asia/Kathmandu',
	'Lord Howe': 'Australia/Lord_Howe',
	Santiago: 'America/Santiago'
} as const;

// the parser also reads a field of seconds, which no workspace may write: `parse_cron` refuses six fields before it
const { 'no such cron': _refused, ...slots } = SLOTS;

/** The latest slot before an instant, as a host's clock asks for it: a slot falls on a whole minute. */
const latest = (cron: Cron.Cron, before: number) => Cron.prev(cron, before).getTime();

it.each(Object.entries(slots))('%s: falls where the engine search falls', (_case, rows) => {
	for (const [fields, zone, after, due] of rows) {
		const cron = Result.getOrThrow(zoned_cron(fields, ZONES[zone])),
			at = Date.parse(due),
			row = `${fields} ${zone} after ${after}`;
		expect(new Date(latest(cron, at + 1_000)).toISOString(), row).toBe(due);
		expect(latest(cron, at), `${row}: nothing falls before ${due}`).toBeLessThanOrEqual(
			Date.parse(after)
		);
	}
});
