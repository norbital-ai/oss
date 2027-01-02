// A workspace's crons on a host's clock. The one reading of them, for the engine that checks a cron and every host that
// runs it: a second reading would fire a run the first does not know of, or miss one.
import { Cron, type Result } from 'effect';

/**
 * Reads a cron of five fields in the zone whose clock it follows.
 *
 * Where that clock is put back, an hour comes twice. A cron whose hour field starts with a star, alone or with a step,
 * names an interval: it keeps firing through the repeated hour, or it would fall silent for that long. Any other cron
 * names times of day: one that comes twice fires once, at its first, or a daily run would run twice that day.
 */
export const zoned_cron = (
	cron: string,
	zone?: string
): Result.Result<Cron.Cron, Cron.CronParseError> =>
	Cron.parse(cron, zone, {
		onDstOverlap: cron.trim().split(/\s+/)[1]?.startsWith('*') === true ? 'both' : 'earlier'
	});
