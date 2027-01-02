// Direct-import formal verification of production `budget.kernel.ts`: what each limit of the converter answers just under
// it, at it and one past it, in numbers written out from the limits (two jobs of 896 MiB beside a server's 256 in 2 GiB,
// a picture of 64 Mi pixels; 50,000 entries of up to 256 MiB, each unpacking up to 1,000 times, nested 4 deep; 16 MiB of
// an entry read as bytes, 8 MiB of a preview, 128 MiB of pictures; a queue of 100,000 jobs over a reserve of 1 GiB; a
// signature good for 60 s either way). A limit that refuses what fits, or lets it through uncounted, fails here as one
// that lets too much through does.
import {
	admitJob,
	ARCHIVE_LIMITS,
	chargeByteBudget,
	checkArchiveNesting,
	checkSignedTimestampWindow,
	checkZipEntryBudget,
	computeIngestPageCount,
	drawnDpi,
	ENTRY_TEXT_BYTES,
	JOB_BYTES,
	LOCKED_BYTES,
	PICTURE_PIXELS,
	PICTURES_BYTES,
	PREVIEW_BYTES,
	REPLICA,
	SIGNED_NONCE_MS,
	SIGNED_WINDOW_MS,
	WHOLE_BYTES,
	type ByteBudgetOutcome,
	type JobAdmissionInput,
	type JobAdmissionOutcome,
	type ZipEntryDescriptor,
	type ZipEntryVerdict
} from './budget.kernel.ts';

/** Where a request stands: nothing at all, well inside, the last that fits, what does not, or no request. */
type Place = 'nothing' | 'under' | 'at' | 'past' | 'malformed';
type Table<Case> = Readonly<Record<Place, readonly Case[]>>;

type Refusal = Extract<ZipEntryVerdict, { ok: false }>['reason'];
/** The entry, and the bytes it may unpack to or why it is refused. */
type ZipCase = readonly [entry: ZipEntryDescriptor, answer: number | Refusal];
/** `null`: refused. */
type ByteCase = readonly [seen: number, more: number, limit: number, answer: number | null];
type NestingCase = readonly [
	entries: number,
	depth: number,
	opens: 'its list' | 'an archive in it',
	answer: 'allowed' | 'too_many_entries' | 'too_deep'
];
/** A box in points, the resolution asked for, and the one it is drawn at. */
type DrawnCase = readonly [width: number, height: number, dpi: number, answer: number];
type JobCase = readonly [job: Partial<JobAdmissionInput>, answer: JobAdmissionOutcome];
type SignedCase = readonly [signedAt: number, answer: boolean];

const stored = (packed: number, size: number, flags = 0): ZipEntryDescriptor => ({
	flags,
	method: 0,
	packed,
	size
});
const deflated = (packed: number, size: number, flags = 0): ZipEntryDescriptor => ({
	flags,
	method: 8,
	packed,
	size
});

const ZIP: Table<ZipCase> = {
	nothing: [
		[stored(0, 0), 0],
		[deflated(0, 0), 0],
		// an empty file deflates to two bytes
		[deflated(2, 0), 0]
	],
	under: [
		[stored(7, 7), 7],
		[stored(268_435_455, 268_435_455), 268_435_455],
		[deflated(268_435_455, 268_435_455), 268_435_455],
		[deflated(3, 2999), 2999],
		// other flags, a name in UTF-8 among them, are no encryption
		[deflated(5, 9, 0x0800), 9],
		[deflated(5, 9, 0x0006), 9]
	],
	at: [
		[stored(268_435_456, 268_435_456), 268_435_456],
		[deflated(300_000, 268_435_456), 268_435_456],
		[deflated(3, 3000), 3000]
	],
	past: [
		[stored(268_435_457, 268_435_457), 'entry_too_large'],
		[deflated(300_000, 268_435_457), 'entry_too_large'],
		[deflated(3, 3001), 'zip_bomb'],
		[deflated(0, 1001), 'zip_bomb']
	],
	malformed: [
		[stored(7, 7, 0x0001), 'encrypted'],
		[deflated(5, 9, 0x0801), 'encrypted'],
		[{ flags: 0, method: 1, packed: 7, size: 7 }, 'unsupported_method'],
		[{ flags: 0, method: 9, packed: 7, size: 7 }, 'unsupported_method'],
		[stored(7, 8), 'inconsistent_stored'],
		[stored(8, 7), 'inconsistent_stored'],
		[stored(-1, -1), 'entry_too_large'],
		[deflated(-1, 0), 'entry_too_large']
	]
};

