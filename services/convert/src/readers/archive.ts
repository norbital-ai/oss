// Archives (zip, tar, tar.gz) read from the disk, never whole into memory and never unpacked as a tree. A zip's listing
// is its central directory, read by range; an entry is one ranged read inflated as a stream into one file. A tar is a
// stream of headers: a listing skips every body, an entry streams through to its own and writes only that. An entry that
// is itself an archive opens by a longer path. Every byte inflated is counted against the bounds, whatever the archive
// declares.
// ponytail: zip64 and encrypted zips are refused; a tar.gz cannot seek, so each first read of one of its entries streams
// the archive from its start (each entry is read once: the host keeps what it parsed).
import { closeSync, createReadStream, createWriteStream, openSync, writeSync } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createInflateRaw } from 'node:zlib';
import { Effect } from 'effect';
import {
	ARCHIVE_LIMITS,
	chargeByteBudget,
	checkArchiveNesting,
	checkZipEntryBudget
} from '../budget.kernel.ts';

const MiB = 1024 * 1024;
/** A zip's directory, held whole: 50,000 entries of 1,300 bytes. */
export const MAX_DIRECTORY_BYTES = 64 * MiB;
/**
 * The files one archive may list, one entry's inflated size, a tar's whole inflated size, the inflation a zip entry may
 * declare (a bomb's is thousands to one), and how deep archives nest.
 */
export const ARCHIVE = ARCHIVE_LIMITS;

export type Listed = { readonly path: string; readonly size: number };
export class ArchiveError extends Error {}

const utf8 = new TextDecoder();
const u16 = (b: Uint8Array, at: number) => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u32 = (b: Uint8Array, at: number) => (u16(b, at) | (u16(b, at + 2) << 16)) >>> 0;
const handle = (file: string, mode: 'r' | 'w') =>
	Effect.acquireRelease(
		Effect.tryPromise({ try: () => open(file, mode), catch: (cause) => cause }),
		(fd) =>
			Effect.tryPromise({ try: () => fd.close(), catch: (cause) => cause }).pipe(
				Effect.tapError((cause) => Effect.logWarning('archive file handle close failed', cause)),
				Effect.ignore
			)
	);
/** `length` bytes at `position` of the file. */
const range = (file: string, position: number, length: number): Promise<Uint8Array> =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const fd = yield* handle(file, 'r');
				const bytes = new Uint8Array(length);
				const { bytesRead } = yield* Effect.tryPromise({
					try: () => fd.read(bytes, 0, length, position),
					catch: (cause) => cause
				});
				return bytes.subarray(0, bytesRead);
			})
		)
	);
/** Stored entries need no inflation. Reuse one buffer and finish each write before reading more. */
const copyStored = (file: string, start: number, size: number, to: string) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const source = yield* handle(file, 'r');
				const target = yield* handle(to, 'w');
				const buffer = new Uint8Array(Math.min(size, 256 * 1024));
				yield* Effect.tryPromise({
					try: async () => {
						for (let at = 0; at < size;) {
							const { bytesRead } = await source.read(
								buffer,
								0,
								Math.min(size - at, buffer.length),
								start + at
							);
							if (!bytesRead) throw new ArchiveError('truncated stored entry');
							await target.writeFile(buffer.subarray(0, bytesRead));
							at += bytesRead;
						}
					},
					catch: (cause) => cause
				});
			})
		)
	);
/** A stream that passes at most `max` bytes, failing past them. */
const capped = (max: number, what: string) => {
	let seen = 0;
	return new Transform({
		transform(chunk: Buffer, _, done) {
			const charged = chargeByteBudget(seen, chunk.length, max);
			if (!charged.ok) {
				done(new ArchiveError(`${what} unpacks past ${max.toLocaleString('en-US')} bytes`), chunk);
				return;
			}
			seen = charged.nextSeen;
			done(null, chunk);
		}
	});
};

