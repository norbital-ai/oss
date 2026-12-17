import { Clock, Deferred, Effect, Option, Predicate, Result, Schema } from 'effect';
import {
	CONVERT_MIME,
	type Downloaded,
	type ImageCrop,
	type Ingested,
	Port,
	REFERENCE,
	ReferenceIndex
} from '@norbital-ai/host-api';
import { sha256_hex } from '@norbital-ai/store';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { actor_ref } from '../../access/actor.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../../db/captured.ts';
import { readableFile } from '../../decision.ts';
import { imageCrop } from '../../files/image.ts';
import { Images } from '../../ports.ts';
import { row as systemRow } from '../../system/rows.ts';
import { Chain } from '../../write/sql.ts';
import { MODEL_FILES } from '../ai.ts';
import { isObj } from '../json.ts';
import { viaConnection } from './connection.ts';
import type { AgentEngine as Engine } from '../index.ts';
import {
	cached,
	dataLine,
	dataSummary,
	entryFiles,
	flight,
	grep,
	imageIngest,
	imagesIn,
	INGEST_BYTES,
	isArchive,
	isWorkbook,
	isUtf8Text,
	outlineMap,
	route,
	stash,
	StoredFile,
	summary,
	TEXT_MIME,
	TEXT_SNIFF_BYTES,
	textIngest,
	transcriptOf,
	unparsed,
	WINDOW_IMAGES,
	type Stash
} from '../ingest.ts';
import { RUN_JS } from '../run-js.ts';
import {
	documentTool,
	downloadTool,
	readFileTool,
	readOutputTool
} from './definitions.ts';
import { attach, ATTACHED, err, linePage, ok } from './helpers.ts';
import { jobFailed, JOBS } from './jobs.ts';
import {
	CallOrigin,
	READ_LINES,
	ZOOMS,
	type AddTool,
	type HoldTool,
	type ToolContext
} from './types.ts';

const InputFile = systemRow('sys_file', ['id', 'name', 'mime', 'key', 'size']);
const SourceFile = systemRow('sys_file', ['id', 'name', 'mime', 'size', 'key', 'sha256']);
const Version = systemRow('sys_file', ['id', 'size', 'sha256', 'created_at']);
const ReferenceFile = systemRow('sys_file', ['key', 'size']);
const ReferenceJson = Schema.fromJsonString(ReferenceIndex);
const decodeReferenceJson = Schema.decodeUnknownOption(ReferenceJson);
const AddedOutputResult = Schema.Struct({
	...CapturedResult.fields,
	output: Schema.NullOr(Schema.String)
});
const decodeJsonStringEffect = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const decodeJsonStringOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const decodeJsonEffect = Schema.decodeUnknownEffect(Schema.Json);
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json));

const IngestFileRef = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	mime: Schema.String,
	size: Schema.Number
});
const IngestCommon = {
	output: Schema.String,
	source: Schema.String,
	sha256: Schema.String,
	entry: Schema.optionalKey(Schema.String)
};
const IngestEntry = Schema.Union([
	Schema.Struct({
		name: Schema.String,
		ingest: Schema.Struct({
			...IngestCommon,
			status: Schema.Literal('ingesting'),
			job: Schema.optionalKey(Schema.String)
		})
	}),
	Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		files: Schema.Array(IngestFileRef),
		ingest: Schema.Struct({
			...IngestCommon,
			status: Schema.Literal('ready'),
			job: Schema.optionalKey(Schema.String)
		})
	}),
	Schema.Struct({
		id: Schema.optionalKey(Schema.String),
		name: Schema.String,
		files: Schema.optionalKey(Schema.Array(IngestFileRef)),
		ingest: Schema.Struct({
			...IngestCommon,
			status: Schema.Literal('failed'),
			job: Schema.optionalKey(Schema.String),
			error: Schema.optionalKey(Schema.String)
		})
	})
]);

const isReadyIngest = (
	entry: typeof IngestEntry.Type
): entry is Extract<typeof IngestEntry.Type, { readonly ingest: { readonly status: 'ready' } }> =>
	entry.ingest.status === 'ready';
const decodeIngestEntry = Schema.decodeUnknownOption(IngestEntry);

const FileRefs = Schema.Struct({ files: Schema.Array(Schema.Struct({ id: Schema.String })) });
const decodeFileRefs = Schema.decodeUnknownOption(FileRefs);

export const namedFiles = (input: Json) =>
	Option.match(decodeFileRefs(input), {
		onNone: () => [],
		onSome: ({ files }) => files
	});

export const sourceFile = (x: ToolContext, id: string) =>
	x.engine.db.rows(SourceFile, {
		text: 'SELECT id, name, mime, size, key, sha256 FROM sys_file WHERE id = $1',
		params: [id]
	});

export const canRead = Effect.fn('AgentTool.canRead')(function* (x: ToolContext, id: string) {
	const [r] = yield* x.engine.db.read([
		{
			text: `SELECT f.field, f.created_by, f.mime, EXISTS (
					SELECT 1 FROM sys_conversation c, LATERAL jsonb_array_elements(c.outputs) o
					WHERE c.id = $2 AND (o->>'id' = f.id OR o->'files' @> jsonb_build_array(jsonb_build_object('id', f.id)))
				) AS own, EXISTS (
					SELECT 1 FROM sys_conversation c, LATERAL jsonb_array_elements(c.inputs) i
					WHERE c.id = $2 AND i->>'id' = f.id
				) AS here FROM sys_file f WHERE f.id = $1`,
			params: [id, x.conv.id]
		}
	]);
	const row = r?.rows[0],
		field = row?.['field'],
		member = x.authority.actor.kind === 'member' ? x.authority.actor.id : undefined;
	if (row?.['mime'] === REFERENCE.mime) return false;
	if (row?.['own'] === true || row?.['here'] === true) return true;
	if (
		field === 'sys_conversation.inputs' &&
		(x.authority.admin || (member !== undefined && row?.['created_by'] === member))
	)
		return true;
	if (typeof field !== 'string' || !field.includes('.'))
		return false;
	const { manifest, db, read } = x.engine;
	return yield* readableFile(
		{ manifest, db, read, authority: x.authority, bindings: x.bindings },
		id,
		field
	);
});

