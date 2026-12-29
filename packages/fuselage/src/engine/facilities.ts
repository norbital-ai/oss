import { Clock, Effect, Layer, Option, Schema } from 'effect';
import {
	BrowserStepSchema,
	CONVERT_MIME,
	CONVERT_TARGETS,
	type ConvertSource,
	DecisionRequestSchema,
	type Downloaded,
	type EmbedInput,
	FacilityFailure,
	type IngestOptions,
	PAPER_SIZES,
	Port,
	type PortFailure,
	type PreviewPdfOptions,
	uuidv7
} from '@norbital-ai/host-api';
import type { Json } from '../decl/values.ts';
import {
	LIMITS,
	cross_failure,
	facility_wall_ms,
	port_failure,
	type CrossAnswer
} from './contracts.ts';
import type { EngineManifest } from './manifest.ts';
import { TenantDb, type TenantDbShape } from './db/tenant-db.ts';
import { Ai, Browser, Convert, Files, Geo, Images, WebRead } from './ports.ts';
import { Decisions, Facilities, Manifest, type FacilityCall } from './services.ts';
import { image_facts, image_jpeg } from './files/image.ts';
import { size_bytes } from './callables/upload.ts';
import { sha256_hex } from '@norbital-ai/store';
import { MODEL_FILES, type ModelFile } from './agent/ai.ts';
import { infer_facility } from './agent/infer.ts';
import { indexOf, route, sheetsOf, transcriptOf } from './agent/ingest.ts';
import { attachmentMime } from '../protocol/attachments.ts';
import { PATHS } from '../protocol/wire.ts';

const BrowserSteps = Schema.Array(BrowserStepSchema);

const FileRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	mime: Schema.String,
	size: Schema.Number,
	key: Schema.String,
	sha256: Schema.String,
	field: Schema.String
});
type FileRow = typeof FileRow.Type;
const PutOptions = Schema.Struct({ name: Schema.String, mime: Schema.String, for: Schema.String });
/** A FileRef as a facility takes it: its `id` names the stored file. */
export const Reference = Schema.Struct({ id: Schema.String });
/** `files.image` options: with `jpeg`, a JPEG copy no larger than `max_edge` is stored; without, the image's facts. */
export const ImageOptions = Schema.Struct({
	jpeg: Schema.optionalKey(
		Schema.Struct({ max_edge: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 8192 })) })
	)
});
/** `ai.embed` inputs: text, or stored files by FileRef. */
export const EmbedInputs = Schema.Array(
	Schema.Union([
		Schema.String,
		Schema.Struct({ id: Schema.String, name: Schema.String, mime: Schema.String })
	])
);
const answered = (value: Json): CrossAnswer => ({ ok: true, value });
/** `ctx.ai.sys_2.task` outside a queued run. */
export const TASK_NEEDS_RUN = cross_failure(
	'invalid_input',
	'ctx.ai.sys_2.task starts in a queued run only.'
);
const wireError = (error: PortFailure): CrossAnswer => ({ ok: false, error: port_failure(error) });
const decode = <A>(schema: Schema.Decoder<A>, value: unknown, message: string) =>
	Schema.decodeUnknownEffect(schema)(value).pipe(
		Effect.mapError(() => FacilityFailure.invalid(message))
	);
const databaseFailure = (error: unknown) =>
	new FacilityFailure({
		kind: 'upstream',
		message: error instanceof Error ? error.message : 'a stored file could not be read'
	});
const refOf = (row: FileRow): Json => ({
	id: row.id,
	name: row.name,
	mime: row.mime,
	bytes: row.size,
	sha256: row.sha256
});
const stored_file = (db: TenantDbShape, id: string) =>
	db
		.one(FileRow, {
			text: `SELECT id, name, mime, size, key, sha256, coalesce(field, '') AS field FROM sys_file WHERE id = $1`,
			params: [id]
		})
		.pipe(
			Effect.mapError(databaseFailure),
			Effect.flatMap((row) =>
				Option.isNone(row)
					? Effect.fail(FacilityFailure.invalid(`no file '${id}'`))
					: Effect.succeed(row.value)
			)
		);

