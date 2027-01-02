// One file read to one answer, then this process ends: the server's `spawned` starts it (job.ts).
import { Effect, Schema } from 'effect';
import { ingester } from './ingest.ts';
import { readTo } from './job.ts';
import { WorkerJob } from './schemas.ts';
import { transcriber } from './transcribe.ts';

const env = process.env,
	apiKey = env['CONVERT_AI_API_KEY'],
	model = env['CONVERT_TRANSCRIBE_MODEL'],
	transcribe =
		apiKey && model
			? transcriber({
					baseUrl: env['CONVERT_AI_BASE_URL'] ?? 'https://openrouter.ai/api/v1',
					apiKey,
					model
				})
			: undefined;
const readStdin = (): Effect.Effect<string, Error> =>
	Effect.tryPromise({
		try: async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of process.stdin)
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			return Buffer.concat(chunks).toString('utf8');
		},
		catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
	});

await Effect.runPromise(
	readStdin().pipe(
		Effect.flatMap((payload) =>
			Schema.decodeUnknownEffect(WorkerJob)(payload).pipe(
				Effect.mapError((failure) => new Error(failure.message))
			)
		),
		Effect.flatMap(readTo(ingester(transcribe ? { transcribe } : {})))
	)
).catch((failure: unknown) => {
	console.error(failure instanceof Error ? failure.message : String(failure));
	process.exit(1);
});
