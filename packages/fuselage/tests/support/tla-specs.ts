import { describePlatformTlaSpecs } from '../../../fuselage-cli/src/verify/index.ts';

/** Six files of about 20 specs: together they take some six minutes on a CI runner, where a shard's step has four. */
const PARTS = 6;

/** Exhaustively checks part `index` (from 1) of the colocated Fuselage kernel specifications (`src/**\/*.verify.tla.ts`). */
export const checkSpecsPart = (testFileUrl: string, index: number) =>
	describePlatformTlaSpecs({
		label: 'Fuselage',
		testFileUrl,
		minSpecs: 120,
		part: [index, PARTS],
		specTimeoutMs: 30_000,
		caseTimeoutMs: 45_000
	});