const stored_bytes = ({ files }: Pick<FacilityPorts, 'files'>, row: FileRow) =>
	files.get(row.key, LIMITS.storedFileBytes).pipe(Port.call('files', LIMITS.callMs.other));

/** What Convert reads from a stored file. */
const ingested = Effect.fnUntraced(function* (
	ports: Pick<FacilityPorts, 'files' | 'convert'>,
	row: FileRow,
	options: IngestOptions
) {
	if (ports.convert.ingest === undefined)
		return yield* Port.unavailable('convert.ingest', 'the host provides no ingest');
	const { sha256, name, mime } = row;
	const got = yield* ports.convert.ingest(
		{ sha256, name, mime, bytes: yield* stored_bytes(ports, row) },
		options
	);
	return 'unsupported' in got
		? yield* new FacilityFailure({ kind: 'unsupported', message: got.unsupported })
		: got;
});

/**
 * A stored file as the parts a model reads: an image or text itself, any other what Convert reads from it (a document's
 * text with its pictures, a workbook's rows, a recording's words). One that cannot be read says so to the model, which
 * goes on with the rest.
 */
const model_files = (ports: Pick<FacilityPorts, 'db' | 'files' | 'convert'>) =>
	Effect.fn('Facilities.modelFiles')(function* (
		fileId: string
	): Effect.fn.Return<readonly ModelFile[], PortFailure> {
		const row = yield* stored_file(ports.db, fileId),
			{ name } = row,
			mime = attachmentMime(row.mime, name),
			how = route(mime, name);
		if (how === 'image' || how === 'text')
			return [{ name, mime, bytes: yield* stored_bytes(ports, row) }];
		const encoder = new TextEncoder(),
			part = (type: string, text: string): ModelFile => ({
				name,
				mime: type,
				bytes: encoder.encode(text)
			});
		return yield* ingested(ports, row, {}).pipe(
			Effect.map((got) => {
				if (got.kind === 'data') return [part('application/json', JSON.stringify(got.json))];
				const shown = got.images.slice(0, MODEL_FILES.count - 1),
					left = got.images.length - shown.length,
					note = left === 0 ? '' : `\n<p>${left} more pictures in this file are not shown.</p>`;
				return [
					part('text/html', got.html + note),
					...shown.map((image) => ({ ...image, name: `${name} ${image.name}` }))
				];
			}),
			Effect.catchTag('FacilityFailure', (error) =>
				Effect.logWarning('A file could not be read for a model.', {
					file: row.id,
					mime,
					error
				}).pipe(Effect.as([part('text/plain', `This file could not be read: ${error.message}`)]))
			)
		);
	});

/** A stored file's FileRef as the wire carries it. */
export type StoredFile = {
	readonly id: string;
	readonly name: string;
	readonly mime: string;
	readonly bytes: number;
	readonly sha256: string;
};
const ownerOf = (owner: string, ports: Pick<FacilityPorts, 'manifest'>, via: string) =>
	owner in ports.manifest.automations || owner.includes('.')
		? Effect.void
		: Effect.fail(FacilityFailure.invalid(`${via}: for names a field or automation`));
/** A blob already in the store as a `sys_file`. */
const recordFile = (
	ports: Pick<FacilityPorts, 'db'>,
	blob: { readonly key: string; readonly sha256: string; readonly bytes: number },
	file: {
		readonly name: string;
		readonly mime: string;
		readonly for: string;
		readonly by?: string | undefined;
	}
) =>
	Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis,
			now = new Date(nowMs).toISOString(),
			id = uuidv7(nowMs);
		yield* ports.db
			.write({
				text: `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9)`,
				params: [
					id,
					file.name,
					file.mime,
					blob.bytes,
					blob.key,
					blob.sha256,
					file.for,
					now,
					file.by ?? null
				]
			})
			.pipe(Effect.mapError(databaseFailure));
		return { id, name: file.name, mime: file.mime, bytes: blob.bytes, sha256: blob.sha256 };
	});
/**
 * Stores `bytes` as a `sys_file` of at most `max` bytes, owned by `for`: a model's file field (`<model>.<field>`), an
 * automation, or a member's own file (`<model>.$export.<sync>`, `fuselage.$export`), which only `by` downloads.
 */