export const inputOfFile = Effect.fn('AgentTool.inputOfFile')(function* (
	x: ToolContext,
	fileId: string
) {
	const a = x.authority,
		e = x.engine,
		member = a.actor.kind === 'member' ? a.actor.id : null,
		files = e.files;
	if (files === undefined || member === null)
		return { error: 'This host stores no files; give input.' };
	const [f] = yield* e.db.rows(ReferenceFile, {
		text: 'SELECT key, size FROM sys_file WHERE id = $1 AND created_by = $2 AND mime <> $3',
		params: [fileId, member, REFERENCE.mime]
	});
	if (f === undefined)
		return {
			error: `No file ${fileId} of yours; give the id of a file you uploaded or a tool stored for you.`
		};
	if (f.size > MODEL_FILES.fileBytes)
		return {
			error: `That file is over ${MODEL_FILES.fileBytes / 1024 / 1024} MiB; split the input.`
		};
	const bytes = yield* files.get(f.key, MODEL_FILES.fileBytes).pipe(Port.call('files', 30000));
	return yield* decodeJsonStringEffect(new TextDecoder().decode(bytes)).pipe(
		Effect.map((input) => ({ input })),
		Effect.catch((error) => Effect.succeed({ error: `That file is not JSON: ${error.message}` }))
	);
});

type Output = Omit<Downloaded, 'key'>;

const outputRef = (x: ToolContext, turn: string, file: Output) => {
	const h = sha256_hex(JSON.stringify([
		'sys_conversation.outputs', x.conv.id, turn, actor_ref(x.authority.actor),
		file.name, file.mime, file.bytes, file.sha256
	]));
	const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
	return { id, name: file.name, mime: file.mime, size: file.bytes };
};

const registered = Effect.fnUntraced(function* (x: ToolContext, id: string, file: Output) {
	const row = yield* x.engine.db.one(Schema.Struct({ saved: Schema.Boolean }), {
		text: `SELECT EXISTS (SELECT 1 FROM sys_file f WHERE f.id = $1 AND f.field = 'sys_conversation.outputs'
			AND f.created_by IS NOT DISTINCT FROM $2 AND f.name = $3 AND f.mime = $4 AND f.size = $5 AND f.sha256 = $6
			AND c.outputs @> jsonb_build_array(jsonb_build_object('id', f.id))) AS saved
			FROM sys_conversation c WHERE c.id = $7`,
		params: [id, x.authority.actor.kind === 'member' ? x.authority.actor.id : null,
			file.name, file.mime, file.bytes, file.sha256, x.conv.id]
	});
	if (Option.isNone(row)) return yield* FuselageError.make('invalid_input', 'admission', 'This conversation is gone.');
	return row.value.saved;
});

export const recordFile = Effect.fn('Agents.recordFile')(function* (x: ToolContext, file: Downloaded) {
	const origin = yield* CallOrigin;
	const member = x.authority.actor.kind === 'member' ? x.authority.actor.id : null;
	const ref = outputRef(x, origin?.turn ?? x.turn, file);
	const listed = origin === undefined ? ref : { ...ref, message: origin.message };
	const chain = new Chain();
	capturePiece(
		chain,
		'filed',
		'sys_file',
		`INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by)
		SELECT ${chain.p(ref.id)}, ${chain.p(file.name)}, ${chain.p(file.mime)}, ${chain.p(file.bytes)}, ${chain.p(file.key)}, ${chain.p(file.sha256)},
			'sys_conversation.outputs', ${chain.p(x.bindings.now)}::timestamptz, ${chain.p(member)}
		FROM sys_conversation WHERE id = ${chain.p(x.conv.id)} FOR KEY SHARE
		ON CONFLICT (id) DO NOTHING`
	);
	capturePiece(
		chain,
		'listed',
		'sys_conversation',
		`UPDATE sys_conversation SET outputs = outputs || ${chain.p([listed])}::jsonb WHERE id = ${chain.p(x.conv.id)}
			AND EXISTS (SELECT 1 FROM filed)`
	);
	const commit = yield* Effect.result(nativeCommit(x.engine.db.write, x.engine.live.publish, chain, CapturedResult));
	if (Result.isFailure(commit)) {
		if (commit.failure._tag !== 'DbError' || !commit.failure.outcome_unknown) return yield* commit.failure;
	} else if (commit.success.captured.length > 0) return ref;
	// A competing registration and an uncertain commit need the same durable proof.
	if (yield* registered(x, ref.id, file)) return ref;
	return yield* Result.isFailure(commit) ? commit.failure
		: FuselageError.make('corrupt', 'commit', 'export conflicts with an existing file');
});

export const storeFile = Effect.fn('Agents.storeFile')(function* (
	x: ToolContext,
	files: NonNullable<Engine['files']>,
	f: { name: string; mime: string; bytes: Uint8Array }
) {
	const origin = yield* CallOrigin;
	const file = { ...f, bytes: f.bytes.byteLength, sha256: sha256_hex(f.bytes) };
	const ref = outputRef(x, origin?.turn ?? x.turn, file);
	// Share the in-process upload. Across workers, the committed listing is the source of truth.
	const leader = flight(x.engine.live, ref.id);
	return yield* Effect.gen(function* () {
		if (leader.wait !== undefined) yield* Deferred.await(leader.wait);
		if (yield* registered(x, ref.id, file)) return ref;
		const blob = yield* files.put(f.bytes, { name: f.name, mime: f.mime });
		return yield* recordFile(x, { ...blob, name: f.name, mime: f.mime });
	}).pipe(Effect.ensuring(leader.done));
});

