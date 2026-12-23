// Repository references: a snapshot of a repository's text files, stored as an index of the caller's own.
import { Effect, Option, Schema } from 'effect';
import { FacilityFailure, REFERENCE, ReferenceIndex } from '@norbital-ai/host-api';
import { row as systemRow } from '../../system/rows.ts';
import { grep } from '../ingest.ts';
import { viaConnection } from './connection.ts';
import { internal, memberId } from './consent.ts';
import { fileId } from './files.ts';
import { ok } from './helpers.ts';
import { pageOf } from './page.ts';
import { READ_LINES, type ToolContext } from './types.ts';

const IndexFile = systemRow('sys_file', ['key', 'size']);
const decodeIndex = Schema.decodeUnknownOption(Schema.fromJsonString(ReferenceIndex));

/** Files a search reads at once. */
const BATCH = 8;

/** Whether `name` names a reference: `repository@revision`, or its index's file id, which pins one snapshot. */
export const referenceHandle = (name: string) => name.includes('@') || fileId(name);

/** The snapshot `name` stands for, once the caller's access to its source holds as it did when they fetched it. */
const openReference = Effect.fn('Agents.referenceIndex')(function* (x: ToolContext, name: string) {
	const { db, files } = x.engine,
		member = memberId(x.authority);
	if (member === null || files === undefined)
		return yield* FacilityFailure.invalid('This run reads no repository references.');
	// A file id pins one snapshot. Repeated imports of the same index are equivalent.
	const [row, other] = yield* db.rows(IndexFile, {
		text: `SELECT DISTINCT ON (sha256) key, size FROM sys_file
			WHERE ${fileId(name) ? 'id' : 'name'} = $1 AND mime = $2 AND field = 'sys_conversation.outputs' AND created_by = $3
			ORDER BY sha256, created_at DESC LIMIT 2`,
		params: [name, REFERENCE.mime, member]
	});
	if (row === undefined)
		return yield* FacilityFailure.invalid(
			`No repository reference '${name}' is yours: bring it in with reference first.`
		);
	if (other !== undefined)
		return yield* FacilityFailure.invalid(
			`Several references match '${name}'. Use the reference file id in place of its name.`
		);
	const decoded = decodeIndex(new TextDecoder().decode(yield* files.get(row.key, row.size)));
	if (Option.isNone(decoded))
		return yield* FacilityFailure.invalid(
			'This reference has no valid source information. Fetch it again.'
		);
	const index = decoded.value,
		{ access, commit } = index;
	if (access !== 'public') {
		const denied = () =>
			FacilityFailure.invalid(
				'Cannot verify access to this reference. Check the original connection.'
			);
		if (commit === null || !x.inApp || !internal(x.authority)) return yield* denied();
		const check = yield* viaConnection(x, access.integration, {
			instance: access.instance,
			epoch: access.epoch,
			method: 'GET',
			path: access.path,
			accept: access.accept,
			max_bytes: 256
		}).pipe(Effect.option);
		if (Option.isNone(check) || check.value?.status !== 200) return yield* denied();
		if (new TextDecoder().decode(check.value.body).trim() !== commit)
			return yield* FacilityFailure.invalid(
				'The source revision changed. Fetch the reference again before using it.'
			);
	}
	return {
		index,
		read: (file: (typeof index.files)[number]) => files.get(file.key, file.bytes)
	};
});

type Opened = Effect.Success<ReturnType<typeof openReference>>;