export const storeFile =
	(ports: Pick<FacilityPorts, 'db' | 'manifest' | 'files'>) =>
	(
		bytes: Uint8Array,
		file: {
			readonly name: string;
			readonly mime: string;
			readonly for: string;
			readonly by?: string | undefined;
		},
		via: string,
		max: number = LIMITS.fileBytes
	): Effect.Effect<StoredFile, PortFailure> =>
		Effect.gen(function* () {
			if (bytes.byteLength > max)
				return yield* Effect.fail(
					new FacilityFailure({ kind: 'too_large', message: `${via} wrote over ${max} bytes` })
				);
			yield* ownerOf(file.for, ports, via);
			const blob = yield* ports.files
				.put(bytes, { name: file.name, mime: file.mime })
				.pipe(Port.call('files', LIMITS.callMs.other));
			return yield* recordFile(
				ports,
				{ key: blob.key, sha256: sha256_hex(bytes), bytes: bytes.byteLength },
				file
			);
		});

/** A file as a call names it: its whole `FileRef`, of which the id counts. */
const Held = Schema.StructWithRest(Reference, [Schema.Record(Schema.String, Schema.Json)]);
/** A document's target, name and options (`ctx.convert.document`), less whose file it is. */
export const DocumentRequest = Schema.Struct({
	to: Schema.Literals(CONVERT_TARGETS),
	name: Schema.String,
	page: Schema.optionalKey(Schema.Literals(PAPER_SIZES)),
	landscape: Schema.optionalKey(Schema.Boolean),
	reference: Schema.optionalKey(Held)
});
const OwnedRequest = Schema.Struct({ ...DocumentRequest.fields, for: Schema.String });
/** Markdown, HTML, or a stored Office file printed as its own program lays it out. */
export const DocumentSource = Schema.Union([
	Schema.Struct({ markdown: Schema.String }),
	Schema.Struct({ html: Schema.String }),
	Schema.Struct({ layout_html: Schema.String }),
	Schema.Struct({ file: Held })
]);
type DocumentSource = typeof DocumentSource.Type;
/** A conversion: a target, its file name and options, the owner `for` and, for a member's own file, `by`. */
export type OwnedDocument = typeof OwnedRequest.Type & { readonly by?: string | undefined };
/** The document `source` makes, by the host's converter; whoever asks may read the files it names. */
export const madeDocument = (ports: Pick<FacilityPorts, 'db' | 'files' | 'convert'>) =>
	Effect.fnUntraced(function* (source: DocumentSource, request: typeof DocumentRequest.Type) {
		const refuse = (message: string) => Effect.fail(FacilityFailure.invalid(message)),
			{ convert } = ports;
		if ('layout_html' in source && request.to !== 'pdf')
			return yield* refuse('Layout HTML can only be converted to PDF');
		if (request.to !== 'pdf' && (request.page !== undefined || request.landscape !== undefined))
			return yield* refuse("page and landscape are a pdf's options");
		if (request.reference !== undefined && !['docx', 'pptx', 'odt'].includes(request.to))
			return yield* refuse(`${request.to} takes no reference document`);
		if ('file' in source) {
			if (request.to !== 'pdf')
				return yield* refuse(
					'A stored file converts to pdf. For another format read it, and give its content as markdown.'
				);
			if (request.page !== undefined || request.landscape !== undefined)
				return yield* refuse(
					'A stored file prints on its own paper: leave out page and landscape.'
				);
			if (convert.transform === undefined)
				return yield* Port.unavailable('convert', 'the host converts no stored files');
			const { name, mime, sha256, key } = yield* stored_file(ports.db, source.file.id),
				{ files } = yield* convert.transform([{ name, mime, sha256, key }], { to: 'pdf' }),
				[pdf] = files;
			return pdf === undefined ? yield* refuse(`${name} printed to nothing.`) : pdf.bytes;
		}
		if (!convert.targets.includes(request.to))
			return yield* Port.unavailable('convert', `the host provides no ${request.to} converter`);
		const reference =
			request.reference === undefined
				? undefined
				: yield* stored_bytes(ports, yield* stored_file(ports.db, request.reference.id));
		return yield* convert.convert(source, request.to, {
			...(reference === undefined ? {} : { reference }),
			...(request.page === undefined ? {} : { page: request.page }),
			...(request.landscape === undefined ? {} : { landscape: request.landscape })
		});
	});
