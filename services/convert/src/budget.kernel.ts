// Pure zero-dependency conversion-service budget kernel: what one job may hold in memory and the picture, answer and file
// sizes that follow from it, archive decompression ratio / zip-bomb guard, nesting & byte caps, ingest page/byte
// accounting, signed replay window, and job admission rules. README.md, "Limits", lists them for a caller.

const MiB = 1024 * 1024;

/** The container the limits are set for: its memory, what its server keeps of that, and the jobs it runs at once. */
export const REPLICA = { bytes: 2048 * MiB, server: 256 * MiB, jobs: 2 } as const;
/** What one job may hold, 896 MiB: both that run at once then fit beside the server. */
export const JOB_BYTES = (REPLICA.bytes - REPLICA.server) / REPLICA.jobs;
/**
 * The pixels of a picture or a video frame ffmpeg opens, and of a page or a turned picture Poppler draws: 64 Mi, so a
 * photo of 64 megapixels passes. ffmpeg holds up to 13 bytes for each of an 8-bit picture, turned or written as PNG.
 */
export const PICTURE_PIXELS = JOB_BYTES / 14;
/** A file a reader holds whole (text, HTML, JSON, CSV, a picture), 64 MiB: text and JSON records take 10 times their size. */
export const WHOLE_BYTES = JOB_BYTES / 14;
/** All the pictures of one answer together, 128 MiB: a Word file's take 6 times that. Those past it are left out, and the answer says so. */
export const PICTURES_BYTES = JOB_BYTES / 7;
/** An Office file opened with a password, 128 MiB: decrypting takes 6.5 times that. A larger one is read unchecked for a lock. */
export const LOCKED_BYTES = JOB_BYTES / 7;
/** The pages of a PDF read at a time, so that a file of any length fits: a thousand dense ones take half a job's memory. */
export const PDF_PAGES = 1000;
/** The space the volume keeps free: below it nothing new is taken, and no engine writes a file larger than it. */
export const RESERVE_BYTES = 1024 * MiB;

/**
 * The files one archive may list, one entry's inflated size, a tar's whole inflated size, the inflation a zip entry may
 * declare (a bomb's is thousands to one), and how deep archives nest.
 */
export const ARCHIVE_LIMITS = {
	entries: 50_000,
	entryBytes: 256 * MiB,
	bytes: 2048 * MiB,
	ratio: 1000,
	depth: 4
} as const;

/** An archive's entry read as bytes (text, an image, a CSV) is at most this large; a document is read from its file. */
export const ENTRY_TEXT_BYTES = 16 * MiB;
export const PREVIEW_BYTES = 8 * MiB;
/** How far a signed request's own time may be from this server's. */
export const SIGNED_WINDOW_MS = 60_000;
/** How long its nonce is kept: signed by a clock running ahead, it stays fresh for two windows and the moment they end. */
export const SIGNED_NONCE_MS = 2 * SIGNED_WINDOW_MS + 1;

export type ZipEntryDescriptor = Readonly<{
	readonly flags: number;
	readonly method: number;
	readonly packed: number;
	readonly size: number;
}>;

export type ZipEntryLimits = Readonly<{
	readonly entryBytes: number;
	readonly ratio: number;
}>;

export type ZipEntryVerdict =
	| Readonly<{ readonly ok: true; readonly inflateLimit: number }>
	| Readonly<{
			readonly ok: false;
			readonly reason:
				'encrypted' | 'unsupported_method' | 'entry_too_large' | 'zip_bomb' | 'inconsistent_stored';
	  }>;

export type ByteBudgetOutcome =
	Readonly<{ readonly ok: true; readonly nextSeen: number }> | Readonly<{ readonly ok: false }>;

export type ArchiveNestingLimits = Readonly<{
	readonly entries: number;
	readonly depth: number;
}>;

export type ArchiveNestingOutcome =
	| Readonly<{ readonly ok: true }>
	| Readonly<{ readonly ok: false; readonly reason: 'too_many_entries' | 'too_deep' }>;

export type JobAdmissionInput = Readonly<{
	readonly kind: 'preview' | 'queue';
	readonly stopping: boolean;
	readonly queuedDepth: number;
	readonly maxQueued: number;
	readonly freeBytes: number;
	readonly reserveBytes: number;
	readonly hasFreeSlot: boolean;
	readonly interactive: boolean;
}>;

export type JobAdmissionOutcome =
	| Readonly<{ readonly admitted: true; readonly priority: 0 | 1 }>
	| Readonly<{
			readonly admitted: false;
			readonly status: 429 | 503;
			readonly retryAfterSeconds?: 5 | 30;
			readonly reason: 'stopping' | 'busy' | 'full';
	  }>;