/** The lines of `under` holding `text`, from the hit `offset` on. */
const searchReference = Effect.fnUntraced(function* (
	{ read }: Opened,
	under: Opened['index']['files'],
	of: { readonly name: string; readonly id: string },
	i: {
		readonly text: string;
		readonly offset?: number | undefined;
		readonly limit?: number | undefined;
	}
) {
	const hits: string[] = [],
		limit = Math.min(200, Math.max(1, i.limit ?? 200)),
		offset = Math.max(1, i.offset ?? 1);
	let skip = offset - 1;
	for (let n = 0; n < under.length; n += BATCH) {
		const texts = yield* Effect.forEach(
			under.slice(n, n + BATCH),
			(file) =>
				Effect.map(read(file), (bytes) => ({
					path: file.path,
					text: new TextDecoder().decode(bytes)
				})),
			{ concurrency: BATCH }
		);
		for (const { path, text } of texts) {
			const found = grep(text, i.text, limit + 1 - hits.length, 'text', skip);
			skip = Math.max(0, skip - found.total);
			hits.push(...found.hits.map((hit) => `${of.name}/${path}:${hit.from}: ${hit.text}`));
			if (hits.length > limit)
				return [
					...hits.slice(0, limit),
					`[More matching lines. Continue with offset: ${offset + limit}]`
				].join('\n');
		}
	}
	if (hits.length > 0) return hits.join('\n');
	return offset > 1
		? `No matching lines at offset ${offset} in ${of.id}.`
		: `Nothing in ${of.id} holds '${i.text}'.`;
});

/** `read_file` of a reference: a file's lines, a folder's files, or with `text` the lines that hold it. */
export const readReference = Effect.fn('Agents.readReference')(function* (
	x: ToolContext,
	reference: string,
	i: {
		readonly path?: string | undefined;
		readonly offset?: number | undefined;
		readonly limit?: number | undefined;
		readonly text?: string | undefined;
	}
) {
	const entry = i.path?.replace(/^\/+|\/+$/g, ''),
		id = entry ? `${reference.replace(/\/$/, '')}/${entry}` : reference,
		slash = id.indexOf('/'),
		name = slash < 0 ? id : id.slice(0, slash),
		path = slash < 0 ? '' : id.slice(slash + 1),
		opened = yield* openReference(x, name),
		{ index, read } = opened;
	const file = index.files.find((one) => one.path === path),
		folder = path === '' ? '' : `${path.replace(/\/$/, '')}/`,
		under = file === undefined ? index.files.filter((one) => one.path.startsWith(folder)) : [file];
	if (under.length === 0) return yield* FacilityFailure.invalid(`${name} has no file '${path}'.`);
	if (i.text)
		return ok(yield* searchReference(opened, under, { name, id }, { ...i, text: i.text }));
	if (file !== undefined) {
		const heading = `Read ${JSON.stringify(id)} (${index.repository} @ ${index.commit ?? `tree ${index.digest}`})`;
		if (file.bytes === 0 && (i.offset ?? 1) === 1) return ok(`${heading}, 0 lines`);
		const text = new TextDecoder().decode(yield* read(file));
		return ok((yield* pageOf({ heading, id, text, format: 'text' }, i)).join('\n'));
	}
	const start = Math.max(0, (i.offset ?? 1) - 1);
	if (start >= under.length)
		return yield* FacilityFailure.invalid(
			`Offset ${start + 1} is out of range (${under.length} files) in ${id}`
		);
	const next = start + Math.min(READ_LINES, Math.max(1, i.limit ?? READ_LINES));
	return ok(
		[
			// each line names the id read_file takes back for that file
			...under.slice(start, next).map((one) => `${name}/${one.path}  ${one.bytes}`),
			...(next < under.length
				? [`[Output truncated. Continue reading with offset: ${next + 1}]`]
				: [])
		].join('\n')
	);
});

/** A reference's whole tree, to run its text file `entry` from. */
export const referenceTree = Effect.fn('Agents.referenceTree')(function* (
	x: ToolContext,
	name: string,
	entry: string
) {
	const { index, read } = yield* openReference(x, name);
	if (!index.files.some((file) => file.path === entry))
		return yield* FacilityFailure.invalid(`The reference ${name} has no text file '${entry}'.`);
	if (index.files.reduce((sum, file) => sum + file.bytes, 0) > REFERENCE.treeBytes)
		return yield* FacilityFailure.invalid(
			`The reference ${name} is over ${REFERENCE.treeBytes / 1024 / 1024} MiB of text: too large to run a file from.`
		);
	const tree = yield* Effect.forEach(
		index.files,
		(file) => Effect.map(read(file), (bytes) => [file.path, bytes] as const),
		{ concurrency: BATCH }
	);
	return { digest: index.digest, tree };
});