export const conversationFiles = Effect.fn('Agents.runFileInputs')(function* (
	x: ToolContext,
	refs: readonly { readonly id: string }[],
	program?: 'inline' | { readonly entry: string }
) {
	const entry = program === 'inline' ? undefined : program?.entry;
	if (refs.length === 0 && entry === undefined) return [];
	const member = x.authority.actor.kind === 'member' ? x.authority.actor.id : null,
		files = x.engine.files,
		ids = refs.map((ref) => ref.id);
	if (entry !== undefined) ids.unshift(entry);
	if (member === null || files === undefined) return 'This run can be handed no files.';
	const rows = yield* x.engine.db.rows(InputFile, {
		text: `SELECT id, name, mime, key, size FROM sys_file f WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))
			AND field IN ('sys_conversation.inputs', 'sys_conversation.outputs') AND (created_by = $2 OR EXISTS (
				SELECT 1 FROM sys_conversation c, LATERAL jsonb_array_elements(c.outputs) o
				WHERE c.id = $3 AND (o->>'id' = f.id OR o->'files' @> jsonb_build_array(jsonb_build_object('id', f.id)))
			))`,
		// Running source is private to its owner, including every supplied dependency.
		params: [JSON.stringify(ids), member, entry === undefined ? x.conv.id : null]
	});
	const byId = new Map(rows.map((file) => [file.id, file]));
	const named: (readonly [string, typeof rows[number]])[] = [];
	const paths = new Set<string>();
	let bytes = 0, sourceBytes = 0;
	for (const id of ids) {
		const file = byId.get(id);
		if (file === undefined) return `File ${id} is not one of your files in this conversation.`;
		if (file.mime === REFERENCE.mime) return 'Read repository files with read_file and a path.';
		const name = file.name.replaceAll('/', '_');
		if (entry !== undefined) {
			if (id === entry && !name.endsWith('.ts')) return 'Use the id of your TypeScript (.ts) file.';
			if (name.endsWith('.ts')) {
				sourceBytes += file.size;
				if (sourceBytes > RUN_JS.sourceBytes || paths.size >= RUN_JS.sourceFiles)
					return 'Use at most ' + RUN_JS.sourceFiles + ' TypeScript files and ' +
						RUN_JS.sourceBytes / 1024 + ' KiB of source. Pass data as separate input files.';
			}
		}
		// Only imports and path-based consumers need unique names. Data travels by position and id.
		if (program === undefined || (entry !== undefined && name.endsWith('.ts'))) {
			if (paths.has(name)) return `Two files are named ${name}.`;
			paths.add(name);
		}
		bytes += file.size;
		if (bytes > RUN_JS.inBytes) return `The files are over ${RUN_JS.inBytes / 1024 / 1024} MiB.`;
		named.push([name, file]);
	}
	return yield* Effect.forEach(named, ([name, file]) =>
		Effect.map(files.get(file.key, file.size), (bytes) => ({ id: file.id, name, type: file.mime, bytes }))
	);
});

export const fileId = Schema.is(Schema.String.check(Schema.isUUID()));
export const referenceHandle = (name: string) => name.includes('@') || fileId(name);

const referenceIndex = Effect.fn('Agents.referenceIndex')(function* (x: ToolContext, name: string) {
	const member = x.authority.actor.kind === 'member' ? x.authority.actor.id : null,
		files = x.engine.files;
	if (member === null || files === undefined) return 'This run reads no repository references.';
	// A file id pins one snapshot. Repeated imports of the same index are equivalent.
	const [row, other] = yield* x.engine.db.rows(ReferenceFile, {
		text: `SELECT DISTINCT ON (sha256) key, size FROM sys_file
			WHERE ${fileId(name) ? 'id' : 'name'} = $1 AND mime = $2 AND field = 'sys_conversation.outputs' AND created_by = $3
			ORDER BY sha256, created_at DESC LIMIT 2`,
		params: [name, REFERENCE.mime, member]
	});
	if (row === undefined)
		return `No repository reference '${name}' is yours: bring it in with reference first.`;
	if (other !== undefined)
		return `Several references match '${name}'. Use the reference file id in place of its name.`;
	const index = decodeReferenceJson(
		new TextDecoder().decode(yield* files.get(row.key, row.size))
	);
	if (Option.isNone(index)) return 'This reference has no valid source information. Fetch it again.';
	const { access, commit } = index.value;
	if (access !== 'public') {
		const denied = 'Cannot verify access to this reference. Check the original connection.';
		if (commit === null || !x.inApp || x.authority.actor.kind !== 'member' || x.authority.actor.external)
			return denied;
		const check = yield* viaConnection(x, access.integration, {
			instance: access.instance,
			epoch: access.epoch,
			method: 'GET',
			path: access.path,
			accept: access.accept,
			max_bytes: 256
		}).pipe(Effect.option);
		if (Option.isNone(check) || check.value?.status !== 200) return denied;
		if (new TextDecoder().decode(check.value.body).trim() !== commit)
			return 'The source revision changed. Fetch the reference again before using it.';
	}
	return index.value;
});

