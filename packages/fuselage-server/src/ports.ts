import { Clock, Effect, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { createHash, createHmac, randomUUIDv7 } from 'node:crypto';
import {
	type AiResponse,
	decisions_system_1,
	type Facilities,
	FacilityFailure,
	type GeoHit,
	type Point,
	Port,
	type PortFailure,
	structured_system_1
} from '@norbital-ai/host-api';
import { download_media } from '@norbital-ai/host-api/node';
import {
	ai_models,
	open_ai_embeddings,
	open_router_chat,
	type ModelCatalogue
} from '@norbital-ai/providers/openrouter';
import type { FilesStore } from './files.ts';
import type { HostSettings, Sys1Provider } from './host.ts';

/** S3-compatible SigV4, with a provider-requested signed URL expiry. */
export const s3Files: (
	endpoint: string,
	credential: string,
	downloads?: NonNullable<Parameters<typeof download_media>[2]>
) => Effect.Effect<FilesStore, FacilityFailure, HttpClient.HttpClient> = Effect.fn('server.s3Files')(function* (
	endpoint: string,
	credential: string,
	downloads: NonNullable<Parameters<typeof download_media>[2]> = {}
) {
	const client = yield* HttpClient.HttpClient;
	const base = new URL(endpoint);
	const region = base.searchParams.get('region') ?? 'us-east-1';
	base.search = '';
	const colon = credential.indexOf(':');
	if (colon <= 0 || colon >= credential.length - 1)
		return yield* Effect.fail(
			FacilityFailure.invalid('S3 files credential must be formatted as <access key id>:<secret>.')
		);
	const [id, secret] = [credential.slice(0, colon), credential.slice(colon + 1)];
	const object = (key: string) => {
		if (!/^[\w-]+(\.\w+)?$/.test(key)) throw new Error('not a file key');
		return new URL(`${base.pathname.replace(/\/$/, '')}/${key}`, base);
	};
	const signed = (
		method: string,
		url: URL,
		headers: { [k: string]: string },
		payload: string,
		now: number,
		presign?: number
	) => {
		const t = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, ''),
			day = t.slice(0, 8),
			scope = `${day}/${region}/s3/aws4_request`;
		const h: { [k: string]: string } = { host: url.host, ...headers };
		if (presign === undefined)
			Object.assign(h, { 'x-amz-content-sha256': payload, 'x-amz-date': t });
		const names = Object.keys(h).sort(),
			signedHeaders = names.join(';');
		if (presign !== undefined)
			for (const [k, v] of Object.entries({
				'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
				'X-Amz-Credential': `${id}/${scope}`,
				'X-Amz-Date': t,
				'X-Amz-Expires': String(presign),
				'X-Amz-SignedHeaders': signedHeaders
			}))
				url.searchParams.set(k, v);
		const enc = (x: string) =>
			encodeURIComponent(x).replace(
				/[!'()*]/g,
				(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
			);
		const query = [...url.searchParams]
			.map(([k, v]) => `${enc(k)}=${enc(v)}`)
			.sort()
			.join('&');
		const request = [
			method,
			url.pathname,
			query,
			names.map((n) => `${n}:${(h[n] ?? '').trim()}\n`).join(''),
			signedHeaders,
			payload
		].join('\n');
		const hmac = (k: Buffer | string, x: string) => createHmac('sha256', k).update(x).digest();
		const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 's3'), 'aws4_request');
		const signature = hmac(
			key,
			['AWS4-HMAC-SHA256', t, scope, createHash('sha256').update(request).digest('hex')].join('\n')
		).toString('hex');
		if (presign !== undefined) {
			url.searchParams.set('X-Amz-Signature', signature);
			return h;
		}
		return {
			...h,
			authorization: `AWS4-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
		};
	};
	const call = Effect.fn('s3.request')(function* (
		method: 'PUT' | 'GET' | 'DELETE' | 'POST',
		key: string,
		body?: Uint8Array,
		mime?: string,
		query: Readonly<Record<string, string>> = {}
	) {
		const url = yield* Effect.try({
				try: () => {
					const target = object(key);
					for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
					return target;
				},
				catch: Port.failure('files')
			}),
			payload = createHash('sha256')
				.update(body ?? new Uint8Array())
				.digest('hex');
		const headers = signed(
			method,
			url,
			mime === undefined ? {} : { 'content-type': mime },
			payload,
			yield* Clock.currentTimeMillis
		);
		delete headers['host'];
		let request = HttpClientRequest.make(method)(url.href, { headers });
		if (body !== undefined) request = HttpClientRequest.bodyUint8Array(request, body, mime);
		const response = yield* client.execute(request).pipe(Effect.mapError(Port.failure('files')));
		if (response.status >= 400 && !(method === 'DELETE' && response.status === 404))
			return yield* Effect.fail(
				Port.failure('files')(
					new Error(
						`The files store answered ${response.status} to ${method}: ${(yield* response.text.pipe(Effect.mapError(Port.failure('files')))).slice(0, 300)}`
					)
				)
			);
		return response;
	});
	const store: FilesStore = {
		put: (bytes, meta) =>
			Effect.gen(function* () {
				const key = randomUUIDv7();
				yield* call('PUT', key, bytes, meta.mime);
				return {
					key,
					bytes: bytes.byteLength,
					sha256: createHash('sha256').update(bytes).digest('hex'),
					mime: meta.mime
				};
			}),
		get: (key, max) =>
			Effect.gen(function* () {
				const response = yield* call('GET', key);
				if (Number(response.headers['content-length'] ?? 0) > max)
					return yield* Effect.fail(
						Port.failure('files')(new Error(`The file is larger than ${max} bytes`))
					);
				const bytes = new Uint8Array(
					yield* response.arrayBuffer.pipe(Effect.mapError(Port.failure('files')))
				);
				if (bytes.byteLength > max)
					return yield* Effect.fail(
						Port.failure('files')(new Error(`The file is larger than ${max} bytes`))
					);
				return bytes;
			}),
		url: (key, expiresInS) =>
			Effect.gen(function* () {
				const url = yield* Effect.try({ try: () => object(key), catch: Port.failure('files') });
				signed('GET', url, {}, 'UNSIGNED-PAYLOAD', yield* Clock.currentTimeMillis, expiresInS);
				return url.href;
			}),
		remove: (key) => call('DELETE', key).pipe(Effect.asVoid),
		// a multipart upload, a part at a time: a download never holds the whole file
		download: (url) =>
			download_media(
				url,
				{
					begin: (mime) =>
						Effect.gen(function* () {
							const key = randomUUIDv7();
							const answer = yield* (yield* call('POST', key, undefined, mime, {
								uploads: ''
							})).text.pipe(Effect.mapError(Port.failure('files')));
							const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(answer)?.[1];
							if (uploadId === undefined)
								return yield* Effect.fail(
									Port.failure('files')(new Error('The files store began no upload.'))
								);
							const etags: string[] = [];
							return { key, id: uploadId, etags };
						}),
					part: (upload, bytes) =>
						Effect.gen(function* () {
							const response = yield* call('PUT', upload.key, bytes, undefined, {
								partNumber: String(upload.etags.length + 1),
								uploadId: upload.id
							});
							const etag = response.headers['etag'];
							if (etag === undefined)
								return yield* Effect.fail(
									Port.failure('files')(
										new Error('The files store answered a part without its ETag.')
									)
								);
							upload.etags.push(etag);
						}),
					complete: (upload) =>
						Effect.gen(function* () {
							const parts = upload.etags
								.map(
									(etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${etag}</ETag></Part>`
								)
								.join('');
							const answer = yield* (yield* call(
								'POST',
								upload.key,
								new TextEncoder().encode(
									`<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`
								),
								'application/xml',
								{ uploadId: upload.id }
							)).text.pipe(Effect.mapError(Port.failure('files')));
							// S3 may answer 200 and put its failure in the body
							if (answer.includes('<Error>'))
								return yield* Effect.fail(
									Port.failure('files')(
										new Error(
											`The files store did not complete the upload: ${answer.slice(0, 300)}`
										)
									)
								);
							return upload.key;
						}),
					abort: (upload) =>
						call('DELETE', upload.key, undefined, undefined, { uploadId: upload.id }).pipe(
							Effect.tapCause(Effect.logWarning),
							Effect.ignore
						)
				},
				downloads
			)
	};
	return store;
});
export type Endpoint = { readonly endpoint: string; readonly credential?: string | undefined };
type Run = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	options?: { readonly signal?: AbortSignal | undefined }
) => Promise<A>;
/** What `openAi` provides of the intelligence group. */
export type OpenAiMembers = Pick<Facilities['intelligence'], 'system1' | 'system2'>;
/**
 * System 1 and System 2 over OpenAI-compatible endpoints. `listing` is the `sys_2` endpoint's:
 * the models members may pick and their prices, which charge a call its endpoint reports no cost for.
 */