/** Validates a zip entry against encryption, method, stored-size consistency, unpacked byte cap, and zip-bomb ratio. */
export const checkZipEntryBudget = (
	entry: ZipEntryDescriptor,
	limits: ZipEntryLimits = ARCHIVE_LIMITS
): ZipEntryVerdict => {
	if ((entry.flags & 1) === 1) return { ok: false, reason: 'encrypted' };
	if (entry.method !== 0 && entry.method !== 8) return { ok: false, reason: 'unsupported_method' };
	if (entry.size < 0 || entry.packed < 0 || entry.size > limits.entryBytes)
		return { ok: false, reason: 'entry_too_large' };
	if (entry.method === 8 && entry.size > Math.max(entry.packed, 1) * limits.ratio)
		return { ok: false, reason: 'zip_bomb' };
	if (entry.method === 0 && entry.packed !== entry.size)
		return { ok: false, reason: 'inconsistent_stored' };
	return { ok: true, inflateLimit: Math.min(entry.size, limits.entryBytes) };
};

/** Atomically charges `delta` bytes against `maxBytes`; fails without exceeding the budget on overflow or negative inputs. */
export const chargeByteBudget = (
	seen: number,
	delta: number,
	maxBytes: number
): ByteBudgetOutcome => {
	if (!Number.isFinite(seen) || !Number.isFinite(delta) || seen < 0 || delta < 0 || maxBytes < 0)
		return { ok: false };
	const nextSeen = seen + delta;
	if (nextSeen > maxBytes) return { ok: false };
	return { ok: true, nextSeen };
};

/** The resolution a box of `width` by `height` points is drawn at: `dpi`, or the most that stays within `PICTURE_PIXELS`. */
export const drawnDpi = (width: number, height: number, dpi: number): number =>
	width * height * (dpi / 72) ** 2 > PICTURE_PIXELS
		? 72 * Math.sqrt(PICTURE_PIXELS / (width * height))
		: dpi;

/** Enforces archive entry count ceiling and nested archive recursion depth limit. */
export const checkArchiveNesting = (
	entryCount: number,
	depth: number,
	recursing: boolean,
	limits: ArchiveNestingLimits = ARCHIVE_LIMITS
): ArchiveNestingOutcome => {
	if (!Number.isInteger(entryCount) || entryCount < 0 || entryCount > limits.entries)
		return { ok: false, reason: 'too_many_entries' };
	if (
		!Number.isInteger(depth) ||
		depth < 0 ||
		(recursing ? depth >= limits.depth : depth > limits.depth)
	)
		return { ok: false, reason: 'too_deep' };
	return { ok: true };
};

/** Enforces server shutdown, preview slot contention, queue ceiling, disk reserve, and interactive job priority. */
export const admitJob = (input: JobAdmissionInput): JobAdmissionOutcome => {
	if (input.stopping) {
		return { admitted: false, status: 503, reason: 'stopping' };
	}
	if (input.kind === 'preview') {
		if (input.queuedDepth > 0 || !input.hasFreeSlot) {
			return { admitted: false, status: 429, retryAfterSeconds: 5, reason: 'busy' };
		}
		return { admitted: true, priority: 0 };
	}
	if (input.queuedDepth >= input.maxQueued || input.freeBytes < input.reserveBytes) {
		return { admitted: false, status: 429, retryAfterSeconds: 30, reason: 'full' };
	}
	return { admitted: true, priority: input.interactive ? 0 : 1 };
};

/** Checks that a signed request timestamp lies within `±windowMs` of `nowMs` and its nonce has not been replayed. */
export const checkSignedTimestampWindow = (
	nowMs: number,
	signedAtMs: number,
	windowMs: number,
	nonceSeen: boolean
): boolean =>
	Number.isFinite(nowMs) &&
	Number.isFinite(signedAtMs) &&
	windowMs >= 0 &&
	!nonceSeen &&
	Math.abs(nowMs - signedAtMs) <= windowMs;

/** Derives reported document/dataset page count (`null` when neither sections nor sheets exist). */
export const computeIngestPageCount = (sectionCount: number, sheetCount: number): number | null => {
	const sections = Number.isInteger(sectionCount) && sectionCount > 0 ? sectionCount : 0;
	const sheets = Number.isInteger(sheetCount) && sheetCount > 0 ? sheetCount : 0;
	return sections > 0 ? sections : sheets > 0 ? sheets : null;
};