const readReference = Effect.fn('Agents.readReference')(function* (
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
		index = yield* referenceIndex(x, name),
		files = x.engine.files;
	if (typeof index === 'string') return err(index);
	if (files === undefined) return err('This host stores no files.');
	const read = (file: (typeof index.files)[number]) =>
		Effect.map(files.get(file.key, file.bytes), (bytes) => new TextDecoder().decode(bytes));
	const file = index.files.find((one) => one.path === path);
	if (file !== undefined && !i.text) {
		const revision = index.commit ?? `tree ${index.digest}`;
		const source = `Read ${JSON.stringify(id)} (${index.repository} @ ${revision})`;
		const page = linePage(yield* read(file), i.offset, i.limit, 'text');
		if ('error' in page) {
			if (file.bytes === 0 && (i.offset ?? 1) === 1) return ok(`${source}, 0 lines`);
			return err(`${page.error} in ${id}`);
		}
		const w = page.window;
		return ok(
			[
				`${source}, lines ${w.from}-${w.to} of ${w.total}`,
				...w.lines,
				...(w.to === w.total ? [] : [`[Output truncated. Continue reading with offset: ${w.to + 1}]`])
			].join('\n')
		);
	}
	const folder = path === '' ? '' : `${path.replace(/\/$/, '')}/`,
		under = file === undefined ? index.files.filter((one) => one.path.startsWith(folder)) : [file];
	if (under.length === 0) return err(`${name} has no file '${path}'.`);
	if (!i.text) {
		const start = Math.max(0, (i.offset ?? 1) - 1);
		if (start >= under.length)
			return err(`Offset ${start + 1} is out of range (${under.length} files) in ${id}`);
		const page = under.slice(
			start,
			start + Math.min(READ_LINES, Math.max(1, i.limit ?? READ_LINES))
		);
		// each line names the id read_file takes back for that file
		const lines = page.map((one) => `${name}/${one.path}  ${one.bytes}`);
		const next = start + page.length;
		if (next < under.length)
			lines.push(`[Output truncated. Continue reading with offset: ${next + 1}]`);
		return ok(lines.join('\n'));
	}
	const hits: string[] = [];
	const limit = Math.min(200, Math.max(1, i.limit ?? 200));
	const offset = Math.max(1, i.offset ?? 1);
	let skipped = offset - 1;
	for (let n = 0; n < under.length; n += 8) {
		const batch = under.slice(n, n + 8);
		const texts = yield* Effect.forEach(batch, read, { concurrency: 8 });
		for (const [j, text] of texts.entries()) {
			const result = grep(text, i.text, limit + 1 - hits.length, 'text', skipped);
			skipped = Math.max(0, skipped - result.total);
			for (const hit of result.hits)
				hits.push(`${name}/${batch[j]?.path}:${hit.from}: ${hit.text}`);
			if (hits.length > limit)
				return ok(
					[
						...hits.slice(0, limit),
						`[More matching lines. Continue with offset: ${offset + limit}]`
					].join('\n')
				);
		}
	}
	return ok(
		hits.length > 0
			? hits.join('\n')
			: offset > 1
				? `No matching lines at offset ${offset} in ${id}.`
				: `Nothing in ${id} holds '${i.text}'.`
	);
});

export const referenceTree = Effect.fn('Agents.referenceTree')(function* (
	x: ToolContext,
	name: string,
	entry: string
) {
	const index = yield* referenceIndex(x, name),
		files = x.engine.files;
	if (typeof index === 'string') return index;
	if (files === undefined) return 'This run reads no repository references.';
	const { digest, files: listed } = index;
	if (!listed.some((file) => file.path === entry))
		return `The reference ${name} has no text file '${entry}'.`;
	if (listed.reduce((sum, file) => sum + file.bytes, 0) > REFERENCE.treeBytes)
		return `The reference ${name} is over ${REFERENCE.treeBytes / 1024 / 1024} MiB of text: too large to run a file from.`;
	const tree = yield* Effect.forEach(
		listed,
		(file) =>
			Effect.map(files.get(file.key, file.bytes), (bytes): readonly [string, Uint8Array] => [
				file.path,
				bytes
			]),
		{ concurrency: 8 }
	);
	return { digest, tree };
});