const BYTES: Table<ByteCase> = {
	nothing: [
		[0, 0, 10, 0],
		[4, 0, 10, 4],
		[0, 0, 0, 0]
	],
	under: [
		[0, 1, 10, 1],
		[4, 5, 10, 9],
		[0, 16_777_215, ENTRY_TEXT_BYTES, 16_777_215],
		[0, 8_388_607, PREVIEW_BYTES, 8_388_607],
		[2_147_483_640, 7, ARCHIVE_LIMITS.bytes, 2_147_483_647],
		[100_000_000, 34_217_727, PICTURES_BYTES, 134_217_727]
	],
	at: [
		[0, 10, 10, 10],
		[4, 6, 10, 10],
		[10, 0, 10, 10],
		[0, 16_777_216, ENTRY_TEXT_BYTES, 16_777_216],
		[0, 8_388_608, PREVIEW_BYTES, 8_388_608],
		[2_147_483_640, 8, ARCHIVE_LIMITS.bytes, 2_147_483_648],
		[100_000_000, 34_217_728, PICTURES_BYTES, 134_217_728]
	],
	past: [
		[0, 11, 10, null],
		[4, 7, 10, null],
		[10, 1, 10, null],
		[0, 1, 0, null],
		[0, 16_777_217, ENTRY_TEXT_BYTES, null],
		[0, 8_388_609, PREVIEW_BYTES, null],
		[2_147_483_640, 9, ARCHIVE_LIMITS.bytes, null],
		[100_000_000, 34_217_729, PICTURES_BYTES, null]
	],
	malformed: [
		[-1, 1, 10, null],
		[4, -1, 10, null],
		[Number.NaN, 1, 10, null],
		[4, Number.NaN, 10, null],
		[0, 0, -1, null]
	]
};

const NESTING: Table<NestingCase> = {
	nothing: [
		[0, 0, 'its list', 'allowed'],
		[0, 0, 'an archive in it', 'allowed']
	],
	under: [
		[49_999, 0, 'its list', 'allowed'],
		[1, 3, 'its list', 'allowed'],
		[1, 2, 'an archive in it', 'allowed']
	],
	// the archive four deep is read, and none inside it
	at: [
		[50_000, 0, 'its list', 'allowed'],
		[50_000, 3, 'an archive in it', 'allowed'],
		[1, 4, 'its list', 'allowed']
	],
	past: [
		[50_001, 0, 'its list', 'too_many_entries'],
		[50_001, 0, 'an archive in it', 'too_many_entries'],
		[1, 4, 'an archive in it', 'too_deep'],
		[1, 5, 'its list', 'too_deep']
	],
	malformed: [
		[-1, 0, 'its list', 'too_many_entries'],
		[1.5, 0, 'its list', 'too_many_entries'],
		[1, -1, 'its list', 'too_deep'],
		[1, 0.5, 'an archive in it', 'too_deep']
	]
};

const MIB = 1_048_576;
/** What a job holds, in bytes, and whether that is within its share. */
const HELD: Table<readonly [held: number, fits: boolean]> = {
	nothing: [[0, true]],
	// at each limit, by what was measured: 13 bytes for each pixel of a picture; over the 64 MiB a reader starts with, 10
	// for each byte of a file held whole and 6 for each of a document's pictures; 6.5 for each of a locked file's
	under: [
		[13 * PICTURE_PIXELS, true],
		[64 * MIB + 10 * WHOLE_BYTES, true],
		[64 * MIB + 6 * PICTURES_BYTES, true],
		[6.5 * LOCKED_BYTES, true]
	],
	at: [[939_524_096, true]],
	past: [[939_524_097, false]],
	malformed: [[Number.NaN, false]]
};
const DRAWN: Table<DrawnCase> = {
	nothing: [[0, 0, 200, 200]],
	under: [
		[595, 842, 200, 200],
		// an A0 drawing
		[2384, 3370, 200, 200],
		[8191, 8192, 72, 72]
	],
	at: [
		[8192, 8192, 72, 72],
		[4096, 4096, 144, 144]
	],
	past: [
		// the largest page a PDF usually has: 8,192 pixels a side
		[14_400, 14_400, 200, 40.96],
		[8192, 32_768, 72, 36],
		[16_384, 16_384, 36.5, 36]
	],
	// a page whose size nobody could say is drawn as asked
	malformed: [[Number.NaN, 842, 200, 200]]
};

