// Norbital Convert: Markdown or HTML to pdf, docx, pptx, odt, epub or html over HTTP, behind API keys or client signatures.
//
//   POST /v1/convert            { from, to, source, page?, landscape?, reference? } → Server-Sent Events: the job on
//                               every change, then `event: result` { mime, to, bytes (base64) } once it succeeds
//   POST /v1/convert/preview    transient PDF response with no job, result record, or shared-volume write; its CPU is
//                               the `x-cpu-ms` header
//   POST /v1/jobs               the same body → 202 job, for callers that watch or fetch later
//   GET  /v1/jobs/:id           the job; once settled, `cpuMs` is the CPU its programs used, to bill the asker by
//   GET  /v1/jobs/:id/events    the job's events, closed once it settles; `?result` streams the result too (a
//                               /v1/convert whose connection dropped resumes here: the job lives on in the queue)
//   GET  /v1/jobs/:id/result    the converted bytes
//   POST /v1/ingest             { name, mime, bytes (base64), options? } → the same stream; `event: result` is the
//                               parse ({ kind: 'document', html, images } or { kind: 'data', json, images })
//                               with the job's own meta: { usage?, stats }; also
//                               POST /v1/jobs { op: 'ingest', … } → 202 job
//   POST /v1/ingest/raw         ?name&mime&options&sha256&lane, the file as the body → 202 job; with sha256 a PDF or an archive stays an
//                               hour past its last read and a kept one's body is not needed; `lane` (a tenant) is
//                               what claims stay fair across; `x-ingest-password` (base64 of its UTF-8) opens a locked
//                               PDF or Office file. The job row holds it until the job is pruned
//   GET  /v1/kept/:sha256       200 while that file is kept, 404 when it must be sent
//   PUT  /v1/kept/:sha256       the file as the body, kept an hour past its last use
//   POST /v1/transform          ?lane, { files: [{ name, mime, sha256 }], ffmpeg: [arguments] | to: 'pdf' } over kept files → the
//                               same stream; `event: result` is { files: [{ name, bytes (base64) }], log }
//   GET  /healthz               unauthenticated liveness and queue depth
//
// Every route but /healthz takes one of two credentials, whichever the server is started with:
// - an API key, `authorization: Bearer <key>` (CONVERT_API_KEYS): a shared secret sent with every request;
// - a signed request, `authorization: ML-DSA-65 <unix ms>.<nonce>.<signature>` (CONVERT_CLIENT_KEYS): the signature
//   (base64url, ML-DSA-65: a post-quantum signature) by a client whose public key is listed, over these lines:
//   `convert`, the method, the path with its query, the time, the nonce and the `x-body-sha256` header (the body's
//   SHA-256 in hex, required with a JSON body; empty without one). The server holds public keys alone: nothing here can
//   ask as that client, and a request more than a minute old or sent a second time is refused.
//
// Every replica serves every route and pulls from the shared queue, so any load balancer in front spreads the HTTP and
// the queue spreads the work. A key sees only the jobs it submitted. A burst waits in the queue on the disk: this server
// holds no file and no answer, and each ingest runs in a process of its own (job.ts). It refuses only when the volume is
// nearly full.
import {
	createHash,
	createPublicKey,
	generateKeyPairSync,
	randomUUID,
	timingSafeEqual,
	verify
} from 'node:crypto';
import {
	createReadStream,
	createWriteStream,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	utimesSync
} from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { availableParallelism, hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
	Cache,
	Cause,
	Clock,
	Context,
	Effect,
	Fiber,
	FiberSet,
	Layer,
	ManagedRuntime,
	Option,
	PubSub,
	Ref,
	Result,
	Schedule,
	Schema,
	Semaphore
} from 'effect';
import { TARGETS, pandoc, type Converter } from './convert.ts';
import type { Reads } from './job.ts';
import { SpentCpu } from './process.ts';
import { spawned } from './job.ts';
import { layoutPdf } from './layout-pdf.ts';
import { openQueue, type Job } from './queue.ts';
import { fromDisk, route } from './route.ts';
import {
	AudioOptions,
	ConvertBody,
	IngestBody,
	isIngest,
	StoredIngest,
	StoredRequest,
	StoredTransform,
	TransformBody
} from './schemas.ts';
import { transformer, type Transformer } from './transform.ts';
import {
	admitJob,
	chargeByteBudget,
	checkSignedTimestampWindow,
	PREVIEW_BYTES,
	RESERVE_BYTES,
	SIGNED_NONCE_MS,
	SIGNED_WINDOW_MS,
	WHOLE_BYTES
} from './budget.kernel.ts';

export type Options = {
	/** API keys: shared secrets a caller sends as `Bearer`. */
	keys?: readonly string[];
	/** Clients that sign their requests: each one's ML-DSA-65 public key, base64url of the raw key. */
	clients?: readonly string[];
	database: string;
	convert: Converter;
	ingest?: Reads;
	transform?: Transformer;
	/** The ingester transcribes audio; without it audio answers 503. */
	transcribes?: boolean;
	concurrency?: number;
	maxQueued?: number;
	maxBytes?: number;
	maxIngestBytes?: number;
	maxMemoryIngestBytes?: number;
	retainMs?: number;
	pollMs?: number;
	/** Free space on the volume below which new files are refused. */
	reserveBytes?: number;
};

