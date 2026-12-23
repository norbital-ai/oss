// The open-source `ConvertPort` over Norbital Convert (oss/services/convert): document conversion, PDF previews and ingest.
import { Effect, Option, Schedule, Schema, Stream } from 'effect';
import { Base64, Sse } from 'effect/encoding';
import { FacilityFailure, type PortFailure } from './errors.ts';
import {
	CONVERT_TARGETS,
	type ConvertPort,
	type ConvertSource,
	type ConvertTarget,
	HOST_LIMITS,
	type IngestFile,
	type IngestOptions,
	type PreviewPdfOptions
} from './facilities.ts';
import { ingest_answer, type Ingested } from './media.ts';
import { Port } from './port.ts';

/** A converter as Effects: what a host adapts to its `ConvertPort` (`convert`, `preview_pdf`). */
export type DocumentConverter = {
	readonly targets: readonly ConvertTarget[];
	readonly convert: (
		source: ConvertSource,
		to: ConvertTarget,
		options: PreviewPdfOptions & { reference?: Uint8Array }
	) => Effect.Effect<Uint8Array, PortFailure>;
	readonly previewPdf: (
		source: ConvertSource,
		options: PreviewPdfOptions
	) => Effect.Effect<Uint8Array, PortFailure>;
};
type DocumentConverterConfig = {
	readonly url: string;
	readonly key: string;
	readonly fetch?: typeof fetch | undefined;
	/** Told the CPU, in ms, of each settled job and each preview: what a host bills whoever asked for it. */
	readonly onCpu?: ((cpuMs: number) => void) | undefined;
};
const Job = Schema.Struct({
	id: Schema.String,
	state: Schema.Literals(['queued', 'running', 'succeeded', 'failed']),
	error: Schema.NullOr(Schema.String),
	cpuMs: Schema.Number
});
const Refusal = Schema.Struct({ error: Schema.String, message: Schema.String });
type Seen<A> = { job?: typeof Job.Type | undefined; result?: A | undefined };
const failure = (error: unknown) =>
	new FacilityFailure({
		kind: 'upstream',
		message: error instanceof Error ? error.message : 'the converter failed'
	});
const WireJob = Schema.fromJsonString(Job);
const completed = (seen: Seen<unknown>, withResult: boolean) =>
	seen.job?.state === 'failed' ||
	(withResult ? seen.result !== undefined : seen.job?.state === 'succeeded');

const readEvents = <A>(response: Response, seen: Seen<A>, Result?: Schema.Decoder<A>) =>
	Effect.gen(function* () {
		const body = response.body;
		if (!response.ok || body === null) {
			// what a request got wrong is in the answer; without one its status says it
			const refused = yield* Port.attempt('convert', () => response.json()).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }))),
				Effect.option
			);
			return yield* new FacilityFailure({
				kind: 'upstream',
				message: Option.match(refused, {
					onNone: () => `the converter answered ${response.status}`,
					onSome: ({ error }) => error
				}),
				status: response.status
			});
		}
		const result = Result === undefined ? undefined : Schema.fromJsonString(Result);
		yield* Stream.fromReadableStream({ evaluate: () => body, onError: failure }).pipe(
			Stream.decodeText(),
			Stream.pipeThroughChannel(Sse.decode()),
			Stream.mapError(failure),
			Stream.runForEachWhile((event) =>
				Effect.gen(function* () {
					if (event.event === 'job')
						seen.job = yield* Schema.decodeUnknownEffect(WireJob)(event.data);
					else if (event.event === 'result' && result !== undefined)
						seen.result = yield* Schema.decodeUnknownEffect(result)(event.data);
					return !completed(seen, result !== undefined);
				}).pipe(Effect.mapError(failure))
			)
		);
	});

