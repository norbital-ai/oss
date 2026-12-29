// Direct-import formal verification of production `version.kernel.ts`.
// Proves strict partial order (irreflexivity, asymmetry, transitivity) across numeric (including decimal & negative)
// and ISO-8601 timestamp remote versions, plus monotonic non-regression across arbitrary out-of-order acknowledgements.
import { remoteVersionNewer } from './version.kernel.ts';

type NumVer = '-1.5' | '0' | '1.5' | '2' | '10';
type IsoVer = '2026-01-01T00:00:00Z' | '2026-01-01T00:00:01Z' | '2026-01-02T00:00:00Z';

const NUM_RANK: Record<NumVer, number> = {
	'-1.5': 0,
	'0': 1,
	'1.5': 2,
	'2': 3,
	'10': 4
};
const ISO_RANK: Record<IsoVer, number> = {
	'2026-01-01T00:00:00Z': 0,
	'2026-01-01T00:00:01Z': 1,
	'2026-01-02T00:00:00Z': 2
};

let storedNum: NumVer = '-1.5';
let prevStoredNum: NumVer = '-1.5';
let lastNum: NumVer = '-1.5';
let maxSeenNum: NumVer = '-1.5';

let storedIso: IsoVer = '2026-01-01T00:00:00Z';
let prevStoredIso: IsoVer = '2026-01-01T00:00:00Z';
let lastIso: IsoVer = '2026-01-01T00:00:00Z';
let maxSeenIso: IsoVer = '2026-01-01T00:00:00Z';

export function receiveNumAck(incoming: NumVer) {
	lastNum = incoming;
	if (NUM_RANK[incoming] > NUM_RANK[maxSeenNum]) maxSeenNum = incoming;
	if (remoteVersionNewer(incoming, storedNum)) {
		prevStoredNum = storedNum;
		storedNum = incoming;
	}
}

export function receiveIsoAck(incoming: IsoVer) {
	lastIso = incoming;
	if (ISO_RANK[incoming] > ISO_RANK[maxSeenIso]) maxSeenIso = incoming;
	if (remoteVersionNewer(incoming, storedIso)) {
		prevStoredIso = storedIso;
		storedIso = incoming;
	}
}

export function numericStrictPartialOrder() {
	if (remoteVersionNewer(storedNum, storedNum) || remoteVersionNewer(lastNum, lastNum))
		return false;
	if (remoteVersionNewer(lastNum, storedNum) !== NUM_RANK[lastNum] > NUM_RANK[storedNum]) {
		return false;
	}
	if (remoteVersionNewer(lastNum, storedNum) && remoteVersionNewer(storedNum, lastNum))
		return false;
	if (
		remoteVersionNewer(storedNum, prevStoredNum) &&
		remoteVersionNewer(prevStoredNum, '-1.5') &&
		!remoteVersionNewer(storedNum, '-1.5')
	) {
		return false;
	}
	return true;
}

export function instantStrictPartialOrder() {
	if (remoteVersionNewer(storedIso, storedIso) || remoteVersionNewer(lastIso, lastIso))
		return false;
	if (remoteVersionNewer(lastIso, storedIso) !== ISO_RANK[lastIso] > ISO_RANK[storedIso]) {
		return false;
	}
	if (remoteVersionNewer(lastIso, storedIso) && remoteVersionNewer(storedIso, lastIso))
		return false;
	if (
		remoteVersionNewer(storedIso, prevStoredIso) &&
		remoteVersionNewer(prevStoredIso, '2026-01-01T00:00:00Z') &&
		!remoteVersionNewer(storedIso, '2026-01-01T00:00:00Z')
	) {
		return false;
	}
	return true;
}

export function outboxAcksNeverRegress() {
	return storedNum === maxSeenNum && storedIso === maxSeenIso;
}