/** A replica renews its leases every LEASE_MS / 3, so a dead one's jobs run elsewhere within LEASE_MS. */
const LEASE_MS = 15_000;
/** Lease rounds between sweeps of the spool: a burst's many files are not walked every few seconds. */
const SWEEP_EVERY = 60;
/** A watcher's check; a job this replica runs wakes it sooner. */
const WATCH_MS = 1000;
/** Streaming upload interval between volume free-space reserve checks. */
const RESERVE_CHECK_BYTES = 16 * 1024 * 1024;
const StoredTransformJob = Schema.fromJsonString(StoredTransform);
const digest = (s: string) => createHash('sha256').update(s).digest();
const settled = (j: Job) => j.state === 'succeeded' || j.state === 'failed';
/** Removes spool files older than `cutoffMs`, tolerating files concurrently unspooled by another replica. */
export const sweepSpool = (
	spool: string,
	cutoffMs: number,
	list: (dir: string) => readonly string[] = readdirSync,
	stat: (path: string) => { readonly mtimeMs: number } = statSync,
	remove: (path: string) => void = (path) => rmSync(path, { force: true })
): void => {
	for (const name of list(spool)) {
		const file = join(spool, name);
		try {
			if (stat(file).mtimeMs < cutoffMs) remove(file);
		} catch (cause) {
			if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
				continue;
			throw cause;
		}
	}
};
class HttpFailed extends Schema.TaggedError<HttpFailed>()('HttpFailed', {
	status: Schema.Literals([400, 413, 429, 500]),
	message: Schema.String
}) {}
class CloseFailed extends Schema.TaggedError<CloseFailed>()('CloseFailed', {
	message: Schema.String
}) {}
const httpFailed = (cause: unknown) =>
	new HttpFailed({
		status: cause instanceof RangeError ? 413 : cause instanceof SyntaxError ? 400 : 500,
		message: cause instanceof Error ? cause.message : String(cause)
	});