/** A disconnected stream can resume the known job without submitting it again. */
const resumeEvents = <A>(
	config: DocumentConverterConfig,
	seen: Seen<A>,
	Result?: Schema.Decoder<A>
) =>
	Effect.gen(function* () {
		if (completed(seen, Result !== undefined)) return;
		const job = seen.job;
		if (job === undefined) return yield* failure(new Error('the converter returned no job'));
		const url = `${config.url.replace(/\/$/, '')}/v1/jobs/${job.id}/events${Result === undefined ? '' : '?result'}`;
		yield* Port.attempt('convert', (signal) =>
			(config.fetch ?? fetch)(url, { headers: { authorization: `Bearer ${config.key}` }, signal })
		).pipe(
			Effect.flatMap((response) => readEvents(response, seen, Result)),
			Effect.catch((error) => {
				const status = error._tag === 'FacilityFailure' ? error.status : undefined;
				return status !== undefined &&
					status >= 400 &&
					status < 500 &&
					status !== 408 &&
					status !== 429
					? Effect.fail(error)
					: Effect.logWarning(error);
			}),
			Effect.repeat({
				schedule: Schedule.spaced('250 millis'),
				until: () => completed(seen, Result !== undefined)
			})
		);
	});

/**
 * One Convert job over its SSE route: `job` events, then `result` decoded by `Result`. A stream cut after the job's first
 * event resumes from `/v1/jobs/<id>/events?result` until the job settles. A 415 answers `{ unsupported }`, a 503
 * `{ unavailable }`.
 */
