// Direct-import formal verification of production `budget.kernel.ts`.
// Exhaustively proves zip-bomb ratio rejection, stream byte-budget enforcement, archive entry/depth caps,
// signed timestamp/nonce replay defense, ingest page accounting, and shutdown/queue/disk job admission rules.
import {
	admitJob,
	chargeByteBudget,
	checkArchiveNesting,
	checkSignedTimestampWindow,
	checkZipEntryBudget,
	computeIngestPageCount
} from './budget.kernel.ts';

type Focus = 'archive' | 'admission';
type ZipCase =
	| 'stored_ok'
	| 'stored_bad'
	| 'deflate_ok'
	| 'deflate_bomb'
	| 'too_large'
	| 'encrypted'
	| 'bad_method';
type ReqCase = 'preview' | 'queue_hi' | 'queue_lo' | 'stale';

const ZIP_LIMITS = { entryBytes: 3, ratio: 2 } as const;
const NEST_LIMITS = { entries: 2, depth: 2 } as const;
const MAX_QUEUED = 2;
const RESERVE_BYTES = 1;
const WINDOW_MS = 1;

let focus: Focus = 'archive';
let inflatedBytes = 0;
let archiveDepth = 0;
let entryCount = 0;
let queued = 0;
let stopping = false;
let freeDisk: 0 | 1 = 1;
let hasSlot = true;
let nonceSeen = false;
let zipBombAdmitted = false;
let overBudgetAdmitted = false;
let illegalAdmission = false;
let replayOrStaleAccepted = false;

export const switchFocus = (next: Focus) => {
	if (focus === next) return;
	focus = next;
	inflatedBytes = 0;
	archiveDepth = 0;
	entryCount = 0;
	queued = 0;
	stopping = false;
	freeDisk = 1;
	hasSlot = true;
	nonceSeen = false;
};

export const checkZipAndStream = (sample: ZipCase) => {
	if (focus !== 'archive') return;
	const entry =
		sample === 'stored_ok'
			? { flags: 0, method: 0, packed: 1, size: 1 }
			: sample === 'stored_bad'
				? { flags: 0, method: 0, packed: 1, size: 2 }
				: sample === 'deflate_ok'
					? { flags: 0, method: 8, packed: 1, size: 2 }
					: sample === 'deflate_bomb'
						? { flags: 0, method: 8, packed: 1, size: 3 }
						: sample === 'too_large'
							? { flags: 0, method: 8, packed: 2, size: 4 }
							: sample === 'encrypted'
								? { flags: 1, method: 8, packed: 1, size: 1 }
								: { flags: 0, method: 9, packed: 1, size: 1 };
	const verdict = checkZipEntryBudget(entry, ZIP_LIMITS);
	const shouldFail = sample !== 'stored_ok' && sample !== 'deflate_ok';
	if (verdict.ok && shouldFail) zipBombAdmitted = true;
	if (!verdict.ok && !shouldFail) zipBombAdmitted = true;
	if (verdict.ok) {
		const charged = chargeByteBudget(inflatedBytes, entry.size, ZIP_LIMITS.entryBytes);
		if (charged.ok) {
			if (charged.nextSeen > ZIP_LIMITS.entryBytes) overBudgetAdmitted = true;
			inflatedBytes = charged.nextSeen;
		}
	}
};

export const stepNesting = (kind: 'entry' | 'recurse') => {
	if (focus !== 'archive') return;
	const recursing = kind === 'recurse';
	const nextEntries = kind === 'entry' ? entryCount + 1 : entryCount;
	const res = checkArchiveNesting(nextEntries, archiveDepth, recursing, NEST_LIMITS);
	if (res.ok) {
		entryCount = nextEntries;
		if (recursing) archiveDepth += 1;
	}
};

export const submitRequest = (req: ReqCase) => {
	if (focus !== 'admission') return;
	const skew = req === 'stale' ? 2 : 1;
	const signedOk = checkSignedTimestampWindow(10, 10 + skew, WINDOW_MS, nonceSeen);
	if ((skew > WINDOW_MS || nonceSeen) && signedOk) replayOrStaleAccepted = true;
	if (signedOk) nonceSeen = true;

	const kind = req === 'preview' ? 'preview' : 'queue';
	const interactive = req !== 'queue_lo';
	const res = admitJob({
		kind,
		stopping,
		queuedDepth: queued,
		maxQueued: MAX_QUEUED,
		freeBytes: freeDisk,
		reserveBytes: RESERVE_BYTES,
		hasFreeSlot: hasSlot,
		interactive
	});
	if (res.admitted) {
		if (stopping) illegalAdmission = true;
		if (kind === 'preview' && (queued > 0 || !hasSlot || res.priority !== 0))
			illegalAdmission = true;
		if (kind === 'queue' && (queued >= MAX_QUEUED || freeDisk < RESERVE_BYTES))
			illegalAdmission = true;
		if (kind === 'queue') queued += 1;
	}
};

export const toggleServerFlag = (flag: 'stopping' | 'disk' | 'slot' | 'drain') => {
	if (focus !== 'admission') return;
	if (flag === 'stopping') stopping = !stopping;
	else if (flag === 'disk') freeDisk = freeDisk === 1 ? 0 : 1;
	else if (flag === 'slot') hasSlot = !hasSlot;
	else if (queued > 0) queued -= 1;
};

/** Zip bombs, encrypted/unsupported entries, and over-budget streams are never admitted. */
export const archiveAndByteBudgetsHold = () =>
	!zipBombAdmitted &&
	!overBudgetAdmitted &&
	inflatedBytes >= 0 &&
	inflatedBytes <= ZIP_LIMITS.entryBytes &&
	archiveDepth >= 0 &&
	archiveDepth <= NEST_LIMITS.depth &&
	entryCount >= 0 &&
	entryCount <= NEST_LIMITS.entries &&
	computeIngestPageCount(archiveDepth, entryCount) ===
		(archiveDepth > 0 ? archiveDepth : entryCount > 0 ? entryCount : null);

/** Job admission strictly respects shutdown, queue ceiling, disk reserve, preview slot, and signed replay window. */
export const admissionAndReplayWindowHold = () =>
	!illegalAdmission &&
	!replayOrStaleAccepted &&
	queued >= 0 &&
	queued <= MAX_QUEUED &&
	(!stopping ||
		!admitJob({
			kind: 'queue',
			stopping,
			queuedDepth: queued,
			maxQueued: MAX_QUEUED,
			freeBytes: freeDisk,
			reserveBytes: RESERVE_BYTES,
			hasFreeSlot: hasSlot,
			interactive: true
		}).admitted);