/** A job sent to a converter with nothing to do and the room it keeps free. */
const QUIET: JobAdmissionInput = {
	kind: 'queue',
	stopping: false,
	queuedDepth: 0,
	maxQueued: 100_000,
	freeBytes: 1_073_741_824,
	reserveBytes: 1_073_741_824,
	hasFreeSlot: true,
	interactive: false
};
const FIRST: JobAdmissionOutcome = { admitted: true, priority: 0 };
const BEHIND: JobAdmissionOutcome = { admitted: true, priority: 1 };
const BUSY: JobAdmissionOutcome = {
	admitted: false,
	status: 429,
	retryAfterSeconds: 5,
	reason: 'busy'
};
const FULL: JobAdmissionOutcome = {
	admitted: false,
	status: 429,
	retryAfterSeconds: 30,
	reason: 'full'
};
const STOPPING: JobAdmissionOutcome = { admitted: false, status: 503, reason: 'stopping' };

const JOBS: Table<JobCase> = {
	nothing: [
		[{}, BEHIND],
		// what a person waits for goes before bulk work
		[{ interactive: true }, FIRST],
		[{ kind: 'preview' }, FIRST],
		[{ kind: 'preview', interactive: true }, FIRST]
	],
	under: [
		[{ queuedDepth: 99_998, freeBytes: 1_073_741_825 }, BEHIND],
		[{ queuedDepth: 99_998, interactive: true }, FIRST],
		// the queue waits for a slot; only a preview needs one at once
		[{ queuedDepth: 1, hasFreeSlot: false }, BEHIND]
	],
	at: [
		[{ queuedDepth: 99_999 }, BEHIND],
		[{ queuedDepth: 99_999, interactive: true }, FIRST]
	],
	past: [
		[{ queuedDepth: 100_000 }, FULL],
		[{ queuedDepth: 100_000, interactive: true }, FULL],
		[{ freeBytes: 1_073_741_823 }, FULL],
		// a preview waits behind nobody
		[{ kind: 'preview', queuedDepth: 1 }, BUSY],
		[{ kind: 'preview', hasFreeSlot: false }, BUSY]
	],
	// a replica that is shutting down takes nothing, whatever room it has, and says so before it says it is full
	malformed: [
		[{ stopping: true }, STOPPING],
		[{ stopping: true, queuedDepth: 100_000 }, STOPPING],
		[{ stopping: true, kind: 'preview' }, STOPPING],
		[{ stopping: true, kind: 'preview', queuedDepth: 1 }, STOPPING]
	]
};

const NOW = 1_000_000;
const SIGNED: Table<SignedCase> = {
	nothing: [[1_000_000, true]],
	under: [
		[940_001, true],
		[1_059_999, true]
	],
	at: [
		[940_000, true],
		[1_060_000, true]
	],
	past: [
		[939_999, false],
		[1_060_001, false]
	],
	malformed: [
		[Number.NaN, false],
		[Number.POSITIVE_INFINITY, false]
	]
};

/** When a request signed by a clock a whole window ahead is sent again, and whether its nonce is still kept then. */
const AGAIN: Readonly<Record<Place, readonly [after: number, kept: boolean]>> = {
	nothing: [0, true],
	under: [119_999, true],
	// the last moment its signature is fresh
	at: [120_000, true],
	past: [120_001, false],
	malformed: [Number.NaN, false]
};

/** Sections and sheets read, pages reported. */
const PAGES: readonly (readonly [sections: number, sheets: number, pages: number | null])[] = [
	[0, 0, null],
	[1, 0, 1],
	[7, 0, 7],
	[0, 1, 1],
	[0, 3, 3],
	[2, 5, 2]
];