const submit = <A>(
	config: DocumentConverterConfig,
	path: string,
	body: unknown,
	Result: Schema.Decoder<A>
) =>
	Effect.gen(function* () {
		const fetcher = config.fetch ?? fetch,
			base = config.url.replace(/\/$/, ''),
			headers = { authorization: `Bearer ${config.key}` };
		const seen: Seen<A> = {};
		let refusal: { readonly unsupported: string } | { readonly unavailable: string } | undefined;
		yield* Port.attempt('convert', (signal) =>
			fetcher(`${base}${path}`, {
				method: 'POST',
				signal,
				headers: { ...headers, 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
		).pipe(
			Effect.flatMap((response) =>
				response.status === 415 || response.status === 503
					? Effect.tryPromise({ try: () => response.json(), catch: failure }).pipe(
							Effect.flatMap(Schema.decodeUnknownEffect(Refusal)),
							Effect.mapError(failure),
							Effect.map((decoded) => {
								refusal =
									response.status === 415
										? { unsupported: decoded.message }
										: { unavailable: decoded.message };
							})
						)
					: readEvents(response, seen, Result)
			),
			Effect.catch((error) =>
				seen.job === undefined ? Effect.fail(error) : Effect.logWarning(error)
			)
		);
		if (refusal !== undefined) return refusal;
		yield* resumeEvents(config, seen, Result);
		config.onCpu?.(seen.job?.cpuMs ?? 0);
		return seen.result === undefined
			? yield* Effect.fail(failure(new Error(seen.job?.error ?? 'the conversion failed')))
			: { result: seen.result };
	});

/** A converter over a Norbital Convert server: document conversion to every target, plus in-memory PDF previews. */
export function document_converter(config: DocumentConverterConfig): DocumentConverter {
	const input = (source: ConvertSource) =>
		'markdown' in source
			? { from: 'markdown', source: source.markdown }
			: 'layout_html' in source
				? { from: 'layout-html', source: source.layout_html }
				: { from: 'html', source: source.html };
	return {
		targets: CONVERT_TARGETS,
		previewPdf: (source, options) =>
			Port.attempt('convert', async (signal) => {
				const response = await (config.fetch ?? fetch)(
					`${config.url.replace(/\/$/, '')}/v1/convert/preview`,
					{
						method: 'POST',
						signal,
						headers: {
							authorization: `Bearer ${config.key}`,
							'content-type': 'application/json'
						},
						body: JSON.stringify({ ...input(source), ...options, to: 'pdf' })
					}
				);
				if (
					!response.ok ||
					response.headers.get('content-type') !== 'application/pdf' ||
					Number(response.headers.get('content-length')) > HOST_LIMITS.crossingBytes
				) {
					await response.body?.cancel();
					throw new Error(`The PDF preview service answered ${response.status}.`);
				}
				config.onCpu?.(Number(response.headers.get('x-cpu-ms')));
				return new Uint8Array(await response.arrayBuffer());
			}),
		convert: (source, to, options) =>
			submit(
				config,
				'/v1/convert',
				{
					...input(source),
					to,
					...(options.page === undefined ? {} : { page: options.page }),
					...(options.landscape === undefined ? {} : { landscape: options.landscape }),
					...(options.reference === undefined
						? {}
						: { reference: Base64.encode(options.reference) })
				},
				Schema.Struct({ bytes: Schema.Uint8ArrayFromBase64 })
			).pipe(
				Effect.flatMap((answer) =>
					'result' in answer
						? Effect.succeed(answer.result.bytes)
						: Effect.fail(
								failure(
									new Error('unsupported' in answer ? answer.unsupported : answer.unavailable)
								)
							)
				)
			)
	};
}

/** Whether Convert still holds a caller's file by its digest. */
const isKept = (config: DocumentConverterConfig, sha256: string) =>
	Port.attempt('convert', (signal) =>
		(config.fetch ?? fetch)(`${config.url.replace(/\/$/, '')}/v1/kept/${sha256}`, {
			headers: { authorization: `Bearer ${config.key}` },
			signal
		})
	).pipe(Effect.map((response) => response.ok));
const unresolved = () => FacilityFailure.invalid('Resolve the stored file to bytes first.');
/** A body `fetch` sends: a streamed one is half duplex (Node requires saying so). */
const sent = (body: Uint8Array | ReadableStream<Uint8Array>) =>
	body instanceof Uint8Array
		? { body: new Uint8Array(body) }
		: Object.assign({ body }, { duplex: 'half' });
/** Sends a file Convert does not hold, for any later job to name. */
const keep = (config: DocumentConverterConfig, { sha256, bytes }: IngestFile) =>
	Effect.gen(function* () {
		if (bytes === undefined) return yield* unresolved();
		if (yield* isKept(config, sha256)) {
			if (bytes instanceof ReadableStream) yield* Port.attempt('convert', () => bytes.cancel());
			return;
		}
		const response = yield* Port.attempt('convert', (signal) =>
			(config.fetch ?? fetch)(`${config.url.replace(/\/$/, '')}/v1/kept/${sha256}`, {
				method: 'PUT',
				signal,
				headers: {
					authorization: `Bearer ${config.key}`,
					'content-type': 'application/octet-stream'
				},
				...sent(bytes)
			})
		);
		if (!response.ok)
			return yield* failure(new Error(`the converter answered ${response.status} to a file`));
	});
const WireTransformed = Schema.Struct({
	files: Schema.Array(Schema.Struct({ name: Schema.String, bytes: Schema.Uint8ArrayFromBase64 })),
	log: Schema.String
});
/** `ConvertPort.transform` over Norbital Convert, whose refusal (ffmpeg's own words) is the failure's message. */
export function file_transformer(
	config: DocumentConverterConfig
): Required<Pick<ConvertPort, 'transform'>> {
	return {
		transform: (files, how, signal) =>
			Effect.runPromise(
				Effect.forEach(files, (file) => keep(config, file), { concurrency: 4, discard: true }).pipe(
					Effect.andThen(
						submit(
							config,
							`/v1/transform?lane=${encodeURIComponent(files[0]?.lane ?? '')}`,
							{ files: files.map(({ name, mime, sha256 }) => ({ name, mime, sha256 })), ...how },
							WireTransformed
						)
					),
					Effect.flatMap((answer) =>
						'result' in answer
							? Effect.succeed(answer.result)
							: Effect.fail(failure(new Error('the converter answered no files')))
					)
				),
				{ signal }
			)
	};
}

const WireIngest = ingest_answer(Schema.Uint8ArrayFromBase64);
const WireResult = Schema.fromJsonString(WireIngest);

/**
 * Follow job progress over SSE, then fetch the result separately since it may exceed one event. A 415 answers
 * `{ unsupported }`, a 503 `{ unavailable }`.
 */
const ingestJob = (
	config: DocumentConverterConfig,
	file: {
		readonly name: string;
		readonly mime: string;
		readonly sha256?: string;
		readonly lane?: string;
	},
	bytes: Uint8Array | ReadableStream<Uint8Array>,
	{ password, ...options }: IngestOptions
) =>
	Effect.gen(function* () {
		const fetcher = config.fetch ?? fetch,
			base = config.url.replace(/\/$/, ''),
			headers = { authorization: `Bearer ${config.key}` };
		const answered = (response: Response) =>
			response.ok
				? Effect.void
				: Effect.fail(failure(new Error(`the converter answered ${response.status}`)));
		const job = (response: Response) =>
			Effect.tryPromise({ try: () => response.json(), catch: failure }).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Job)),
				Effect.mapError(failure)
			);
		// a file read from Convert's disk stays there a while: a page, or an archive's listing and entries, does not send it
		// all again
		const sha256 =
			file.sha256 !== undefined &&
			('page' in options ||
				'pictures' in options ||
				'entry' in options ||
				/\.(zip|tar|tgz|gz)$/i.test(file.name))
				? file.sha256
				: undefined;
		const kept = sha256 !== undefined && (yield* isKept(config, sha256));
		const body = kept ? new Uint8Array() : bytes;
		if (kept && bytes instanceof ReadableStream)
			yield* Port.attempt('convert', () => bytes.cancel());
		const query = new URLSearchParams({
			name: file.name,
			mime: file.mime,
			options: JSON.stringify(options),
			...(sha256 === undefined ? {} : { sha256 }),
			...(file.lane === undefined ? {} : { lane: file.lane })
		});
		const posted = yield* Port.attempt('convert', (signal) =>
			fetcher(`${base}/v1/ingest/raw?${query}`, {
				method: 'POST',
				signal,
				headers: {
					...headers,
					'content-type': 'application/octet-stream',
					// a header, never the URL a log keeps
					...(password === undefined ? {} : { 'x-ingest-password': Base64.encode(password) })
				},
				...sent(body)
			})
		);
		if (posted.status === 415 || posted.status === 503) {
			const refusal = yield* Effect.tryPromise({ try: () => posted.json(), catch: failure }).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Refusal)),
				Effect.mapError(failure)
			);
			return posted.status === 415
				? { unsupported: refusal.message }
				: { unavailable: refusal.message };
		}
		yield* answered(posted);
		const started = yield* job(posted);
		const seen: Seen<never> = { job: started };
		yield* resumeEvents(config, seen);
		config.onCpu?.(seen.job?.cpuMs ?? 0);
		if (seen.job?.state === 'failed')
			return yield* Effect.fail(failure(new Error(seen.job.error ?? 'the conversion failed')));
		const done = yield* Port.attempt('convert', (signal) =>
			fetcher(`${base}/v1/jobs/${started.id}/result`, { headers, signal })
		);
		yield* answered(done);
		const text = yield* Effect.tryPromise({ try: () => done.text(), catch: failure });
		return {
			result: yield* Schema.decodeUnknownEffect(WireResult)(text).pipe(Effect.mapError(failure))
		};
	});

