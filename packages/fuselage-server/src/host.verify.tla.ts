// Direct-import formal verification of production `host.kernel.ts`.
// Exhaustively proves strictly monotonic runtime log sequence ids, bounded ring-buffer slot
// wrap-around, and sound cursor/severity/correlation/time-window filtering.
import {
	matchesRuntimeLogFilter,
	stepLogRingWrite,
	type RuntimeLogSeverity
} from './host.kernel.ts';

const RING_CAP = 2;
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';

let seq: 0 | 1 | 2 | 3 = 0;
let slot0Id = '';
let slot1Id = '';
let lastId = '';
let lastSeverity: RuntimeLogSeverity = 'info';
let lastAt: typeof T1 | typeof T2 = T1;
let sequenceRegressed = false;
let slotOutOfBounds = false;

export const writeRingEvent = (severity: RuntimeLogSeverity, atSecondWindow: boolean) => {
	if (seq >= 3) return;
	const step = stepLogRingWrite(seq, RING_CAP);
	if (step.slot < 0 || step.slot >= RING_CAP || step.slot !== seq % RING_CAP) {
		slotOutOfBounds = true;
	}
	if (lastId !== '' && step.id <= lastId) sequenceRegressed = true;
	if (step.slot === 0) slot0Id = step.id;
	else slot1Id = step.id;
	lastId = step.id;
	lastSeverity = severity;
	lastAt = atSecondWindow ? T2 : T1;
	seq = step.nextSeq === 1 ? 1 : step.nextSeq === 2 ? 2 : 3;
};

/** Ring sequence ids are strictly monotonic 12-digit identifiers and slots stay within `[0, capacity)`. */
export const ringSequenceAndSlotBounds = () =>
	!sequenceRegressed &&
	!slotOutOfBounds &&
	seq >= 0 &&
	seq <= 3 &&
	(lastId === '' || lastId.length === 12) &&
	(slot0Id === '' || slot1Id === '' || slot0Id !== slot1Id);

/** Runtime log filtering enforces severity, cursor (`before`/`after`), correlation (`run`/`conversation`), and `[since, until)` time bounds. */
export const runtimeLogFilterSound = () => {
	if (lastId === '') return true;
	const row = {
		id: lastId,
		severity: lastSeverity,
		run: lastSeverity === 'error' ? 'r1' : null,
		conversation: lastAt === T2 ? 'c1' : null,
		at: lastAt
	};
	const matchesMinWarn = matchesRuntimeLogFilter(row, {
		min: 'warn',
		since: T1,
		until: T2,
		before: '000000000004'
	});
	const expectedMinWarn = (lastSeverity === 'warn' || lastSeverity === 'error') && lastAt === T1;
	if (matchesMinWarn !== expectedMinWarn) return false;
	if (matchesRuntimeLogFilter(row, { after: lastId })) return false;
	if (matchesRuntimeLogFilter(row, { before: lastId })) return false;
	if (!matchesRuntimeLogFilter(row, { level: lastSeverity })) return false;
	if (matchesRuntimeLogFilter(row, { run: 'r1' }) !== (lastSeverity === 'error')) return false;
	if (matchesRuntimeLogFilter(row, { conversation: 'c1' }) !== (lastAt === T2)) return false;
	return true;
};