/** One conversion through the host's converter, stored like `files.put`: the target must be declared and served. */
const convertWith =
	(ports: Pick<FacilityPorts, 'db' | 'manifest' | 'files' | 'convert'>) =>
	(source: DocumentSource, request: OwnedDocument): Effect.Effect<StoredFile, PortFailure> =>
		Effect.gen(function* () {
			if (!ports.manifest.workspace.convert?.to.includes(request.to))
				return yield* Effect.fail(
					FacilityFailure.invalid(`'${request.to}' is not declared in workspace.convert.to`)
				);
			return yield* storeFile(ports)(
				yield* madeDocument(ports)(source, request),
				{ name: request.name, mime: CONVERT_MIME[request.to], for: request.for, by: request.by },
				'convert.document'
			);
		});
/**
 * The one converter: `source` to `request.to`, stored for `request.for` within the convert wall. `ctx.convert.document`,
 * a notice attachment at delivery and a file sync's
 * document export all convert here.
 */
export const convertDocument = Effect.fn('convertDocument')(function* (
	source: DocumentSource,
	request: OwnedDocument
) {
	const ports = {
		db: yield* TenantDb,
		manifest: yield* Manifest,
		files: yield* Files,
		convert: yield* Convert
	};
	return yield* convertWith(ports)(source, request).pipe(
		Port.call('convert.document', LIMITS.callMs.database)
	);
});

export const previewPdf = Effect.fn('previewPdf')(function* (
	source: ConvertSource,
	options: PreviewPdfOptions
) {
	if (!(yield* Manifest).workspace.convert?.to.includes('pdf'))
		return yield* Effect.fail(
			FacilityFailure.invalid("'pdf' is not declared in workspace.convert.to")
		);
	const convert = yield* Convert;
	if (!convert.targets.includes('pdf') || convert.previewPdf === undefined)
		return yield* Port.unavailable('convert', 'the host provides no transient PDF renderer');
	const bytes = yield* convert
		.previewPdf(source, options)
		.pipe(Port.call('convert.previewPdf', LIMITS.callMs.database));
	if (bytes.byteLength > LIMITS.crossingBytes)
		return yield* Effect.fail(
			new FacilityFailure({ kind: 'too_large', message: 'The PDF is too large.' })
		);
	return bytes;
});

/**
 * Where a call's new files go: under the field or automation its `for` names (a run's), or, for a person's script, among
 * their conversation's files.
 */
export type FacilityFiles = {
	readonly store: (
		bytes: Uint8Array,
		file: { readonly name: string; readonly mime: string },
		via: string
	) => Effect.Effect<Json, PortFailure>;
	readonly record: (blob: Downloaded) => Effect.Effect<Json, PortFailure>;
};
type FacilityPorts = {
	readonly db: TenantDbShape;
	readonly manifest: EngineManifest;
	readonly files: Files['Service'];
	readonly images: Images['Service'];
	readonly convert: Convert['Service'];
	readonly web: WebRead['Service'];
	readonly ai: Ai['Service'];
	readonly geo: Geo['Service'];
	readonly browser: Browser['Service'];
	readonly decisions: Decisions['Service'];
};