export function bindFileTools(
	x: ToolContext,
	add: AddTool,
	hold: HoldTool,
	agent: boolean,
	staff: boolean
) {
	const e = x.engine;
	const readOutput = Effect.fn('AgentTool.readOutput')(function* (call: string) {
		const whole = yield* x.output(call);
		return whole === undefined ? err(`The transcript took call '${call}' whole: nothing was cut.`) : ok(whole);
	});

	const readStored = Effect.fn('AgentTool.readStored')(function* (
		port: NonNullable<typeof x.attachments>,
		file: Json
	) {
		const fileId = isObj(file) && typeof file['id'] === 'string' ? file['id'] : undefined;
		const got = yield* port.read(file).pipe(Port.call('files', 30000));
		if (
			Predicate.isObject(got) &&
			'bytes' in got &&
			got.bytes instanceof Uint8Array &&
			'mime' in got &&
			typeof got.mime === 'string'
		) {
			const seen = attach(x.files, {
				mime: got.mime,
				bytes: got.bytes,
				...(fileId === undefined ? {} : { id: fileId })
			});
			return ok({ attached: ATTACHED[seen] });
		}
		const answer = yield* decodeJsonEffect(got).pipe(
			Effect.mapError((error) => FuselageError.make('invalid_input', 'decode', error.message, error))
		);
		return ok(answer);
	});

	const readingKey = (output: string) => `${x.conv.id}/${output}`;
	const ingests = Effect.fn('AgentTool.ingests')(function* () {
		const [r] = yield* x.engine.db.read([
			{ text: 'SELECT outputs FROM sys_conversation WHERE id = $1', params: [x.conv.id] }
		]);
		const outputs = r?.rows[0]?.['outputs'];
		return (Array.isArray(outputs) ? outputs : []).flatMap((o) =>
			Option.toArray(decodeIngestEntry(o))
		);
	});

	const patchEntry = (output: string, patch: Json, state: Json) => {
		const chain = new Chain();
		capturePiece(
			chain,
			'patched',
			'sys_conversation',
			`UPDATE sys_conversation SET outputs = (SELECT jsonb_agg(CASE WHEN e->'ingest'->>'output' = ${chain.p(output)}
			THEN (e || ${chain.p(JSON.stringify(patch))}::jsonb) || jsonb_build_object('ingest', (e->'ingest') || ${chain.p(JSON.stringify(state))}::jsonb) ELSE e END ORDER BY n)
			FROM jsonb_array_elements(outputs) WITH ORDINALITY AS t(e, n)) WHERE id = ${chain.p(x.conv.id)}`
		);
		return nativeCommit(x.engine.db.write, x.engine.live.publish, chain, CapturedResult).pipe(
			Effect.asVoid
		);
	};

	const readIngest = Effect.fn('AgentTool.readIngest')(function* (
		entry: typeof IngestEntry.Type,
		i: {
			offset?: number | undefined;
			limit?: number | undefined;
			text?: string | undefined;
			image?: number | undefined;
			page?: number | undefined;
			crops?: readonly (readonly [number, number, number, number])[] | undefined;
			password?: string | undefined;
		}
	) {
		const o = entry.ingest.output,
			files = e.files;
		if (entry.ingest.status === 'ingesting')
			return ok({
				note: `Still being read: wait { jobs: ['${entry.ingest.job ?? o}'] } returns when it ends.`
			});
		if (entry.ingest.status === 'failed')
			return err(
				`The ingest of ${entry.name} failed: ${entry.ingest.error ?? 'its files are not stored'}.`
			);
		if (!isReadyIngest(entry) || files === undefined)
			return err(`The ingest of ${entry.name} failed: its files are not stored.`);
		const ids = entry.files.map((f) => f.id);
		const stored = yield* x.engine.db.rows(StoredFile, {
			text: `SELECT id, name, mime, size, key FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
			params: [JSON.stringify(ids)]
		});
		const byId = new Map(stored.map((f) => [f.id, f]));
		const html = byId.get(entry.id);
		if (html === undefined)
			return err(`The ingest ${o} is no longer stored: ingest the file again.`);
		const images = new Map(
			ids.flatMap((id) => {
				const f = byId.get(id),
					name = f?.name.split('/images/')[1];
				return f === undefined || name === undefined || !f.name.includes('/images/')
					? []
					: [[name, f] as const];
			})
		);
		const show = Effect.fn('AgentTool.showImages')(function* (names: readonly string[]) {
			for (const name of names) {
				const f = images.get(name);
				if (f === undefined) continue;
				const bytes = yield* files.get(f.key, f.size);
				attach(x.files, { mime: f.mime, bytes, id: `${entry.id}#${name}` });
			}
		});
		if (i.page !== undefined) {
			const [source] = yield* sourceFile(x, entry.ingest.source);
			if (source === undefined || x.ingest === undefined)
				return err('The file is no longer stored.');
			const got = yield* x.ingest(source, {
				page: i.page,
				...(i.password === undefined ? {} : { password: i.password })
			});
			const picture = 'unsupported' in got ? undefined : got.images[0];
			if (picture === undefined) return err(`${entry.name} has no page ${i.page} to show.`);
			const id = `${entry.id}#page-${i.page}`;
			const seen = attach(x.files, { mime: picture.mime, bytes: picture.bytes, id });
			return ok({ page: i.page, attached: ATTACHED[seen] });
		}
		const crops = i.crops ?? [],
			imageNumber = i.image ?? (crops.length > 0 && images.size === 1 ? 1 : undefined);
		const taken = x.zooms.get(o) ?? 0;
		if (crops.length > 0) {
			if (taken >= ZOOMS) return err(`${o} has had its ${ZOOMS} zooms this turn.`);
			x.zooms.set(o, taken + 1);
		}
		if (crops.length > 0 && imageNumber === undefined)
			return err(`${o} has ${images.size} images: give image, the 1-based one to crop.`);
		const text = new TextDecoder().decode(yield* files.get(html.key, html.size));
		if (imageNumber !== undefined) {
			const name = [...images.keys()][imageNumber - 1];
			if (name === undefined) return err(`${o} has ${images.size} images; image is 1-based.`);
			if (crops.length === 0) yield* show([name]);
			else {
				const image = images.get(name);
				if (image === undefined) return err('The image is no longer stored.');
				if (x.engine.images === undefined) return err('The host provides no image cropping.');
				const source = yield* files.get(image.key, image.size);
				for (const [left, top, right, bottom] of crops) {
					const crop: ImageCrop = { left, top, right, bottom, min_edge: 1024 };
					attach(x.files, {
						mime: 'image/png',
						bytes: yield* imageCrop(source, crop).pipe(
							Effect.provideService(Images, x.engine.images)
						),
						id: `${entry.id}#${name}#crop:${left},${top},${right},${bottom}`
					});
				}
			}
			return ok({
				image: name,
				...(crops.length === 0
					? {}
					: {
							crops: crops.length,
							zoomsLeft: ZOOMS - (x.zooms.get(o) ?? 0)
						}),
				attached: ATTACHED.shown
			});
		}
		if (html.mime === 'application/json') {
			const run = `run_js { files: [{ id: '${html.id}' }] }`;
			if (i.text !== undefined && i.text !== '')
				return err(`${o} is data, not lines: find it with ${run}.`);
			const json = decodeJsonStringOption(text);
			if (Option.isNone(json))
				return err(`The ingest ${o} is no longer readable: ingest the file again.`);
			const summary = dataSummary(json.value);
			// a sheet summary is named as the data file names its sheets, so a script reading the file finds the same key
			return ok({
				output: o,
				file: entry.name,
				...(Array.isArray(summary)
					? {
							sheets: summary,
							note: `its rows: ${run}; input.files[0].bytes hold JSON { sheets: [{ name, columns, rows }] }${images.size === 0 ? '' : `; its images: read_file { id: ${o}, image: n }`}`
						}
					: {
							data: summary,
							note: `its data: ${run}${images.size === 0 ? '' : `; its images: read_file { id: ${o}, image: n }`}`
						})
			});
		}
		if (i.text !== undefined && i.text !== '') {
			const skip = Math.max(0, (i.offset ?? 1) - 1);
			const found = grep(text, i.text, Math.min(50, Math.max(1, i.limit ?? 50)), 'html', skip);
			return {
				result: {
					output: o,
					...found,
					...(skip + found.hits.length < found.total ? { next: skip + found.hits.length + 1 } : {}),
					...(found.total === 0
						? { note: `No line of ${o} holds '${i.text}'.` }
						: found.total > found.hits.length
							? { note: `${found.total - found.hits.length} more hits` }
							: {})
				}
			};
		}
		const page = linePage(text, i.offset, i.limit);
		if ('error' in page) return err(`${page.error} in ${o}`);
		const w = page.window;
		const refs = imagesIn(w.lines, [...images.keys()]),
			shown = refs.slice(0, WINDOW_IMAGES);
		yield* show(shown);
		return ok(
			[
				`Read ${entry.name} (${o}), lines ${w.from}-${w.to} of ${w.total}`,
				...w.lines,
				...(w.next === undefined
					? []
					: [`[Output truncated. Continue reading with offset: ${w.next}]`]),
				...(shown.length === 0
					? []
					: [`Shown on your next step only: ${shown.join(', ')}`]),
				...(refs.length > shown.length
					? [`${refs.length - shown.length} more images: read_file { id: ${o}, image: n }`]
					: [])
			].join('\n')
		);
	});

	const ingestFile = Effect.fn('AgentTool.ingestFile')(function* (
		fileStore: NonNullable<Engine['files']>,
		file: typeof SourceFile.Type,
		how: Exclude<ReturnType<typeof route>, 'unsupported'>,
		password?: string,
		path?: string
	) {
		const port = x.ingest;
		// Both the converter (e.g. sheet labels) and the stored paths depend on the original name.
		const reader = how === 'convert' && isWorkbook(file.mime, path ?? file.name) ? 'workbook-v2' : how;
		const cacheKey = sha256_hex(JSON.stringify([file.sha256, reader, file.mime, file.name, password, path]));
		const name = path === undefined ? file.name : `${file.name}/${path}`;
		const chain = new Chain();
		const entry = JSON.stringify({
				name: `${name} (${how === 'audio' ? 'transcript' : 'ingested'})`,
				mime: 'text/html'
			}),
			state = JSON.stringify({
				source: file.id,
				sha256: file.sha256,
				status: 'ingesting',
				...(path === undefined ? {} : { entry: path })
			});
		capturePiece(
			chain,
			'added',
			'sys_conversation',
			`UPDATE sys_conversation SET outputs = outputs || jsonb_build_array(${chain.p(entry)}::jsonb || jsonb_build_object('ingest',
			${chain.p(state)}::jsonb || jsonb_build_object('output', 'o' || (1 + (SELECT count(*) FROM jsonb_array_elements(outputs) e WHERE e ? 'ingest')))))
			WHERE id = ${chain.p(x.conv.id)}`,
			{ returning: (_before, after) => `${after}.outputs->-1->'ingest'->>'output' AS output` }
		);
		const { output } = yield* nativeCommit(
			x.engine.db.write,
			x.engine.live.publish,
			chain,
			AddedOutputResult,
			'(SELECT output FROM added) AS output'
		);
		if (output === null)
			return yield* FuselageError.make('invalid_input', 'admission', 'This conversation is gone.');
		const member = x.authority.actor.kind === 'member' ? x.authority.actor.id : null,
			base =
				(path?.split('/').pop() ?? file.name).replace(/\.[^./]*$/, '').replaceAll('/', '_') ||
				'file';
		const record = (event: string, attributes: { readonly [key: string]: Json }) =>
			Effect.flatMap(Clock.currentTimeMillis, (now) =>
				x.logs.write({
					at: new Date(now).toISOString(),
					severity: 'info',
					event,
					invocation: x.turn,
					run: null,
					conversation: x.conv.id,
					turn: x.turn,
					attributes
				})
			);
		const leader = flight(x.engine.live, cacheKey);
		const work = Effect.gen(function* () {
			if (leader.wait !== undefined) yield* Deferred.await(leader.wait);
			const hit = yield* cached(x.engine.db, fileStore, cacheKey);
			let stored: Stash;
			if (hit !== undefined) {
				stored = hit;
				yield* record('ingest.convert', {
					sha256: file.sha256,
					mime: file.mime,
					kind: hit.kind,
					cached: true,
					bytes: file.size
				});
			} else {
				const got: Ingested | { readonly unsupported: string } =
					how === 'image'
						? imageIngest({
								name: file.name,
								mime: file.mime,
								bytes: yield* fileStore.get(file.key, INGEST_BYTES)
							})
						: how === 'text'
							? textIngest(yield* fileStore.get(file.key, INGEST_BYTES))
							: port !== undefined
								? yield* port(
										{
											sha256: file.sha256,
											name: file.name,
											mime: file.mime,
											key: file.key,
											size: file.size
										},
										{
											...(password === undefined ? {} : { password }),
											...(path === undefined ? {} : { entry: path })
										}
									)
								: { unsupported: 'This host cannot ingest files.' };
				if ('unsupported' in got)
					return yield* FuselageError.make(
						'invalid_input',
						'decode',
						unparsed(file.name, file.mime, file.size)
					);
				const usage = got.meta.usage;
				if (usage !== undefined)
					yield* record('ai.call', {
						calls: usage.calls,
						model: usage.model,
						input: usage.input,
						output: usage.output,
						cost: usage.cost,
						facility: 'convert.ingest',
						settlement: usage.calls.length === 0 ? 'attention' : 'pending'
					});
				stored = yield* stash(
					x.engine.db,
					x.engine.live.publish,
					fileStore,
					{ sha256: cacheKey, base, member, now: x.bindings.now },
					got
				);
				yield* record('ingest.convert', {
					sha256: file.sha256,
					mime: file.mime,
					kind: got.kind,
					cached: false,
					...got.meta.stats
				});
			}
			const main = new TextDecoder().decode(
				stored.kind === 'data' || how === 'audio'
					? yield* fileStore.get(stored.main.key, stored.main.size)
					: new Uint8Array()
			);
			const title = `${name} (${stored.kind === 'data' ? 'data' : how === 'audio' ? 'transcript' : 'ingested'})`;
			yield* patchEntry(
				output,
				{
					id: stored.main.id,
					name: title,
					mime: stored.main.mime,
					size: stored.main.size,
					files: entryFiles(stored.files)
				},
				{
					status: 'ready',
					...(stored.kind === 'document' ? { lines: stored.index.lines } : {})
				}
			);
			const run = (f: StoredFile | undefined) =>
				f === undefined ? '' : `${f.name.split('/').pop()} ${f.id} — run_js { files: [{ id }] }`;
			if (stored.kind === 'data') {
				const json = decodeJsonStringOption(main);
				return {
					title,
					lines: [
						`  ${Option.isNone(json) ? 'unreadable data' : dataLine(json.value)}`,
						`  Compute from it with run_js, never retype: ${run(stored.main)}`
					]
				};
			}
			const json = run(stored.files.find((f) => f.name.endsWith('/transcript.json')));
			return {
				title,
				lines: [
					`  ${summary(stored.index, how === 'audio' ? transcriptOf(main) : undefined)}`,
					`  Map: ${outlineMap(stored.index)}`,
					...(json === ''
						? []
						: [`  Typed JSON for run_js (compute from it, never retype): ${json}`])
				]
			};
		}).pipe(
			Effect.tapError((error) =>
				patchEntry(output, {}, { status: 'failed', error: error.message }).pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.ignore
				)
			),
			Effect.ensuring(leader.done)
		);
		x.reading.add(readingKey(output));
		const job = yield* x.jobs.add(
			`reading ${name}`,
			Effect.ensuring(
				work,
				Effect.sync(() => x.reading.delete(readingKey(output)))
			),
			{
				detach: true,
				done: (id, result) => {
					const said = isObj(result) ? result : {};
					const title = typeof said['title'] === 'string' ? said['title'] : name;
					const lines = Array.isArray(said['lines'])
						? said['lines'].filter((l) => typeof l === 'string')
						: [];
					return [
						`[job ${id} done] ingest of ${name}: read_file { id: ${output} } "${title}"`,
						...lines
					].join('\n');
				}
			}
		);
		yield* patchEntry(output, {}, { job });
		return { job, output };
	});

	const readFile = Effect.fn('AgentTool.readFile')(function* (i: {
		readonly id: string;
		readonly offset?: number | undefined;
		readonly limit?: number | undefined;
		readonly text?: string | undefined;
		readonly image?: number | undefined;
		readonly page?: number | undefined;
		readonly crops?: readonly (readonly [number, number, number, number])[] | undefined;
		readonly password?: string | undefined;
		readonly path?: string | undefined;
	}) {
		const slash = i.id.indexOf('/');
		if (i.id.includes('@') || (slash >= 0 && fileId(i.id.slice(0, slash))))
			return yield* readReference(x, i.id, i);
		const given = i.id,
			all = yield* ingests(),
			path = i.path?.replace(/^\/+|\/+$/g, '') || undefined;
		const id =
			path === undefined
				? given
				: (all.findLast((o) => o.ingest.output === given || ('id' in o && o.id === given))?.ingest
						.source ?? given);
		let found = all.findLast((o) =>
			path === undefined
				? o.ingest.output === id ||
					('id' in o && o.id === id) ||
					(o.ingest.source === id && o.ingest.entry === undefined)
				: o.ingest.source === id && o.ingest.entry === path
		);
		if (found?.ingest.status === 'ingesting' && !x.reading.has(readingKey(found.ingest.output))) {
			yield* patchEntry(
				found.ingest.output,
				{},
				{ status: 'failed', error: 'a restart cut it short' }
			);
			found = undefined;
		}
		if (found !== undefined && (found.ingest.status !== 'failed' || found.ingest.output === id))
			return yield* readIngest(found, i);
		const [indexed] = yield* sourceFile(x, id);
		if (indexed?.mime === REFERENCE.mime) return yield* readReference(x, indexed.id, i);
		const attachments = x.attachments;
		if (attachments === undefined) return err('This host reads no files.');
		const [attached] = yield* x.engine.db.read([
			{
				text: `SELECT i - 'message' AS file FROM sys_conversation c, jsonb_array_elements(c.inputs) i WHERE c.id = $1 AND i->>'id' = $2 LIMIT 1`,
				params: [x.conv.id, id]
			}
		]);
		const input = attached?.rows[0]?.['file'];
		if (input === undefined && !(yield* canRead(x, id))) {
			const [held] = yield* x.engine.db.read([
				{
					text: `SELECT i->>'id' AS id, i->>'name' AS name FROM sys_conversation c, jsonb_array_elements(c.inputs) i WHERE c.id = $1`,
					params: [x.conv.id]
				}
			]);
			const files = (held?.rows ?? [])
				.slice(-20)
				.map((row) => `${String(row['name'])} ${String(row['id'])}`);
			// what the id was instead: a call whose result the transcript cut, or a path of the workspace's source
			const instead =
				(yield* x.output(id)) !== undefined
					? ` It is a call whose result the transcript cut: tools.read_output({ call: ${JSON.stringify(id)} }) reads it whole.`
					: /[\\/]|\.[A-Za-z0-9]{1,5}$/.test(id)
						? (x.draft ?? x.workspace) !== undefined && (x.audience === 'staff' || x.audience === 'system')
							? ' read_file reads conversation and record files by id, not workspace source: workspace_read { path } (a direct tool, outside run_js) reads that.'
							: ' read_file reads conversation and record files by id, not workspace source.'
						: '';
			return err(
				`No file you can read has this id.${instead}${files.length === 0 ? '' : ` This conversation's files: ${files.join(', ')}`}`
			);
		}
		const file = indexed;
		if (file === undefined) return yield* readStored(attachments, input ?? { id });
		if (path !== undefined && !isArchive(file.mime, file.name))
			return err(`${file.name} is not an archive: path names a file inside a zip, tar or tar.gz.`);
		const typed = route(file.mime, file.name);
		const how =
			(typed === 'unsupported' || (typed === 'convert' && x.ingest === undefined && TEXT_MIME.test(file.mime))) &&
			!/^(audio|video|image)\//.test(file.mime) &&
			file.size <= TEXT_SNIFF_BYTES &&
			e.files !== undefined &&
			isUtf8Text(yield* e.files.get(file.key, file.size))
				? 'text'
				: typed;
		if (how === 'unsupported') return err(unparsed(file.name, file.mime, file.size));
		if (
			file.mime.startsWith('image/') &&
			i.crops !== undefined &&
			i.crops.length > 0 &&
			path === undefined &&
			i.offset === undefined &&
			i.limit === undefined &&
			i.text === undefined &&
			i.page === undefined
		) {
			if (e.files === undefined || x.engine.images === undefined)
				return err('The host provides no image cropping.');
			const taken = x.zooms.get(file.id) ?? 0;
			if (taken >= ZOOMS) return err(`${file.name} has had its ${ZOOMS} zooms this turn.`);
			x.zooms.set(file.id, taken + 1);
			const source = yield* e.files.get(file.key, file.size);
			for (const [left, top, right, bottom] of i.crops) {
				const crop: ImageCrop = { left, top, right, bottom, min_edge: 1024 };
				attach(x.files, {
					mime: 'image/png',
					bytes: yield* imageCrop(source, crop).pipe(
						Effect.provideService(Images, x.engine.images)
					),
					id: `${file.id}#crop:${left},${top},${right},${bottom}`
				});
			}
			return ok({
				image: file.name,
				crops: i.crops.length,
				zoomsLeft: ZOOMS - (x.zooms.get(file.id) ?? 0),
				attached: ATTACHED.shown
			});
		}
		const detail =
			path !== undefined ||
			how !== typed ||
			i.offset !== undefined ||
			i.limit !== undefined ||
			i.text !== undefined ||
			i.image !== undefined ||
			i.page !== undefined ||
			i.crops !== undefined;
		if (how !== 'convert' && how !== 'audio' && !detail)
			return yield* readStored(attachments, input ?? { id });
		if (e.files === undefined) return err('This host cannot parse files.');
		if ((how === 'convert' || how === 'audio') && x.ingest === undefined)
			return err('This host cannot parse files.');
		const started = yield* ingestFile(e.files, file, how, i.password, path);
		const settled = yield* x.jobs.wait([started.job], x.inlineMs ?? JOBS.inlineMs);
		if (settled === null)
			return ok({
				reading: file.name,
				job: started.job,
				note: `Still being read. wait { jobs: ['${started.job}'] } returns when it ends.`
			});
		const failed = jobFailed(settled.result);
		if (failed !== undefined) return err(failed);
		const ready = (yield* ingests()).findLast((o) => o.ingest.output === started.output);
		if (ready === undefined) return err('This conversation is gone.');
		const answer = yield* readIngest(ready, i),
			said = decodeJsonArray(
				Predicate.isObject(settled.result) ? settled.result['lines'] : undefined
			);
		if (!('result' in answer) || Option.isNone(said)) return answer;
		const about = said.value.filter((line) => typeof line === 'string').map((line) => line.trim());
		return typeof answer.result === 'string'
			? ok([...about, answer.result].join('\n'))
			: Predicate.isObject(answer.result)
				? { ...answer, result: { ...answer.result, about: said.value } }
				: answer;
	});

	add(readFileTool, function* (i) {
		if (i.name !== undefined) {
			if (!i.name.trim() || Object.keys(i).length !== 1) return err('Give the exact file name alone.');
			const a = x.authority;
			if (!staff || !x.inApp || x.child || a.actor.kind !== 'member' || a.preview || a.kiosk ||
				x.conv.owner !== a.actor.id || x.conv.parent || x.conv.integration || x.conv.envoy || x.conv.run)
				return err('Look up versions in your own workspace chat.');
			const versions = yield* e.db.rows(Version, {
				text: `SELECT id, size, sha256, created_at FROM sys_file
					WHERE created_by = $1 AND name = $2 AND mime <> $3
					AND field IN ('sys_conversation.inputs', 'sys_conversation.outputs')
					ORDER BY created_at DESC, id DESC LIMIT 16`,
				params: [a.actor.id, i.name, REFERENCE.mime]
			});
			return ok({ versions: [...versions] });
		}
		if (!i.id) return err('Give a file id or an exact name.');
		return yield* readFile({ ...i, id: i.id });
	});
	add(readOutputTool, function* (i) {
		return yield* readOutput(i.call);
	});

	const convert = e.convert,
		store = e.files;
	if (agent && convert !== undefined && store !== undefined && convert.targets.length > 0) {
		add(documentTool, function* (i) {
			if (!convert.targets.includes(i.to))
				return err(`This host converts to ${convert.targets.join(', ')}; choose one of those targets.`);
			if (i.markdown.trim() === '') return err('Write the document out in markdown.');
			const bytes = yield* convert.convert({ markdown: i.markdown }, i.to, {
				...(i.page === undefined ? {} : { page: i.page }),
				...(i.landscape === undefined ? {} : { landscape: i.landscape })
			});
			return ok({
				files: [yield* storeFile(x, store, { name: i.name, mime: CONVERT_MIME[i.to], bytes })]
			});
		});
	}
	if (
		agent &&
		x.inApp &&
		staff &&
		store !== undefined &&
		!x.host_tools.some((tool) => tool.behavior.downloads === true)
	) {
		add(downloadTool, function* (i) {
			const held = hold(downloadTool.name, i, 'download from the web');
			if (held !== undefined) return held;
			const file = yield* store.download(i.url);
			return ok({
				saved: file.name,
				mime: file.mime,
				bytes: file.bytes,
				file: yield* recordFile(x, file)
			});
		});
	}
}
