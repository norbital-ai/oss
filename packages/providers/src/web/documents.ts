import { createHash } from 'node:crypto';
import { Effect, Schema, Semaphore } from 'effect';
import { FacilityFailure, Port } from '@norbital-ai/host-api';
import { runWorker, upstreamFailure } from '@norbital-ai/host-api/node/worker';

const DOCUMENT_WORKERS = Semaphore.makeUnsafe(4);
const DOCUMENT_WALL_MS = 10_000;
const DOCUMENT_TIMEOUT_MESSAGE = 'Document extraction exceeded ten seconds.';
const failure = (error: unknown) => upstreamFailure(error);
const Extracted = Schema.Struct({
	body: Schema.NonEmptyString,
	pageCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
});
/** The Office worker's structured-clone response; the parent decodes every packet. */
export const OfficeResult = Schema.TaggedUnion({
	Extracted: { body: Extracted.fields.body },
	Failed: { message: Schema.String }
});
/** One answer from a scoped parser worker (`office` or `pdf`); ending the scope terminates it. */
const inWorker = (kind: 'office' | 'pdf', workerData: unknown) =>
	runWorker({
		url: new URL(
			`./${kind}-worker.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`,
			import.meta.url
		),
		workerData,
		maxOldGenerationSizeMb: 128,
		facility: `documents.${kind}`,
		wallMs: DOCUMENT_WALL_MS,
		timeoutMessage: DOCUMENT_TIMEOUT_MESSAGE,
		fallbackError: 'Document extraction failed.',
		unexpectedErrorLabel: `unexpected ${kind} document worker error`,
		earlyExitMessage: 'Document extraction ended without a complete result.'
	});
/** Parser CPU and memory are bounded in a scoped worker; cancelling a request terminates it. */
export const extractDocumentText = Effect.fn('server.extractDocumentText')(function* (
	bytes: Uint8Array,
	contentType: string
) {
	if (bytes.byteLength === 0 || bytes.byteLength > 20 * 1024 * 1024)
		return yield* Effect.fail(
			failure(new Error('Documents must contain between 1 byte and 20 MiB.'))
		);
	const sha256 = createHash('sha256').update(bytes).digest('hex'),
		mime = (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
	const office = [
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
	].includes(mime);
	if (mime !== 'application/pdf' && !office) {
		if (!/^(text\/[\w.+-]+|application\/(csv|json|(?:[\w.-]+\+)?xml))$/.test(mime))
			return yield* Effect.fail(
				failure(new Error('Supported documents are PDF, DOCX, XLSX, text, CSV, JSON and XML.'))
			);
		if (bytes.byteLength > 2 * 1024 * 1024)
			return yield* Effect.fail(failure(new Error('Document text exceeds the 2 MiB limit.')));
		const charset = /charset\s*=\s*["']?([\w-]+)/i;
		const declared =
			contentType.match(charset)?.[1] ??
			(mime === 'text/html'
				? Buffer.from(bytes.subarray(0, 1024))
						.toString('latin1')
						.match(/<meta\b[^>]*>/gi)
						?.map((tag) => tag.match(charset)?.[1])
						.find((value) => value !== undefined)
				: undefined);
		const body = yield* Effect.try({
			try: () => new TextDecoder(declared ?? 'utf-8', { fatal: true }).decode(bytes),
			catch: failure
		});
		if (body.includes('\u0000'))
			return yield* Effect.fail(failure(new Error('Document contains binary data.')));
		return { body, sha256 };
	}
	return yield* DOCUMENT_WORKERS.withPermit(
		Effect.scoped(
			Effect.gen(function* () {
				const result = yield* inWorker(office ? 'office' : 'pdf', office ? { bytes, mime } : bytes);
				const decoded: typeof Extracted.Type = office
					? yield* Effect.gen(function* () {
							const packet = yield* Schema.decodeUnknownEffect(OfficeResult)(result).pipe(
								Effect.mapError(failure)
							);
							if (packet._tag === 'Failed')
								return yield* Effect.fail(
									new FacilityFailure({ kind: 'upstream', message: packet.message })
								);
							return { body: packet.body };
						})
					: yield* Schema.decodeUnknownEffect(Extracted)(result).pipe(Effect.mapError(failure));
				return { ...decoded, sha256 };
			})
		)
	).pipe(Port.call('documents.extract', DOCUMENT_WALL_MS, DOCUMENT_TIMEOUT_MESSAGE));
});
