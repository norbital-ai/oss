/// <reference types="node" />
// Image decoding for same-graph hosts (`ImagesPort`): one worker per call (image-worker.ts), never on the host's
// event loop; the worker is bounded here too, since the host owns its CPU and heap whatever engine asks.
import { Effect, Schema, Semaphore } from 'effect';
import {
	HOST_LIMITS,
	type ImageCrop as CropBox,
	ImageMetadataSchema,
	type ImagePreviewMime,
	type ImagesPort
} from '../index.ts';
import { runWorker, upstreamFailure, WorkerCpu } from './worker.ts';

const failed = (error: unknown) => upstreamFailure(error, 'the image worker failed');
const bytesSchema = Schema.declare(
	(value: unknown): value is Uint8Array => value instanceof Uint8Array
);
export const ImagePreviewSize = Schema.Literals([64, 512, 1024]);
export const ImageCrop = Schema.Struct({
	left: Schema.Number,
	top: Schema.Number,
	right: Schema.Number,
	bottom: Schema.Number,
	min_edge: Schema.optionalKey(Schema.Number),
	jpeg: Schema.optionalKey(Schema.Literal(true))
});
const ImagePreviewSchema = Schema.Struct({
	bytes: bytesSchema,
	mime: Schema.String,
	derived: Schema.Boolean
});
const IMAGE_WORKERS = Semaphore.makeUnsafe(4);

type ImageJobOptions =
	| { readonly kind: 'facts' }
	| { readonly kind: 'jpeg'; readonly maxEdge: number }
	| { readonly kind: 'crop'; readonly crop: CropBox }
	| {
			readonly kind: 'preview';
			readonly maxEdge: typeof ImagePreviewSize.Type;
			readonly mime: ImagePreviewMime;
	  };

const image = <A>(bytes: Uint8Array, options: ImageJobOptions, decoder: Schema.Decoder<A>) =>
	IMAGE_WORKERS.withPermit(
		Effect.scoped(
			Effect.gen(function* () {
				if (bytes.byteLength > HOST_LIMITS.storedFileBytes)
					return yield* Effect.fail(
						failed(new Error('the image exceeds the stored file size limit'))
					);
				const answer = yield* runWorker({
					url: new URL(
						'./image-worker' + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'),
						import.meta.url
					),
					workerData: { bytes, ...options },
					maxOldGenerationSizeMb: 256,
					facility: 'files.image',
					wallMs: HOST_LIMITS.callMs.image,
					fallbackError: 'the image worker failed',
					unexpectedErrorLabel: 'unexpected image worker error',
					earlyExitMessage: 'the image worker ended without an answer'
				});
				return yield* Schema.decodeUnknownEffect(decoder)(answer).pipe(
					Effect.mapError(() => failed(new Error('the image worker returned an invalid answer')))
				);
			})
		)
	);

/**
 * An `ImagesPort` for Node hosts: facts, JPEG, crop and preview, each in a memory-capped worker under the image wall,
 * whose CPU is told to `onCpu`.
 */
export const make_images_port = (onCpu: (nanos: bigint) => void): ImagesPort => {
	const run = <A>(work: Effect.Effect<A, unknown>, signal: AbortSignal) =>
		Effect.runPromise(work.pipe(Effect.provideService(WorkerCpu, onCpu)), { signal });
	return {
		facts: (bytes, signal) => run(image(bytes, { kind: 'facts' }, ImageMetadataSchema), signal),
		jpeg: (bytes, maxEdge, signal) =>
			run(image(bytes, { kind: 'jpeg', maxEdge }, bytesSchema), signal),
		crop: (bytes, crop, signal) => run(image(bytes, { kind: 'crop', crop }, bytesSchema), signal),
		preview: (bytes, mime, maxEdge, signal) =>
			run(image(bytes, { kind: 'preview', maxEdge, mime }, ImagePreviewSchema), signal)
	};
};
/** The one for a host that bills nobody. */
export const images_port: ImagesPort = make_images_port(() => {});