const sameAdmission = (a: JobAdmissionOutcome, b: JobAdmissionOutcome): boolean =>
	a.admitted
		? b.admitted && a.priority === b.priority
		: !b.admitted &&
			a.status === b.status &&
			a.reason === b.reason &&
			a.retryAfterSeconds === b.retryAfterSeconds;
const nextSeen = (outcome: ByteBudgetOutcome): number | null =>
	outcome.ok ? outcome.nextSeen : null;

let place: Place = 'nothing';
/** The document of `PAGES` that was read. */
let read = 0;

export const standAt = (next: Place) => {
	place = next;
};

export const readNext = () => {
	if (read < PAGES.length - 1) read += 1;
};

/** An entry within every limit unpacks to its own size and no further; any other is refused for what is wrong with it. */
export const zipEntriesAreAllowedToTheirSize = () =>
	ZIP[place].every(([entry, answer]) =>
		[checkZipEntryBudget(entry, ARCHIVE_LIMITS), checkZipEntryBudget(entry)].every(
			(verdict) => (verdict.ok ? verdict.inflateLimit : verdict.reason) === answer
		)
	);

/** Bytes within a limit pass and are counted, to its last one. */
export const bytesAreAllowedAndCounted = () =>
	BYTES[place].every(
		([seen, more, limit, answer]) => nextSeen(chargeByteBudget(seen, more, limit)) === answer
	);

/** Both jobs a replica runs at once fit beside its server while each holds no more than its share. */
export const jobsWithinTheirShareFitTogether = () =>
	HELD[place].every(
		([held, fits]) =>
			held <= JOB_BYTES === fits && REPLICA.server + REPLICA.jobs * held <= 2_147_483_648 === fits
	);

/** A page or a turned picture is drawn as finely as asked, or as its pixels allow. */
export const pagesAreDrawnWithinTheirPixels = () =>
	DRAWN[place].every(
		([width, height, dpi, answer]) => Math.abs(drawnDpi(width, height, dpi) - answer) < 1e-9
	);

/** An archive opens with up to its number of files and down to its depth. */
export const archivesOpenToTheirLimits = () =>
	NESTING[place].every(([entries, depth, opens, answer]) => {
		const recursing = opens === 'an archive in it';
		return [
			checkArchiveNesting(entries, depth, recursing, ARCHIVE_LIMITS),
			checkArchiveNesting(entries, depth, recursing)
		].every((verdict) => (verdict.ok ? 'allowed' : verdict.reason) === answer);
	});

/** A job with room for it is taken, at its place in the queue; any other is told why, and when to come again. */
export const jobsAreTakenWhileThereIsRoom = () =>
	JOBS[place].every(([job, answer]) => sameAdmission(admitJob({ ...QUIET, ...job }), answer));

/** A request signed within the window is good once, whichever clock runs ahead. */
export const signaturesAreGoodOnceWithinTheirWindow = () =>
	SIGNED[place].every(
		([signedAt, answer]) =>
			checkSignedTimestampWindow(NOW, signedAt, SIGNED_WINDOW_MS, false) === answer &&
			!checkSignedTimestampWindow(NOW, signedAt, SIGNED_WINDOW_MS, true)
	);

/**
 * A nonce is forgotten only once its signature is no longer fresh: the one signed by a clock a whole window ahead is
 * taken 60 s before its time, and sent again at the last moment it is fresh, 120 s later, is still refused.
 */
export const aNonceIsKeptWhileItsSignatureIsFresh = () => {
	const [after, expected] = AGAIN[place];
	const again = NOW + after;
	const kept = again < NOW + SIGNED_NONCE_MS;
	return (
		kept === expected && !checkSignedTimestampWindow(again, NOW + 60_000, SIGNED_WINDOW_MS, kept)
	);
};

/** A document has its sections' number of pages, a workbook its sheets', and what has neither reports none. */
export const pagesAreSectionsOrElseSheets = () => {
	const [sections, sheets, pages] = PAGES[read] ?? [];
	return (
		sections !== undefined &&
		sheets !== undefined &&
		computeIngestPageCount(sections, sheets) === pages
	);
};