/**
 * `ConvertPort.ingest` over Norbital Convert's job routes: a host constructs it from Convert's URL and key. A 415
 * answers `{ unsupported }`, and a converter with no transcription model rejects audio as `unavailable`. A password travels as
 * the `x-ingest-password` header, never the URL. Its CPU is told to `onCpu`; audio's `meta.usage` is its model calls,
 * which the host meters once per call id. The host must resolve a stored key to bytes first.
 */
export function document_ingester(
	config: DocumentConverterConfig
): Required<Pick<ConvertPort, 'ingest'>> {
	return {
		ingest: (file, options, signal) =>
			Effect.runPromise(
				(file.bytes === undefined
					? Effect.fail(unresolved())
					: ingestJob(config, file, file.bytes, options)
				).pipe(
					Effect.flatMap(
						(
							answer
						): Effect.Effect<
							Ingested | { readonly unsupported: string },
							| FacilityFailure
							| { readonly kind: 'unavailable'; readonly facility: string; readonly reason: string }
						> =>
							'result' in answer
								? Effect.succeed(answer.result)
								: 'unsupported' in answer
									? Effect.succeed({ unsupported: answer.unsupported })
									: // the port ABI's thrown FacilityError (`Port.fromPromise` answers it as `Unavailable`)
										Effect.fail({
											kind: 'unavailable',
											facility: 'convert.ingest',
											reason: answer.unavailable
										})
					)
				),
				{ signal }
			)
	};
}