export const openAi = Effect.fn('server.openAi')(function* (
	endpoints: { readonly sys1: Sys1Provider; readonly sys2: Endpoint },
	config: { readonly sys1: string; readonly sys2: { readonly [modelClass: string]: string } },
	declared: readonly string[],
	run: Run,
	listing: ModelCatalogue
) {
	if (config.sys1.trim() === '')
		return yield* Effect.fail(
			FacilityFailure.invalid('AI_SYS_1 requires a non-empty ai.sys1 model id.')
		);
	const sys2Default = config.sys2['default'] ?? Object.values(config.sys2)[0];
	if (sys2Default === undefined || sys2Default.trim() === '')
		return yield* Effect.fail(
			FacilityFailure.invalid('AI_SYS_2 requires at least one ai.sys2 model id.')
		);
	const listed = ai_models(listing),
		price = (id: string) => [...listed.sys_2, ...listed.sys_1].find((model) => model.id === id)?.price,
		named = (ids: readonly string[], models: readonly { readonly id: string }[]) =>
			ids.filter((id) => id !== '' && !models.some((model) => model.id === id)).map((id) => ({ id, label: id }));
	const client = yield* HttpClient.HttpClient;
	const system1 =
		endpoints.sys1.provider === 'decisions' || endpoints.sys1.provider === 'openai-decisions'
			? decisions_system_1(
					{
						url: endpoints.sys1.endpoint,
						...(endpoints.sys1.provider === 'openai-decisions'
							? { format: 'openai' as const }
							: {}),
						model: config.sys1,
						api_key: endpoints.sys1.credential
					},
					{ http_client: client }
				)
			: structured_system_1(
					open_router_chat(
						{
							endpoint: endpoints.sys1.endpoint,
							...(endpoints.sys1.credential === undefined
								? {}
								: { credential: endpoints.sys1.credential }),
							models: { sys_1: config.sys1 },
							price
						},
						{ http_client: client }
					),
					'sys_1'
				);
	const chat = open_router_chat(
		{
			endpoint: endpoints.sys2.endpoint,
			...(endpoints.sys2.credential === undefined
				? {}
				: { credential: endpoints.sys2.credential }),
			models: config.sys2,
			price
		},
		{ http_client: client }
	);
	const mapped = declared.filter((name) => config.sys2[name] !== undefined);
	// a structured sys_1 on the sys_2 endpoint may decide with any listed model; the Decisions API only with its own
	const deciders =
		endpoints.sys1.provider !== 'decisions' &&
		endpoints.sys1.provider !== 'openai-decisions' &&
		endpoints.sys1.endpoint === endpoints.sys2.endpoint
			? listed.sys_1
			: [];
	const members: OpenAiMembers = {
		system1: {
			ask: (request, signal, model) => run(system1.ask(request, model), { signal }),
			catalog: async () => ({
				models: [...named([config.sys1], deciders), ...deciders],
				default: config.sys1
			}),
			...(system1.maxChoices === undefined ? {} : { max_choices: system1.maxChoices })
		},
		system2: {
			models: mapped,
			catalog: async () => ({
				models: [...named(Object.values(config.sys2), listed.sys_2), ...listed.sys_2],
				default: sys2Default
			}),
			infer: (request, signal, onDelta, onProgress) =>
				run(
					Effect.gen(function* () {
						let answer: AiResponse | undefined;
						yield* Stream.runForEach(chat(request), (event) =>
							Effect.sync(() => {
								if (event._tag === 'Delta') onDelta?.(event.text);
								else if (event._tag === 'Progress') onProgress?.(event.reasoning);
								else answer = event.response;
							})
						);
						if (answer === undefined)
							return yield* Effect.fail(
								Port.failure('ai')(new Error('the model stream ended without a response'))
							);
						return answer;
					}),
					{ signal }
				)
		}
	};
	return members;
});
/** Embeddings over an OpenAI-compatible `/embeddings` endpoint, independent of `sys_1`/`sys_2`. */
export const openAiEmbed = Effect.fn('server.openAiEmbed')(function* (
	endpoint: Endpoint,
	models: HostSettings['ai']['embed'],
	files: FilesStore['get'],
	run: Run
): Effect.fn.Return<
	Facilities['intelligence']['embed'],
	never,
	HttpClient.HttpClient | SecureRandom.SecureRandom
> {
	const context = yield* Effect.context<HttpClient.HttpClient | SecureRandom.SecureRandom>();
	const embeddings = open_ai_embeddings({
		files,
		base_url: endpoint.endpoint,
		...(endpoint.credential === undefined ? {} : { api_key: endpoint.credential }),
		model: (name) => {
			const model = models[name] ?? (name === 'default' ? Object.values(models)[0] : undefined);
			return model === undefined
				? undefined
				: typeof model === 'string'
					? { id: model, batch: 1 }
					: { id: model.model, batch: model.inputs ?? 1 };
		}
	});
	return {
		embed: (inputs, name, signal, dimensions) =>
			run(embeddings(inputs, name, dimensions).pipe(Effect.provide(context)), { signal })
	};
});
const Hit = Schema.Struct({
	lat: Schema.String,
	lon: Schema.String,
	name: Schema.optionalKey(Schema.String),
	display_name: Schema.String
});
/** A geocoder as Effects: the host serves it as its `GeocoderPort`. */
export type GeoStore = {
	readonly search: (query: string) => Effect.Effect<readonly GeoHit[], PortFailure>;
	readonly reverse: (point: Point) => Effect.Effect<GeoHit | null, PortFailure>;
};
export const nominatim: (
	endpoint: string
) => Effect.Effect<GeoStore, never, HttpClient.HttpClient> = Effect.fn('server.nominatim')(function* (
	endpoint: string
): Effect.fn.Return<GeoStore, never, HttpClient.HttpClient> {
	const client = yield* HttpClient.HttpClient;
	const base = endpoint.replace(/\/$/, '');
	const hit = (value: typeof Hit.Type) => ({
		point: { lat: Number(value.lat), lng: Number(value.lon) },
		label: value.name || value.display_name,
		address: value.display_name
	});
	const get = <A>(path: string, schema: Schema.Decoder<A>) =>
		client
			.execute(
				HttpClientRequest.get(`${base}${path}`, { headers: { 'user-agent': 'fuselage-server' } })
			)
			.pipe(
				Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
				Effect.mapError(Port.failure('geo'))
			);
	const geo: GeoStore = {
		search: (query) =>
			get(`/search?format=jsonv2&limit=5&q=${encodeURIComponent(query)}`, Schema.Array(Hit)).pipe(
				Effect.map((rows) => rows.map(hit))
			),
		reverse: (point) =>
			get(
				`/reverse?format=jsonv2&lat=${point.lat}&lon=${point.lng}`,
				Schema.Union([Hit, Schema.Struct({ error: Schema.String })])
			).pipe(Effect.map((value) => ('error' in value ? null : hit(value))))
	};
	return geo;
});