type ZipEntry = Listed & {
	readonly method: number;
	readonly packed: number;
	readonly local: number;
	readonly flags: number;
};
/** A zip's files from its central directory: the end record and the directory, two ranged reads. */
const zipDirectory = async (file: string): Promise<ZipEntry[]> => {
	const handle = await open(file, 'r');
	const length = (await handle.stat()).size;
	await handle.close();
	const tailLength = Math.min(length, 65_557),
		tail = await range(file, length - tailLength, tailLength);
	let end = -1;
	for (let at = tail.length - 22; at >= 0; at--)
		if (u32(tail, at) === 0x06054b50) {
			end = at;
			break;
		}
	if (end === -1) throw new ArchiveError('the zip has no central directory');
	const count = u16(tail, end + 10),
		size = u32(tail, end + 12),
		offset = u32(tail, end + 16);
	if (count === 0xffff || offset === 0xffffffff)
		throw new ArchiveError('a zip64 archive is not supported');
	if (!checkArchiveNesting(count, 0, false, ARCHIVE).ok)
		throw new ArchiveError(`the archive has over ${ARCHIVE.entries} files`);
	if (size > Math.min(length, MAX_DIRECTORY_BYTES) || offset + size > length)
		throw new ArchiveError('the zip directory is damaged');
	const b = await range(file, offset, size);
	const entries: ZipEntry[] = [];
	for (let at = 0, n = 0; n < count; n++) {
		if (at + 46 > b.length || u32(b, at) !== 0x02014b50)
			throw new ArchiveError('the zip directory is damaged');
		const nameLength = u16(b, at + 28),
			extraLength = u16(b, at + 30),
			commentLength = u16(b, at + 32);
		if (at + 46 + nameLength + extraLength + commentLength > b.length)
			throw new ArchiveError('the zip directory is damaged');
		const path = utf8.decode(b.subarray(at + 46, at + 46 + nameLength));
		const entry = {
			path,
			flags: u16(b, at + 8),
			method: u16(b, at + 10),
			packed: u32(b, at + 20),
			size: u32(b, at + 24),
			local: u32(b, at + 42)
		};
		at += 46 + nameLength + extraLength + commentLength;
		if (!path.endsWith('/')) entries.push(entry);
	}
	return entries;
};
/** One zip entry inflated as a stream into `to`: its local header by range, then its data, counted as it flows. */
const zipExtract = async (file: string, entry: ZipEntry, to: string) => {
	const verdict = checkZipEntryBudget(entry, ARCHIVE);
	if (!verdict.ok) {
		switch (verdict.reason) {
			case 'encrypted':
				throw new ArchiveError(`${entry.path} is encrypted`);
			case 'unsupported_method':
				throw new ArchiveError(`${entry.path} uses compression method ${entry.method}`);
			case 'entry_too_large':
				throw new ArchiveError(`${entry.path} is over ${ARCHIVE.entryBytes / MiB} MiB unpacked`);
			case 'zip_bomb':
				throw new ArchiveError(
					`${entry.path} inflates over ${ARCHIVE.ratio} times: refused as a zip bomb`
				);
			case 'inconsistent_stored':
				throw new ArchiveError(`${entry.path} has inconsistent stored sizes`);
		}
	}
	const local = await range(file, entry.local, 30);
	if (u32(local, 0) !== 0x04034b50) throw new ArchiveError(`${entry.path} is damaged`);
	const start = entry.local + 30 + u16(local, 26) + u16(local, 28);
	if (entry.method === 0) return copyStored(file, start, entry.size, to);
	if (entry.packed === 0) return writeFile(to, '');
	const source = createReadStream(file, { start, end: start + entry.packed - 1 }),
		limit = capped(verdict.inflateLimit, entry.path),
		out = createWriteStream(to);
	await pipeline(source, createInflateRaw(), limit, out).catch((cause: unknown) => {
		throw cause instanceof ArchiveError ? cause : new ArchiveError(`${entry.path} is damaged`);
	});
};

