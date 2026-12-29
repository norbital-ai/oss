import { Effect, Option, Schema } from 'effect';
import { madeBy } from '../log.ts';
import type { Json } from '../../decl/values.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { Images, type Files, type Logs } from '../ports.ts';
import { image_jpeg } from '../files/image.ts';
import { row } from '../system/rows.ts';
import { MODEL_FILES } from './ai.ts';
import type { AttachmentPort } from './tools.ts';
import type { FileRef as MessageFile } from './schema.ts';
import { imageLabel } from '@norbital-ai/host-api';
import { route } from './ingest.ts';

const Ref = Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) });
const decodeRefs = Schema.decodeUnknownEffect(Schema.Array(Ref));
const decodeRef = Schema.decodeUnknownEffect(Ref);
const Stored = row('sys_file', ['id', 'name', 'mime', 'size', 'sha256']);
const Content = row('sys_file', ['key', 'mime']);
const StoredMedia = row('sys_file', ['id', 'name', 'mime', 'size', 'key']);
const TEXT = /^(text\/|application\/(json|xml|csv)|image\/svg\+xml$)/;
const MODEL_IMAGE = /^image\/(jpeg|png|webp|gif)$/;
const TEXT_CHARS = 64 * 1024;
/** Images one triage decision sees at most. */
const TRIAGE_IMAGES = 4;
const refused = (message: string) =>
	Effect.fail(FuselageError.make('invalid_input', 'decode', message));

/** Only the member's own panel uploads can be attached, with one query for the whole set. */
export const attachmentsFor = Effect.fn('Agents.attachments')(function* (
	db: TenantDbShape,
	member: string,
	refs: readonly Json[]
) {
	const decoded = yield* decodeRefs(refs).pipe(
		Effect.mapError((error) =>
			FuselageError.make(
				'invalid_input',
				'decode',
				'An attachment is a stored file reference.',
				error
			)
		)
	);
	if (decoded.length > MODEL_FILES.count)
		return yield* refused(`Attach at most ${MODEL_FILES.count} files.`);
	const ids = [...new Set(decoded.map((ref) => ref.id))];
	const rows = yield* db.rows(Stored, {
		text: `SELECT id, name, mime, size, sha256 FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND field IN ('sys_conversation.inputs', 'sys_conversation.outputs') AND created_by = $2`,
		params: [JSON.stringify(ids), member]
	});
	const byId = new Map(rows.map((file) => [file.id, file]));
	return yield* Effect.forEach(ids, (id) => {
		const file = byId.get(id);
		if (file === undefined) return refused('An attachment is not a file you uploaded here.');
		const { name, mime, size: bytes, sha256 } = file;
		return Effect.succeed({ id, name, mime, bytes, sha256 });
	});
});

/**
 * The host-independent attachment reader: an image as model-compatible bytes, a text file as its text. Every other file
 * is parsed by `read_file`, never here.
 */
export function file_attachments(
	db: TenantDbShape,
	files: Files['Service'],
	images: Images['Service']
): AttachmentPort {
	return {
		read: Effect.fn('Agents.readAttachment')(function* (file: Json) {
			const ref = yield* decodeRef(file).pipe(
				Effect.mapError((error) =>
					FuselageError.make('invalid_input', 'decode', error.message, error)
				)
			);
			const stored = yield* db.one(Content, {
				text: 'SELECT key, mime FROM sys_file WHERE id = $1',
				params: [ref.id]
			});
			if (Option.isNone(stored)) return yield* refused('the file is not stored');
			const mime = stored.value.mime,
				name = ref.name ?? '';
			const text = TEXT.test(mime);
			if (!text && !mime.startsWith('image/'))
				return yield* refused(
					`${name || 'this file'} (${mime}): read_file { id: '${ref.id}' } parses it`
				);
			const bytes = yield* files.get(stored.value.key, MODEL_FILES.bytes);
			// MIME owns visual reads: a model's format guess must not hide the original evidence.
			if (!text)
				return MODEL_IMAGE.test(mime)
					? { mime, bytes }
					: {
							mime: 'image/jpeg',
							bytes: yield* image_jpeg(bytes, 2048).pipe(Effect.provideService(Images, images))
						};
			const written = new TextDecoder().decode(bytes);
			return {
				name,
				mime,
				text: written.slice(0, TEXT_CHARS),
				...(written.length > TEXT_CHARS
					? {
							truncated: `only the first ${TEXT_CHARS} of ${written.length} characters are shown; read_file { id: '${ref.id}', offset: <line> } reads on by line`
						}
					: {})
			};
		})
	};
}

