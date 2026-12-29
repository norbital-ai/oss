// Sync version ordering & SQL expression; pure ordering lives in `version.kernel.ts` (verified by `version.verify.tla.ts`).
export { remoteVersionNewer } from './version.kernel.ts';

const NUMBER = '^-?[0-9]+([.][0-9]+)?$';
const INSTANT = '^[0-9]{4}-[0-9]{2}-[0-9]{2}';

/** Merge an acknowledgement with the current map. Unordered tokens may replace only an unchanged observation. */
export const replaceVersionSql = (incoming: string, current: string, unchanged: string): string =>
	`CASE WHEN ${incoming} IS NULL THEN false
		WHEN ${current} IS NULL OR ${incoming} = ${current} THEN true
		WHEN ${incoming} ~ '${NUMBER}' AND ${current} ~ '${NUMBER}'
			THEN ${incoming}::numeric > ${current}::numeric
		WHEN ${incoming} ~ '${INSTANT}' AND ${current} ~ '${INSTANT}'
			AND pg_input_is_valid(${incoming}, 'timestamptz') AND pg_input_is_valid(${current}, 'timestamptz')
			THEN date_trunc('milliseconds', ${incoming}::timestamptz) > date_trunc('milliseconds', ${current}::timestamptz)
		ELSE ${unchanged} END`;