function facility_dispatch(ports: FacilityPorts): Facilities['Service']['dispatch'] {
	const infer = infer_facility(ports.ai, { load: model_files(ports) });
	const rowOf = (ref: Json | undefined) =>
		decode(Reference, ref, 'a FileRef names its id').pipe(
			Effect.flatMap((reference) => stored_file(ports.db, reference.id))
		);
	const store = (
		theirs: FacilityFiles | undefined,
		bytes: Uint8Array,
		name: string,
		mime: string,
		owner: string,
		via: string
	) =>
		(theirs === undefined
			? storeFile(ports)(bytes, { name, mime, for: owner }, via)
			: theirs.store(bytes, { name, mime }, via)
		).pipe(Effect.map(answered));
	const file = (call: FacilityCall, theirs: FacilityFiles | undefined) =>
		Effect.gen(function* () {
			const first = call.args[0],
				options = call.args[1];
			if (call._tag === 'files.put') {
				const bytes = call.bins?.[0];
				if (bytes === undefined)
					return yield* Effect.fail(FacilityFailure.invalid('files.put takes bytes'));
				const meta = yield* decode(PutOptions, options, 'files.put takes { name, mime, for }');
				return yield* store(theirs, bytes, meta.name, meta.mime, meta.for, 'files.put');
			}
			const row = yield* rowOf(first);
			if (call._tag === 'files.meta') return answered(refOf(row));
			if (call._tag === 'files.url')
				return answered(
					yield* ports.files
						.url(row.key, 3_600)
						.pipe(
							Effect.catchTag('Unavailable', () =>
								Effect.succeed(`${PATHS.files}${encodeURIComponent(row.id)}`)
							)
						)
				);
			const bytes = yield* ports.files
				.get(row.key, LIMITS.storedFileBytes)
				.pipe(Port.call('files', LIMITS.callMs.other));
			if (call._tag === 'files.image') {
				const { jpeg } = yield* decode(
					ImageOptions,
					options ?? {},
					'files.image takes { jpeg: { max_edge: 16..8192 } }'
				);
				if (jpeg === undefined)
					return answered({
						...(yield* image_facts(bytes)),
						sha256: sha256_hex(bytes)
					});
				return yield* store(
					theirs,
					yield* image_jpeg(bytes, jpeg.max_edge),
					`${row.name.replace(/\.[^./]*$/, '')}.jpg`,
					'image/jpeg',
					row.field,
					'files.image'
				);
			}
			const { max: asked } = yield* decode(
				Schema.Struct({ max: Schema.optionalKey(Schema.String) }),
				options ?? {},
				'files.get: max is not a size'
			);
			const max = Math.min(
				asked === undefined ? LIMITS.fileBytes : size_bytes(asked),
				LIMITS.fileBytes
			);
			if (!Number.isFinite(max) || max < 0)
				return yield* Effect.fail(FacilityFailure.invalid('files.get: max is not a size'));
			if (row.size > max)
				return yield* Effect.fail(
					new FacilityFailure({
						kind: 'too_large',
						message: `${row.name} holds ${row.size} bytes; files.get reads at most ${max}`
					})
				);
			return { ok: true, value: { $bin: 0 }, bins: [bytes] } satisfies CrossAnswer;
		});
	return (call, theirs) =>
		Effect.gen(function* () {
			const [first, given] = call.args;
			switch (call._tag) {
				case 'browser.navigate': {
					const profile = yield* decode(Schema.String, first, 'browser.navigate takes a profile');
					const url = yield* decode(Schema.String, given, 'browser.navigate takes a URL');
					const { find } = yield* decode(
						Schema.Struct({ find: Schema.optionalKey(Schema.String) }),
						call.args[2] ?? {},
						'browser.navigate takes { find? }'
					);
					return answered(yield* ports.browser.navigate(profile, { url }, find));
				}
				case 'browser.snapshot': {
					const profile = yield* decode(Schema.String, first, 'browser.snapshot takes a profile');
					const options = yield* decode(
						Schema.Struct({
							find: Schema.optionalKey(Schema.String),
							from: Schema.optionalKey(Schema.Finite)
						}),
						given ?? {},
						'browser.snapshot takes { find?, from? }'
					);
					return answered(yield* ports.browser.snapshot(profile, options));
				}
				case 'browser.act': {
					const profile = yield* decode(Schema.String, first, 'browser.act takes a profile');
					const steps = yield* decode(BrowserSteps, given, 'browser.act takes steps');
					const { site } = yield* decode(
						Schema.Struct({ site: Schema.optionalKey(Schema.String) }),
						call.args[2] ?? {},
						'browser.act takes { site? }'
					);
					return answered(yield* ports.browser.act(profile, steps, site));
				}
				case 'browser.evaluate': {
					const profile = yield* decode(Schema.String, first, 'browser.evaluate takes a profile');
					const expression = yield* decode(
						Schema.String,
						given,
						'browser.evaluate takes an expression'
					);
					return answered(yield* ports.browser.evaluate(profile, expression));
				}
				case 'browser.download': {
					const profile = yield* decode(Schema.String, first, 'browser.download takes a profile');
					const url = yield* decode(Schema.String, given, 'browser.download takes a URL');
					const { for: owner } = yield* decode(
						Schema.Struct({ for: Schema.String }),
						call.args[2],
						'browser.download takes { for }'
					);
					yield* ownerOf(owner, ports, 'browser.download');
					const kept = yield* ports.browser.download(profile, url);
					if (theirs !== undefined) return answered(yield* theirs.record(kept));
					return answered(
						yield* recordFile(ports, kept, { name: kept.name, mime: kept.mime, for: owner })
					);
				}
				case 'browser.close': {
					const profile = yield* decode(Schema.String, first, 'browser.close takes a profile');
					yield* ports.browser.close(profile);
					return answered(null);
				}
				case 'web.read': {
					const url = yield* decode(Schema.String, first, 'web.read takes a URL');
					const { raw } = yield* decode(
						Schema.Struct({ raw: Schema.optionalKey(Schema.Boolean) }),
						given ?? {},
						'web.read raw is a boolean'
					);
					return answered(yield* ports.web.read(url, raw === undefined ? undefined : { raw }));
				}
				case 'geo.search':
					return answered(
						yield* ports.geo.search(yield* decode(Schema.String, first, 'geo.search takes text'))
					);
				case 'geo.reverse':
					return answered(
						yield* ports.geo.reverse(
							yield* decode(
								Schema.Struct({ lat: Schema.Number, lng: Schema.Number }),
								first,
								'geo.reverse takes { lat, lng }'
							)
						)
					);
				case 'files.meta':
				case 'files.get':
				case 'files.url':
				case 'files.image':
				case 'files.put':
					return yield* file(call, theirs);
				case 'ai.sys_2.infer':
					return yield* infer(call);
				case 'ai.sys_2.task':
					// a queued run starts one (`runs/invoke.ts`); a model effect has no run to name it
					return TASK_NEEDS_RUN;
				case 'ai.sys_1.decide': {
					const request = yield* decode(
						DecisionRequestSchema,
						first,
						'decide takes { state, questions }'
					);
					const result = yield* ports.decisions.decide('author', request);
					const answers: Record<string, Json> = {};
					for (const [id, answer] of Object.entries(result.answers)) {
						const question = request.questions[id];
						if (answer.type === 'score' && question?.type === 'score') {
							const level = question.criteria[answer.level];
							if (level === undefined)
								return yield* Effect.fail(
									FacilityFailure.invalid('sys_1 answered outside the offered criteria')
								);
							answers[id] = { ...answer, level };
						} else answers[id] = answer;
					}
					return answered({ answers, cost_usd: result.cost_usd });
				}
				case 'ai.embed': {
					const inputs = yield* decode(EmbedInputs, first, 'embed takes strings or FileRefs');
					const embedding = yield* decode(
						Schema.Struct({
							model: Schema.optionalKey(Schema.String),
							dimensions: Schema.optionalKey(Schema.Number)
						}),
						given ?? {},
						'embed takes { model?, dimensions? }'
					);
					const resolved: EmbedInput[] = [];
					for (const input of inputs) {
						if (typeof input === 'string') resolved.push(input);
						else {
							const row = yield* rowOf(input);
							resolved.push({
								$stored: {
									key: row.key,
									name: row.name,
									mime: row.mime,
									sha256: row.sha256,
									bytes: row.size
								}
							});
						}
					}
					return answered(
						yield* ports.ai.embed(resolved, embedding.model ?? 'default', embedding.dimensions)
					);
				}
				case 'convert.document': {
					const request = yield* decode(
						OwnedRequest,
						given,
						'convert.document takes { to, name, for, page?: A4, A3 or Letter, landscape?, reference? }'
					);
					const source = yield* decode(
						DocumentSource,
						first,
						'convert.document takes { markdown }, { html } or { file }'
					);
					// (a person's own document takes any target the host serves; a workspace's code, those it declares)
					if (theirs !== undefined)
						return yield* store(
							theirs,
							yield* madeDocument(ports)(source, request),
							request.name,
							CONVERT_MIME[request.to],
							request.for,
							'convert.document'
						);
					return answered(yield* convertWith(ports)(source, request));
				}
				// it reads as the caller's identity: an automation's or effect's run answers it (`render.ts`)
				case 'convert.record':
					return yield* Effect.fail(
						FacilityFailure.invalid('convert.record prints only in an automation or effect')
					);
				case 'convert.ingest': {
					const row = yield* rowOf(first);
					const {
						for: owner,
						password,
						entry,
						pictures,
						page,
						diarize,
						language,
						speakers,
						prompt
					} = yield* decode(
						Schema.Struct({
							for: Schema.optionalKey(Schema.String),
							pictures: Schema.optionalKey(Schema.Boolean),
							page: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
							password: Schema.optionalKey(Schema.String),
							entry: Schema.optionalKey(Schema.String),
							diarize: Schema.optionalKey(Schema.Boolean),
							language: Schema.optionalKey(Schema.String),
							speakers: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
							prompt: Schema.optionalKey(Schema.String)
						}),
						given ?? {},
						'convert.ingest takes { for?, pictures?, page?, password?, entry?, diarize?, language?, speakers?, prompt? }'
					);
					const hasAudio =
						diarize !== undefined ||
						language !== undefined ||
						speakers !== undefined ||
						prompt !== undefined;
					const modes =
						(pictures !== undefined ? 1 : 0) + (page !== undefined ? 1 : 0) + (hasAudio ? 1 : 0);
					if (modes > 1)
						return yield* Effect.fail(
							FacilityFailure.invalid(
								'convert.ingest cannot combine pictures, page, and audio options'
							)
						);
					const common = {
						...(password === undefined ? {} : { password }),
						...(entry === undefined ? {} : { entry })
					};
					const options: IngestOptions =
						page !== undefined
							? { ...common, page }
							: hasAudio
								? {
										...common,
										...(diarize === undefined ? {} : { diarize }),
										...(language === undefined ? {} : { language }),
										...(speakers === undefined ? {} : { speakers }),
										...(prompt === undefined ? {} : { prompt })
									}
								: { ...common, ...(pictures === undefined ? {} : { pictures }) };
					const got = yield* ingested(ports, row, options);
					const images =
						owner === undefined
							? undefined
							: yield* Effect.forEach(got.images, (image) =>
									storeFile(ports)(
										image.bytes,
										{ name: image.name, mime: image.mime, for: owner },
										'convert.ingest'
									)
								);
					const stored = images === undefined ? {} : { images };
					if (got.kind === 'data')
						return answered(
							Option.match(sheetsOf(got.json), {
								onNone: () => ({ kind: 'json', json: got.json, ...stored }),
								onSome: ({ sheets }) => ({ kind: 'sheets', sheets, ...stored })
							})
						);
					const transcript = transcriptOf(got.html);
					return answered({
						kind: 'document',
						html: got.html,
						index: indexOf(got.html),
						...stored,
						...(transcript === undefined ? {} : { transcript })
					});
				}
			}
		}).pipe(
			Effect.provideService(Images, ports.images),
			// an inference has no wall: its stall window ends it
			<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | FacilityFailure, R> => {
				const wall = facility_wall_ms(call._tag);
				return wall === undefined ? self : Port.call(call._tag, wall)(self);
			},
			Effect.mapError((error): PortFailure =>
				error._tag === 'FacilityFailure' || error._tag === 'Unavailable'
					? error
					: databaseFailure(error)
			),
			Effect.catch((error) => Effect.succeed(wireError(error)))
		);
}

export const FacilitiesLive = Layer.effect(
	Facilities,
	Effect.gen(function* () {
		const db = yield* TenantDb,
			manifest = yield* Manifest,
			files = yield* Files,
			images = yield* Images,
			convert = yield* Convert,
			web = yield* WebRead,
			ai = yield* Ai,
			geo = yield* Geo,
			browser = yield* Browser,
			decisions = yield* Decisions;
		return {
			dispatch: facility_dispatch({
				db,
				manifest,
				files,
				images,
				convert,
				web,
				ai,
				geo,
				browser,
				decisions
			}),
			modelFiles: model_files({ db, files, convert })
		};
	})
);