/**
 * What triage sees of a message's files: each one's metadata, and the images among them. Nothing is parsed here. Read
 * only files already attached to this pending conversation; never follow URLs supplied in a caption.
 */
export const triageAttachments = Effect.fn('Agents.triageAttachments')(function* (
	db: TenantDbShape,
	ports: {
		files: Files['Service'];
		images: Images['Service'];
		logs: Logs['Service'];
	},
	messages: readonly { id: string; files: readonly MessageFile[] }[],
	context: { now: string; conversation: string }
) {
	const ids = [
		...new Set(messages.flatMap((m) => m.files.flatMap((f) => (f.id === undefined ? [] : [f.id]))))
	];
	const stored =
		ids.length === 0
			? []
			: yield* db.rows(StoredMedia, {
					text: "SELECT id, name, mime, size, key FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND field IN ('sys_conversation.inputs','sys_conversation.outputs')",
					params: [JSON.stringify(ids)]
				});
	const byId = new Map(stored.map((f) => [f.id, f]));
	let bytes = 0,
		images = 0;
	/** An image as the parts a decision reads, under the label its metadata names; none past the images and bytes one takes. */
	const imageOf = Effect.fn('Agents.triageImage')(function* (
		message: string,
		file: typeof StoredMedia.Type
	) {
		if (
			file.size > MODEL_FILES.fileBytes ||
			(bytes += file.size) > MODEL_FILES.bytes ||
			++images > TRIAGE_IMAGES
		)
			return undefined;
		const label = `message-${message}-image-${images}`;
		const jpeg = yield* image_jpeg(
			yield* ports.files.get(file.key, MODEL_FILES.fileBytes),
			1024
		).pipe(Effect.provideService(Images, ports.images));
		const url = `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`;
		return { label, parts: [imageLabel(label, jpeg), { type: 'image_url', image_url: { url } }] };
	});
	const read = new Map<string, { attachments: Json[]; parts: Json[]; unread: boolean }>();
	for (const message of messages) {
		const attachments: Json[] = [],
			parts: Json[] = [];
		let unread = false;
		for (const ref of message.files) {
			const file = ref.id === undefined ? undefined : byId.get(ref.id);
			const metadata = {
				name: file?.name ?? ref.name ?? 'file',
				mime: file?.mime ?? ref.mime ?? '',
				...(file === undefined ? {} : { size: file.size }),
				...(ref.caption === undefined ? {} : { caption: ref.caption.slice(0, 6000) })
			};
			if (file === undefined || route(file.mime, file.name) !== 'image') {
				attachments.push(metadata);
				continue;
			}
			const image = yield* imageOf(message.id, file).pipe(
				Effect.timeoutOrElse({
					duration: '10 seconds',
					orElse: () =>
						Effect.fail(
							FuselageError.make(
								'timeout',
								'facility',
								'Attachment preparation exceeded its time budget.'
							)
						)
				}),
				Effect.catch((error) =>
					ports.logs
						.write({
							severity: 'warn',
							event: 'ingest.failed',
							attributes: { file: file.id, mime: file.mime, reason: error.message.slice(0, 300) }
						})
						.pipe(
							madeBy({
								by: 'assistant',
								conversation: context.conversation,
								invocation: message.id
							}),
							Effect.as(undefined)
						)
				)
			);
			if (image === undefined) unread = true;
			else parts.push(...image.parts);
			attachments.push({
				...metadata,
				...(image === undefined ? { unread: true } : { image: image.label })
			});
		}
		read.set(message.id, { attachments, parts, unread });
	}
	return read;
});