const field = (b: Uint8Array, at: number, length: number) => {
	const raw = b.subarray(at, at + length),
		nul = raw.indexOf(0);
	return utf8.decode(nul === -1 ? raw : raw.subarray(0, nul));
};
const paxPath = (body: Uint8Array) => /(?:^|\n)\d+ path=([^\n]*)\n/.exec(utf8.decode(body))?.[1];
/** What takes an entry's body a chunk at a time. */
type Sink = { readonly write: (chunk: Buffer) => void; readonly end: () => void };
/**
 * A tar's regular files as a stream of headers: `visit` sees each one's path and size and answers a sink for its body,
 * or undefined to skip it (a body skipped is never held). Pax and GNU long names apply; only their own small bodies are kept.
 */
const tarWalk = (visit: (entry: Listed) => Sink | undefined, onEnd?: () => void) => {
	let pending: Buffer = Buffer.alloc(0),
		long: string | undefined,
		header: { path: string; size: number; type: string } | undefined,
		left = 0,
		pad = 0,
		meta: Buffer[] = [],
		sink: Sink | undefined,
		ended = false,
		files = 0;
	return new Writable({
		write(chunk: Buffer, _, done) {
			if (ended) return done();
			pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
			const step = () => {
				for (;;) {
					if (header !== undefined) {
						if (left > 0) {
							if (pending.length === 0) return;
							const part = pending.subarray(0, left);
							pending = pending.subarray(part.length);
							left -= part.length;
							if (header.type === 'x' || header.type === 'L') meta.push(part);
							else sink?.write(part);
							continue;
						}
						if (pending.length < pad) return;
						pending = pending.subarray(pad);
						if (header.type === 'x' || header.type === 'L') {
							const body = Buffer.concat(meta);
							long = header.type === 'x' ? (paxPath(body) ?? long) : field(body, 0, body.length);
						} else if (sink !== undefined) {
							sink.end();
							ended = true;
							onEnd?.();
							return;
						}
						header = undefined;
						meta = [];
						continue;
					}
					if (pending.length < 512) return;
					const block = pending.subarray(0, 512);
					pending = pending.subarray(512);
					if (block.every((byte) => byte === 0)) {
						ended = true;
						onEnd?.();
						return;
					}
					const rawSize = field(block, 124, 12).trim();
					if (!/^[0-7]*$/.test(rawSize)) throw new ArchiveError('the tar is damaged');
					const size = rawSize === '' ? 0 : parseInt(rawSize, 8),
						type = String.fromCharCode(block[156] ?? 0);
					if (!Number.isSafeInteger(size) || size < 0) throw new ArchiveError('the tar is damaged');
					if ((type === 'x' || type === 'L') && size > MiB)
						throw new ArchiveError('the tar is damaged');
					const prefix = field(block, 345, 155),
						path = (
							type === 'x' || type === 'L'
								? ''
								: (long ?? (prefix === '' ? '' : `${prefix}/`) + field(block, 0, 100))
						).replace(/^\.\//, '');
					if (type !== 'x' && type !== 'L') long = undefined;
					header = { path, size, type };
					left = size;
					pad = (512 - (size % 512)) % 512;
					sink = undefined;
					if ((type === '0' || type === '\0') && path !== '' && !path.endsWith('/')) {
						if (!checkArchiveNesting(++files, 0, false, ARCHIVE).ok)
							throw new ArchiveError(`the archive has over ${ARCHIVE.entries} files`);
						sink = visit({ path, size });
					}
				}
			};
			try {
				step();
				done();
			} catch (cause) {
				done(cause instanceof Error ? cause : new ArchiveError('the tar is damaged'));
			}
		}
	});
};
/** The tar (inflated first for tgz) streamed into `walk`, every byte counted against `ARCHIVE.bytes`. */
const tarPipe = (file: string, format: string, visit: (entry: Listed) => Sink | undefined) => {
	const stop = new AbortController();
	let finished = false;
	const walk = tarWalk(visit, () => {
		finished = true;
		stop.abort();
	});
	const run =
		format === 'tgz'
			? pipeline(
					createReadStream(file),
					createGunzip(),
					capped(ARCHIVE.bytes, 'the archive'),
					walk,
					{
						signal: stop.signal
					}
				)
			: pipeline(createReadStream(file), capped(ARCHIVE.bytes, 'the archive'), walk, {
					signal: stop.signal
				});
	return run.catch((cause: unknown) => {
		if (finished && !(cause instanceof ArchiveError)) return;
		fail('the tar')(cause);
	});
};
const tarList = async (file: string, format: string) => {
	const listed: Listed[] = [];
	await tarPipe(file, format, (entry) => void listed.push(entry));
	return listed;
};
const fail = (what: string) => (cause: unknown) => {
	throw cause instanceof ArchiveError ? cause : new ArchiveError(`${what} is damaged`);
};

/** An archive's files, by its format (`zip`, `tar` or `tgz`), at most `ARCHIVE.entries`: no entry's bytes are read. */
export const list = (file: string, format: string): Promise<Listed[]> =>
	format === 'zip' ? zipDirectory(file) : tarList(file, format);
/** The archive format a name has, or undefined. */
export const archiveFormat = (name: string): string | undefined => {
	const ext = /\.(zip|tar|tgz|gz)$/i.exec(name)?.[1]?.toLowerCase();
	return ext === 'gz' ? 'tgz' : ext;
};
/** Entry `path` of the archive at `file`, streamed into `to`; false when it has no such file. */
const extract = async (
	file: string,
	format: string,
	path: string,
	to: string
): Promise<boolean> => {
	if (format === 'zip') {
		const entry = (await zipDirectory(file)).find((one) => one.path === path);
		if (entry === undefined) return false;
		await zipExtract(file, entry, to);
		return true;
	}
	return Effect.runPromise(
		Effect.acquireUseRelease(
			Effect.try({ try: () => openSync(to, 'w'), catch: (cause) => cause }),
			(fd) =>
				Effect.tryPromise({
					try: async () => {
						let found = false;
						await tarPipe(file, format, (entry) => {
							if (found || entry.path !== path) return undefined;
							if (entry.size > ARCHIVE.entryBytes)
								throw new ArchiveError(`${path} is over ${ARCHIVE.entryBytes / MiB} MiB unpacked`);
							found = true;
							return { write: (chunk) => void writeSync(fd, chunk), end: () => {} };
						});
						return found;
					},
					catch: (cause) => cause
				}),
			(fd) =>
				Effect.try({ try: () => closeSync(fd), catch: (cause) => cause }).pipe(
					Effect.tapError((cause) => Effect.logWarning('archive extract fd close failed', cause)),
					Effect.ignore
				)
		)
	);
};

/**
 * What `path` names in the archive at `file`: a file (its name, streamed into a file of `scratch`), or a folder (the files
 * under it, listed). A path that runs on past an archive inside this one continues in it.
 */
export async function find(
	file: string,
	format: string,
	path: string,
	scratch: (name: string) => Promise<string>,
	depth = 0
): Promise<{ file: { name: string; path: string } } | { folder: Listed[] }> {
	const wanted = path.replace(/^\/+|\/+$/g, '');
	const all = await list(file, format);
	const name = (entry: string) => entry.split('/').pop() ?? entry;
	const exact = all.find((entry) => entry.path === wanted);
	if (exact !== undefined) {
		const to = await scratch(name(exact.path));
		await extract(file, format, exact.path, to);
		return { file: { name: name(exact.path), path: to } };
	}
	const inner = all.find(
		(entry) => archiveFormat(entry.path) !== undefined && wanted.startsWith(`${entry.path}/`)
	);
	if (inner !== undefined) {
		if (!checkArchiveNesting(all.length, depth, true, ARCHIVE).ok)
			throw new ArchiveError(`archives nest over ${ARCHIVE.depth} deep`);
		const to = await scratch(name(inner.path));
		await extract(file, format, inner.path, to);
		return find(
			to,
			archiveFormat(inner.path) ?? '',
			wanted.slice(inner.path.length + 1),
			scratch,
			depth + 1
		);
	}
	const under = all.filter((entry) => entry.path.startsWith(`${wanted}/`));
	if (wanted === '' || under.length > 0) return { folder: wanted === '' ? all : under };
	throw new ArchiveError(`the archive has no '${wanted}'`);
}