type WorkService = {
	readonly conversions: FiberSet.FiberSet<void, never>;
	readonly requests: FiberSet.FiberSet<void, never>;
	readonly maintenance: FiberSet.FiberSet<void, never>;
	readonly events: PubSub.PubSub<void>;
	readonly nonces: Cache.Cache<string, boolean>;
	readonly slots: Semaphore.Semaphore;
	readonly active: Ref.Ref<number>;
	readonly stopping: Ref.Ref<boolean>;
};
const Work = Context.Service<WorkService>('convert/Work');
export function service(o: Options) {
	const {
		concurrency = availableParallelism(),
		maxQueued = 100_000,
		maxBytes = 20 * 1024 * 1024,
		maxIngestBytes = 2 * 1024 * 1024 * 1024,
		maxMemoryIngestBytes = WHOLE_BYTES,
		retainMs = 3_600_000,
		pollMs = 500,
		reserveBytes = RESERVE_BYTES
	} = o;
	if ((o.keys ?? []).length + (o.clients ?? []).length === 0)
		throw new Error('CONVERT_API_KEYS and CONVERT_CLIENT_KEYS name no key.');
	const keys = (o.keys ?? []).map(digest);
	const clients = (o.clients ?? []).map((key) => ({
		id: createHash('sha256').update(key).digest('hex').slice(0, 32),
		key: createPublicKey({
			key: Buffer.from(key, 'base64url'),
			format: 'raw-public',
			asymmetricKeyType: 'ml-dsa-65'
		})
	}));
	const queue = openQueue(o.database);
	/** Beside the queue on the volume every replica mounts: a raw file waits here for its job, at any size. */
	const spool = join(dirname(o.database), 'spool');
	/** Every answer, a file by its job's id: a queue row holds what a job is, never its bytes. */
	const results = join(dirname(o.database), 'results');
	mkdirSync(tmpdir(), { recursive: true });
	mkdirSync(spool, { recursive: true });
	mkdirSync(results, { recursive: true });
	const freeBytes = () => {
		const { bavail, bsize } = statfsSync(spool);
		return bavail * bsize;
	};
	const keptPath = (who: string, sha256: string) => join(spool, `kept-${who}-${sha256}`);
	const unspool = (claimed: { readonly request: string }) => {
		const ingest = Schema.decodeUnknownResult(StoredIngest)(claimed.request);
		if (
			Result.isSuccess(ingest) &&
			ingest.success.spool !== undefined &&
			!basename(ingest.success.spool).startsWith('kept-')
		)
			rmSync(ingest.success.spool, { force: true });
	};
	const runtime = ManagedRuntime.make(
		Layer.effect(
			Work,
			Effect.gen(function* () {
				return {
					conversions: yield* FiberSet.make<void, never>(),
					requests: yield* FiberSet.make<void, never>(),
					maintenance: yield* FiberSet.make<void, never>(),
					// Local work wakes streams immediately; WATCH_MS bounds the delay for writes from other SQLite replicas.
					events: yield* PubSub.sliding<void>(16),
					// ponytail: each replica remembers its own nonces, so a captured request can be sent once more to another
					// replica while it is fresh. Claim nonces in the shared queue if replicas ever sit on a network others can listen to.
					nonces: yield* Cache.make<string, boolean>({
						capacity: 100_000,
						timeToLive: SIGNED_NONCE_MS,
						lookup: () => Effect.succeed(true)
					}),
					slots: yield* Semaphore.make(concurrency),
					active: yield* Ref.make(0),
					stopping: yield* Ref.make(false)
				};
			})
		)
	);
	const { work, run } = runtime.runSync(
		Effect.gen(function* () {
			const work = yield* Work;
			return {
				work,
				run: {
					conversion: yield* FiberSet.runtime(work.conversions)<never>(),
					request: yield* FiberSet.runtime(work.requests)<never>(),
					maintenance: yield* FiberSet.runtime(work.maintenance)<never>()
				}
			};
		})
	);
	const worker = `${hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

	/** Fills this replica's free slots from the queue. */
	const pump: Effect.Effect<void> = Effect.gen(function* () {
		while (!(yield* Ref.get(work.stopping))) {
			const acquired = yield* work.slots.takeIfAvailable(1);
			if (!acquired) return;
			const claimed = queue.claim(worker, LEASE_MS);
			if (!claimed) {
				yield* work.slots.release(1);
				return;
			}
			yield* Ref.update(work.active, (n) => n + 1);
			yield* PubSub.publish(work.events, undefined);
			const conversion = Effect.gen(function* () {
				const out = join(results, claimed.id),
					ingest = Schema.decodeUnknownResult(StoredIngest)(claimed.request);
				if (Result.isSuccess(ingest)) {
					if (!o.ingest) return yield* Effect.fail(new Error('This replica does not ingest.'));
					const { spool: path, op: _, ...asked } = ingest.success;
					yield* o.ingest({ ...asked, path, out });
					return { mime: 'application/json' };
				}
				const transform = Schema.decodeUnknownResult(StoredTransformJob)(claimed.request);
				if (Result.isSuccess(transform)) {
					if (!o.transform)
						return yield* Effect.fail(new Error('This replica does not transform.'));
					const made = yield* o.transform(transform.success);
					yield* Effect.tryPromise(() => writeFile(out, JSON.stringify(made)));
					return { mime: 'application/json' };
				}
				const request = yield* Schema.decodeUnknownEffect(StoredRequest)(claimed.request);
				const result = yield* o.convert(request, claimed.reference);
				yield* Effect.tryPromise(() => writeFile(out, result));
				return { mime: TARGETS[request.to] };
			});
			let cpuMs = 0;
			run.conversion(
				conversion.pipe(
					Effect.provideService(SpentCpu, (ms) => {
						cpuMs += ms;
					}),
					Effect.matchCauseEffect({
						onSuccess: (outcome) =>
							Effect.sync(() => {
								queue.finish(claimed.id, worker, outcome, cpuMs);
								unspool(claimed);
							}),
						onFailure: (cause) =>
							Effect.sync(() => {
								const error = Cause.squash(cause);
								queue.finish(
									claimed.id,
									worker,
									{ error: error instanceof Error ? error.message : String(error) },
									cpuMs
								);
								unspool(claimed);
							})
					}),
					Effect.ensuring(
						Ref.update(work.active, (n) => n - 1).pipe(
							Effect.andThen(work.slots.release(1)),
							Effect.andThen(PubSub.publish(work.events, undefined)),
							Effect.andThen(pump)
						)
					)
				)
			);
		}
	});
	let sweeps = 0;
	const claiming = run.maintenance(
		pump.pipe(Effect.repeat(Schedule.spaced(pollMs)), Effect.asVoid, Effect.delay(pollMs))
	);
	const leases = run.maintenance(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* Effect.sync(() => {
				queue.renew(worker, LEASE_MS);
				queue.recover();
				for (const id of queue.purge(now - retainMs)) rmSync(join(results, id), { force: true });
				// a replica that died mid-job left its file, and the job's retention has passed
				if (++sweeps % SWEEP_EVERY === 0) sweepSpool(spool, now - retainMs);
			});
		}).pipe(Effect.repeat(Schedule.spaced(LEASE_MS / 3)), Effect.asVoid, Effect.delay(LEASE_MS / 3))
	);

	/**
	 * The caller as its owner id: the API key it sent (each compared in constant time), or the listed client that signed
	 * this request. Undefined for neither, and for a signature that is stale or was sent before.
	 */
	const owner = Effect.fn('Convert.owner')(function* (req: IncomingMessage) {
		const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
		const token = bearer?.[1];
		if (token !== undefined) {
			const d = digest(token);
			return keys.some((k) => timingSafeEqual(k, d)) ? d.toString('hex').slice(0, 32) : undefined;
		}
		const [, at, nonce, signature] =
			/^ML-DSA-65 (\d{1,15})\.([\w-]{16,64})\.([\w-]+)$/.exec(req.headers.authorization ?? '') ??
			[];
		if (at === undefined || nonce === undefined || signature === undefined) return undefined;
		const now = yield* Clock.currentTimeMillis;
		const seenNonce = yield* Cache.has(work.nonces, nonce);
		if (!checkSignedTimestampWindow(now, Number(at), SIGNED_WINDOW_MS, seenNonce)) return undefined;
		const stated = req.headers['x-body-sha256'];
		const text = Buffer.from(
			['convert', req.method, req.url, at, nonce, typeof stated === 'string' ? stated : ''].join(
				'\n'
			)
		);
		const signed = Buffer.from(signature, 'base64url');
		const client = clients.find(({ key }) => verify(null, text, key, signed));
		if (client === undefined) return undefined;
		yield* Cache.set(work.nonces, nonce, true);
		return client.id;
	});

	const send = (
		res: ServerResponse,
		status: number,
		body: unknown,
		headers: Record<string, string> = {}
	) =>
		res
			.writeHead(status, { 'content-type': 'application/json', ...headers })
			.end(JSON.stringify(body));

	const bytesOf = (req: IncomingMessage, limit: number, instead: string) =>
		Effect.callback<Buffer, HttpFailed>((resume) => {
			const chunks: Buffer[] = [];
			let size = 0;
			const cleanup = () => {
				req.off('data', data);
				req.off('end', end);
				req.off('error', error);
				req.off('aborted', aborted);
			};
			const error = (cause: Error) => {
				cleanup();
				resume(Effect.fail(httpFailed(cause)));
			};
			const aborted = () => {
				cleanup();
				resume(Effect.fail(new HttpFailed({ status: 500, message: 'aborted' })));
			};
			const data = (chunk: Buffer) => {
				const charged = chargeByteBudget(size, chunk.length, limit);
				if (!charged.ok) {
					cleanup();
					req.resume();
					resume(
						Effect.fail(
							new HttpFailed({
								status: 413,
								message: `The request is larger than ${limit} bytes${instead}.`
							})
						)
					);
				} else {
					size = charged.nextSeen;
					chunks.push(chunk);
				}
			};
			const end = () => {
				cleanup();
				const bytes = Buffer.concat(chunks);
				// a signature covers the digest its caller stated: a body that is not that one was changed on the way
				resume(
					!(req.headers.authorization ?? '').startsWith('ML-DSA-65 ') ||
						createHash('sha256').update(bytes).digest('hex') === req.headers['x-body-sha256']
						? Effect.succeed(bytes)
						: Effect.fail(
								new HttpFailed({ status: 400, message: 'The body does not match x-body-sha256.' })
							)
				);
			};
			req.on('data', data);
			req.once('end', end);
			req.once('error', error);
			req.once('aborted', aborted);
			return Effect.sync(() => {
				cleanup();
				req.destroy();
			});
		});
	/** A JSON body, held whole in the one process every caller shares: a large file is sent as itself. */
	const body = (req: IncomingMessage, limit: number, instead = '') =>
		bytesOf(req, limit, instead).pipe(
			Effect.flatMap((bytes) =>
				Effect.try({
					try: (): unknown => JSON.parse(bytes.toString('utf8')),
					catch: httpFailed
				})
			)
		);

	/** A request's body streamed to the volume, and its path there: refused unless it is the one its caller named. */
	const received = Effect.fn('Convert.received')(function* (
		req: IncomingMessage,
		sha256?: string,
		limit = maxIngestBytes
	) {
		const path = join(spool, randomUUID()),
			hash = createHash('sha256');
		let keep = false;
		return yield* Effect.gen(function* () {
			yield* Effect.callback<void, HttpFailed>((resume) => {
				const out = createWriteStream(path);
				let size = 0;
				let nextReserveCheck = RESERVE_CHECK_BYTES;
				let settled = false;
				const unlink = () => rmSync(path, { force: true });
				const finish = (effect: Effect.Effect<void, HttpFailed>) => {
					if (settled) return;
					settled = true;
					cleanup();
					resume(effect);
				};
				const ignoreError = () => {};
				const discardAndFinish = (effect: Effect.Effect<void, HttpFailed>) => {
					if (settled) return;
					settled = true;
					cleanup();
					if (out.closed) {
						unlink();
						resume(effect);
						return;
					}
					out.once('error', ignoreError);
					out.once('close', () => {
						unlink();
						resume(effect);
					});
					out.destroy();
				};
				const onDrain = () => req.resume();
				const onReqError = (cause: Error) => {
					discardAndFinish(Effect.fail(httpFailed(cause)));
				};
				const onReqAborted = () => {
					discardAndFinish(Effect.fail(new HttpFailed({ status: 500, message: 'aborted' })));
				};
				const onReqClose = () => {
					if (!req.complete) onReqAborted();
				};
				const onOutError = (cause: Error) => {
					req.destroy();
					discardAndFinish(Effect.fail(httpFailed(cause)));
				};
				const onOutFinish = () => finish(Effect.void);
				const onData = (chunk: Buffer) => {
					const charged = chargeByteBudget(size, chunk.length, limit);
					if (!charged.ok) {
						req.once('error', ignoreError);
						req.resume();
						discardAndFinish(
							Effect.fail(
								new HttpFailed({
									status: 413,
									message: `The request is larger than ${limit} bytes.`
								})
							)
						);
						return;
					}
					size = charged.nextSeen;
					if (size >= nextReserveCheck) {
						nextReserveCheck = size + RESERVE_CHECK_BYTES;
						if (freeBytes() < reserveBytes) {
							req.once('error', ignoreError);
							req.resume();
							discardAndFinish(
								Effect.fail(
									new HttpFailed({
										status: 429,
										message: 'The volume is nearly full.'
									})
								)
							);
							return;
						}
					}
					hash.update(chunk);
					if (!out.write(chunk)) req.pause();
				};
				const onEnd = () => out.end();
				const cleanup = () => {
					req.off('data', onData);
					req.off('end', onEnd);
					req.off('error', onReqError);
					req.off('aborted', onReqAborted);
					req.off('close', onReqClose);
					out.off('drain', onDrain);
					out.off('error', onOutError);
					out.off('finish', onOutFinish);
				};
				req.on('data', onData);
				req.once('end', onEnd);
				req.once('error', onReqError);
				req.once('aborted', onReqAborted);
				req.once('close', onReqClose);
				out.on('drain', onDrain);
				out.once('error', onOutError);
				out.once('finish', onOutFinish);
				return Effect.sync(() => {
					settled = true;
					cleanup();
					if (out.closed) unlink();
					else {
						out.once('error', ignoreError);
						out.once('close', unlink);
						out.destroy();
					}
					req.destroy();
				});
			});
			const read = hash.digest('hex'),
				stated = req.headers['x-body-sha256'];
			// a caller that held the file whole signed its digest: another body was changed on the way
			const other =
				typeof stated === 'string' && stated !== read
					? 'x-body-sha256'
					: sha256 !== undefined && sha256 !== read
						? 'sha256'
						: undefined;
			if (other !== undefined)
				return yield* new HttpFailed({ status: 400, message: `The body does not match ${other}.` });
			keep = true;
			return path;
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					if (!keep) rmSync(path, { force: true });
				})
			)
		);
	});
	/** Whether a file is kept, and then for an hour more. */
	const keeps = (path: string) => {
		const now = new Date();
		try {
			utimesSync(path, now, now);
			return true;
		} catch {
			return false;
		}
	};
	const disconnectedOf = (res: ServerResponse) =>
		Effect.callback<void>((resume) => {
			if (res.destroyed || res.writableEnded) return resume(Effect.void);
			const close = () => resume(Effect.void);
			res.once('close', close);
			return Effect.sync(() => {
				res.off('close', close);
			});
		});

	const watch = (res: ServerResponse, who: string, id: string, withResult: boolean) =>
		Effect.scoped(
			Effect.gen(function* () {
				res.writeHead(200, {
					'content-type': 'text/event-stream',
					'cache-control': 'no-cache',
					'x-accel-buffering': 'no'
				});
				const subscription = yield* PubSub.subscribe(work.events);
				yield* Effect.sync(() => {
					if (!res.writableEnded) res.write(': ping\n\n');
				}).pipe(
					Effect.repeat(Schedule.spaced('15 seconds')),
					Effect.delay('15 seconds'),
					Effect.forkScoped
				);
				let last = '';
				while (!res.destroyed && !res.writableEnded) {
					const job = queue.get(who, id);
					if (!job) return;
					const text = JSON.stringify(job);
					if (text !== last) res.write(`event: job\ndata: ${(last = text)}\n\n`);
					if (settled(job)) {
						const out = withResult ? queue.result(who, id) : undefined;
						if (!out) return;
						const bytes = yield* Effect.tryPromise(() => readFile(join(results, id))).pipe(
							Effect.matchEffect({
								onSuccess: (buf) => Effect.succeed(Option.some(buf)),
								onFailure: (error) =>
									Effect.logWarning(`Failed to read result for job ${id}`, error).pipe(
										Effect.as(Option.none<Buffer>())
									)
							})
						);
						if (Option.isSome(bytes) && !res.destroyed && !res.writableEnded) {
							res.write(
								`event: result\ndata: ${out.mime === 'application/json' ? bytes.value.toString('utf8') : JSON.stringify({ mime: out.mime, to: out.target, bytes: bytes.value.toString('base64') })}\n\n`
							);
						}
						return;
					}
					yield* PubSub.take(subscription).pipe(Effect.timeoutOption(WATCH_MS));
				}
			})
		).pipe(
			Effect.raceFirst(disconnectedOf(res)),
			Effect.ensuring(
				Effect.sync(() => {
					if (!res.writableEnded) res.end();
				})
			)
		);

	const server = createServer((req, res) => {
		run.request(
			Effect.gen(function* () {
				const url = new URL(req.url ?? '/', 'http://convert');
				if (req.method === 'GET' && url.pathname === '/healthz') {
					const isStopping = yield* Ref.get(work.stopping);
					return send(res, isStopping ? 503 : 200, {
						ok: !isStopping,
						queued: queue.depth(),
						running: yield* Ref.get(work.active)
					});
				}
				const who = yield* owner(req);
				if (!who)
					return send(
						res,
						401,
						{
							error:
								'An API key (Authorization: Bearer <key>) or a signed request (Authorization: ML-DSA-65 <ms>.<nonce>.<signature>) is required.'
						},
						{ 'www-authenticate': 'Bearer, ML-DSA-65' }
					);
				if (req.method === 'POST' && url.pathname === '/v1/convert/preview') {
					const preCheck = admitJob({
						kind: 'preview',
						stopping: yield* Ref.get(work.stopping),
						queuedDepth: 0,
						maxQueued,
						freeBytes: reserveBytes,
						reserveBytes,
						hasFreeSlot: true,
						interactive: true
					});
					if (!preCheck.admitted && preCheck.status === 503)
						return send(res, 503, { error: 'This replica is shutting down.' });
					const decoded = Schema.decodeUnknownResult(ConvertBody)(yield* body(req, maxBytes));
					if (Result.isFailure(decoded)) return send(res, 400, { error: decoded.failure.message });
					const { reference, ...request } = decoded.success;
					if (request.to !== 'pdf') return send(res, 400, { error: 'Preview requires PDF.' });
					if (res.destroyed) return;
					const admission = admitJob({
						kind: 'preview',
						stopping: yield* Ref.get(work.stopping),
						queuedDepth: queue.depth(),
						maxQueued,
						freeBytes: reserveBytes,
						reserveBytes,
						hasFreeSlot: true,
						interactive: true
					});
					if (!admission.admitted) {
						return admission.status === 503
							? send(res, 503, { error: 'This replica is shutting down.' })
							: send(
									res,
									429,
									{ error: 'The converter is busy.' },
									{ 'retry-after': String(admission.retryAfterSeconds ?? 5) }
								);
					}
					const ref = reference === undefined ? null : Buffer.from(reference, 'base64');
					let cpuMs = 0;
					const ran = yield* work.slots.withPermitsIfAvailable(1)(
						Ref.update(work.active, (n) => n + 1).pipe(
							Effect.andThen(
								o.convert(request, ref).pipe(
									Effect.provideService(SpentCpu, (ms) => {
										cpuMs += ms;
									}),
									Effect.tap((bytes) =>
										Effect.sync(() => {
											if (!chargeByteBudget(0, bytes.byteLength, PREVIEW_BYTES).ok)
												return send(res, 413, { error: 'The PDF is too large.' });
											res
												.writeHead(200, {
													'content-type': 'application/pdf',
													'content-length': String(bytes.byteLength),
													'x-cpu-ms': String(Math.round(cpuMs)),
													'cache-control': 'private, no-store'
												})
												.end(bytes);
										})
									),
									Effect.raceFirst(disconnectedOf(res))
								)
							),
							Effect.ensuring(Ref.update(work.active, (n) => n - 1))
						)
					);
					if (Option.isNone(ran))
						return send(res, 429, { error: 'The converter is busy.' }, { 'retry-after': '5' });
					yield* pump;
					return;
				}
				const keptFile = /^\/v1\/kept\/([0-9a-f]{64})$/.exec(url.pathname);
				const keptSha = keptFile?.[1];
				if (req.method === 'GET' && keptSha !== undefined)
					return keeps(keptPath(who, keptSha))
						? send(res, 200, { kept: true })
						: send(res, 404, { error: 'not kept' });
				if (req.method === 'PUT' && keptSha !== undefined) {
					const keptAdmission = admitJob({
						kind: 'queue',
						stopping: false,
						queuedDepth: 0,
						maxQueued: 1,
						freeBytes: freeBytes(),
						reserveBytes,
						hasFreeSlot: true,
						interactive: true
					});
					if (!keptAdmission.admitted)
						return send(
							res,
							429,
							{ error: 'The queue is full.' },
							{ 'retry-after': String(keptAdmission.retryAfterSeconds ?? 30) }
						);
					renameSync(yield* received(req, keptSha), keptPath(who, keptSha));
					return send(res, 201, { kept: true });
				}
				if (req.method === 'POST' && url.pathname === '/v1/transform') {
					const admission = admitJob({
						kind: 'queue',
						stopping: yield* Ref.get(work.stopping),
						queuedDepth: queue.depth(),
						maxQueued,
						freeBytes: freeBytes(),
						reserveBytes,
						hasFreeSlot: true,
						interactive: true
					});
					if (!admission.admitted)
						return admission.status === 503
							? send(res, 503, { error: 'This replica is shutting down.' })
							: send(
									res,
									429,
									{ error: 'The queue is full.' },
									{ 'retry-after': String(admission.retryAfterSeconds ?? 30) }
								);
					const asked = Schema.decodeUnknownResult(TransformBody)(yield* body(req, maxBytes));
					if (Result.isFailure(asked)) return send(res, 400, { error: asked.failure.message });
					const files = asked.success.files.map(({ sha256, ...file }) => ({
							...file,
							path: keptPath(who, sha256)
						})),
						missing = files.find(({ path }) => !keeps(path));
					if (missing !== undefined)
						return send(res, 404, { error: `${missing.name} is not kept: send it first.` });
					// someone waits for it: ahead of any bulk read
					const job = queue.submit(
						who,
						'transform',
						JSON.stringify({ ...asked.success, files }),
						null,
						url.searchParams.get('lane') ?? '',
						admission.priority
					);
					yield* pump;
					return yield* watch(res, who, job.id, true);
				}
				// a file as the body, for a job: base64 in JSON cannot hold one past a few hundred MiB
				if (req.method === 'POST' && url.pathname === '/v1/ingest/raw') {
					const rawAdmission = admitJob({
						kind: 'queue',
						stopping: yield* Ref.get(work.stopping),
						queuedDepth: queue.depth(),
						maxQueued,
						freeBytes: freeBytes(),
						reserveBytes,
						hasFreeSlot: true,
						interactive: false
					});
					if (!rawAdmission.admitted)
						return rawAdmission.status === 503
							? send(res, 503, { error: 'This replica is shutting down.' })
							: send(
									res,
									429,
									{ error: 'The queue is full.' },
									{ 'retry-after': String(rawAdmission.retryAfterSeconds ?? 30) }
								);
					const name = url.searchParams.get('name') ?? '',
						mime = url.searchParams.get('mime') ?? '',
						options = url.searchParams.get('options'),
						password = req.headers['x-ingest-password'];
					const decodedOptions =
						options === null
							? Result.succeed({})
							: Schema.decodeUnknownResult(
									Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
								)(options);
					if (Result.isFailure(decodedOptions))
						return send(res, 400, { error: 'Invalid options JSON.' });
					const decodedAsked = Schema.decodeUnknownResult(AudioOptions)({
						...decodedOptions.success,
						...(typeof password === 'string'
							? { password: Buffer.from(password, 'base64').toString('utf8') }
							: {})
					});
					if (Result.isFailure(decodedAsked))
						return send(res, 400, { error: 'Invalid ingest options.' });
					const asked = decodedAsked.success,
						where = route(name, mime);
					if (!where.ok) return send(res, 415, { error: 'unsupported', message: where.message });
					if (where.kind === 'audio' && !o.transcribes)
						return send(res, 503, {
							error: 'unavailable',
							message: 'this converter has no transcription model'
						});
					const sha256 = url.searchParams.get('sha256'),
						keep =
							sha256 !== null &&
							/^[0-9a-f]{64}$/.test(sha256) &&
							(where.reader === 'pdf' || where.reader === 'archive');
					const kept = keep ? keptPath(who, sha256) : undefined;
					const rawLimit = fromDisk(where.reader)
						? maxIngestBytes
						: Math.min(maxIngestBytes, maxMemoryIngestBytes);
					let path = kept ?? '';
					if (kept === undefined || !keeps(kept)) {
						path = yield* received(
							req,
							kept === undefined ? undefined : (sha256 ?? undefined),
							rawLimit
						);
						if (kept !== undefined) {
							renameSync(path, kept);
							path = kept;
						}
					} else req.resume();
					const priorityDecision = admitJob({
						kind: 'queue',
						stopping: false,
						queuedDepth: 0,
						maxQueued: 1,
						freeBytes: reserveBytes,
						reserveBytes,
						hasFreeSlot: true,
						interactive: asked.page !== undefined
					});
					const job = queue.submit(
						who,
						'ingest',
						JSON.stringify({ op: 'ingest', name, mime, spool: path, options: asked }),
						null,
						url.searchParams.get('lane') ?? '',
						// a page looked at waits behind no bulk read of its tenant's
						priorityDecision.admitted ? priorityDecision.priority : 1
					);
					yield* pump;
					return send(res, 202, job, { location: `/v1/jobs/${job.id}` });
				}
				if (
					req.method === 'POST' &&
					(url.pathname === '/v1/jobs' ||
						url.pathname === '/v1/convert' ||
						url.pathname === '/v1/ingest')
				) {
					const jobAdmission = admitJob({
						kind: 'queue',
						stopping: yield* Ref.get(work.stopping),
						queuedDepth: queue.depth(),
						maxQueued,
						freeBytes: freeBytes(),
						reserveBytes,
						hasFreeSlot: true,
						interactive: false
					});
					if (!jobAdmission.admitted)
						return jobAdmission.status === 503
							? send(res, 503, { error: 'This replica is shutting down.' })
							: send(
									res,
									429,
									{ error: 'The queue is full.' },
									{ 'retry-after': String(jobAdmission.retryAfterSeconds ?? 30) }
								);
					const raw = yield* url.pathname === '/v1/ingest'
						? body(
								req,
								Math.min(maxBytes, maxIngestBytes),
								': send a file itself to /v1/ingest/raw'
							)
						: body(req, maxBytes);
					if (url.pathname === '/v1/ingest' || isIngest(raw)) {
						const r = Schema.decodeUnknownResult(IngestBody)(raw);
						if (Result.isFailure(r))
							return send(res, 400, { error: 'The body is { name, mime, bytes (base64) }.' });
						const { bytes: base64, op: _, ...stored } = r.success;
						const where = route(stored.name, stored.mime);
						if (!where.ok) return send(res, 415, { error: 'unsupported', message: where.message });
						const bytes = Buffer.from(base64, 'base64');
						if (bytes.byteLength > maxIngestBytes)
							return send(res, 413, {
								error: `The request is larger than ${maxIngestBytes} bytes.`
							});
						if (where.kind === 'audio' && !o.transcribes)
							return send(res, 503, {
								error: 'unavailable',
								message: 'this converter has no transcription model'
							});
						const path = join(spool, randomUUID());
						yield* Effect.tryPromise({ try: () => writeFile(path, bytes), catch: httpFailed });
						const job = queue.submit(
							who,
							'ingest',
							JSON.stringify({ op: 'ingest', ...stored, spool: path }),
							null
						);
						yield* pump;
						if (url.pathname === '/v1/ingest') return yield* watch(res, who, job.id, true);
						return send(res, 202, job, { location: `/v1/jobs/${job.id}` });
					}
					if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
						return send(res, 400, { error: 'The body is a JSON object.' });
					const decoded = Schema.decodeUnknownResult(ConvertBody)(raw);
					if (Result.isFailure(decoded)) return send(res, 400, { error: decoded.failure.message });
					const { reference, ...request } = decoded.success;
					const job = queue.submit(
						who,
						request.to,
						JSON.stringify(request),
						reference === undefined ? null : Buffer.from(reference, 'base64')
					);
					yield* pump;
					if (url.pathname === '/v1/convert') return yield* watch(res, who, job.id, true);
					return send(res, 202, job, { location: `/v1/jobs/${job.id}` });
				}
				const m = /^\/v1\/jobs\/([0-9a-f-]{36})(\/events|\/result)?$/.exec(url.pathname);
				const id = m?.[1];
				if (req.method !== 'GET' || id === undefined)
					return send(res, 404, { error: 'No such route.' });
				const part = m?.[2];
				const job = queue.get(who, id);
				if (!job) return send(res, 404, { error: 'No such job.' });
				if (part === '/events') return yield* watch(res, who, id, url.searchParams.has('result'));
				if (part === undefined) return send(res, 200, job);
				const out = queue.result(who, id);
				if (!out) return send(res, 409, { error: `The job is ${job.state}.`, job });
				const file = join(results, id);
				res.writeHead(200, {
					'content-type': out.mime,
					'content-length': String(statSync(file).size),
					'content-disposition': `attachment; filename="${id}.${out.mime === 'application/json' ? 'json' : out.target}"`
				});
				yield* Effect.tryPromise({
					try: () => pipeline(createReadStream(file), res),
					catch: httpFailed
				});
			}).pipe(
				Effect.catchCause((cause) =>
					Effect.sync(() => {
						if (res.headersSent) return void res.end();
						const failure = Cause.squash(cause);
						const error = failure instanceof HttpFailed ? failure : httpFailed(failure);
						send(
							res,
							error.status,
							{ error: error.message },
							error.status === 429 ? { 'retry-after': '30' } : {}
						);
					})
				),
				Effect.asVoid
			)
		);
	});

	return {
		server,
		/** Stops claiming, lets running conversions finish (their lease would requeue them anyway), then closes. */
		stop() {
			// Shutdown must outlive the runtime it disposes rather than belong to its scope.
			return Effect.runPromise(
				Effect.flatMap(runtime.contextEffect, (context) =>
					Effect.gen(function* () {
						yield* Ref.set(work.stopping, true);
						yield* Fiber.interrupt(claiming);
						yield* FiberSet.awaitEmpty(work.conversions);
						yield* Fiber.interrupt(leases);
						yield* Effect.callback<void, CloseFailed>((resume) => {
							server.closeAllConnections();
							server.close((error) =>
								resume(
									error === undefined
										? Effect.void
										: Effect.fail(new CloseFailed({ message: error.message }))
								)
							);
						});
						yield* FiberSet.awaitEmpty(work.requests);
					}).pipe(Effect.provideContext(context))
				).pipe(
					Effect.ensuring(
						Fiber.interruptAll([claiming, leases]).pipe(
							Effect.andThen(Effect.sync(() => queue.close()))
						)
					),
					Effect.ensuring(runtime.disposeEffect),
					Effect.uninterruptible
				)
			);
		}
	};
}

// `keygen`: a new client key. The seed stays with the client, which signs with it; the public key goes in
// CONVERT_CLIENT_KEYS.
if (import.meta.main && process.argv[2] === 'keygen') {
	const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-65');
	console.log(
		`credential (keep secret): ${privateKey.export({ format: 'raw-seed' }).toString('base64url')}`
	);
	console.log(
		`CONVERT_CLIENT_KEYS:      ${publicKey.export({ format: 'raw-public' }).toString('base64url')}`
	);
} else if (import.meta.main) {
	const env = process.env;
	const int = (name: string) => (env[name] ? Number(env[name]) : undefined);
	const list = (value: string | undefined) =>
		(value ?? '')
			.split(',')
			.map((k) => k.trim())
			.filter(Boolean);
	const timeoutMs = (int('CONVERT_TIMEOUT_S') ?? 60) * 1000;
	const document = pandoc({ timeoutMs, heap: env['CONVERT_PANDOC_HEAP'] ?? '512m' });
	const executable = env['CONVERT_CHROMIUM_EXECUTABLE'];
	const print = executable ? layoutPdf({ executable, timeoutMs }) : null;
	const concurrency = int('CONVERT_CONCURRENCY');
	const maxQueued = int('CONVERT_MAX_QUEUED');
	const maxBytes = int('CONVERT_MAX_BYTES');
	const maxIngestBytes = int('CONVERT_INGEST_MAX_BYTES');
	const retainS = int('CONVERT_RETAIN_S');
	const svc = service({
		keys: list(env['CONVERT_API_KEYS']),
		clients: list(env['CONVERT_CLIENT_KEYS']),
		database: join(env['CONVERT_DATA'] ?? '/var/lib/convert', 'jobs.db'),
		convert: (request, reference) =>
			request.from === 'layout-html' && print
				? print(request, reference)
				: document(request, reference),
		transform: transformer(timeoutMs),
		ingest: spawned((int('CONVERT_INGEST_TIMEOUT_S') ?? 1800) * 1000),
		transcribes: Boolean(env['CONVERT_AI_API_KEY'] && env['CONVERT_TRANSCRIBE_MODEL']),
		...(concurrency === undefined ? {} : { concurrency }),
		...(maxQueued === undefined ? {} : { maxQueued }),
		...(maxBytes === undefined ? {} : { maxBytes }),
		...(maxIngestBytes === undefined ? {} : { maxIngestBytes }),
		...(retainS === undefined ? {} : { retainMs: retainS * 1000 })
	});
	const port = int('PORT') ?? 8080;
	svc.server.listen(port, () => console.log(`convert listening on :${port}`));
	for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void svc.stop());
}
