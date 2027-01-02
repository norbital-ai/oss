// A conversation's stored files: which of them the caller reads, those a run is handed, and those a run leaves behind.
import { Deferred, Effect, Option, Result, Schema } from 'effect';
import { type Downloaded, FacilityFailure, Port, REFERENCE } from '@norbital-ai/host-api';
import { sha256_hex } from '@norbital-ai/store';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { actor_ref } from '../../access/actor.ts';
import { CapturedResult, nativeCommit } from '../../db/captured.ts';
import { readableFile } from '../../decision.ts';
import { row as systemRow } from '../../system/rows.ts';
import { MODEL_FILES } from '../ai.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { flight } from '../ingest.ts';
import { RUN_JS } from '../run-js.ts';
import { memberId } from './consent.ts';
import {
	fileStandingSql,
	inputFileSql,
	inputFilesSql,
	recordFileCommit,
	registeredSql,
	sourceFileSql
} from './files.sql.ts';
import { CallOrigin, type ToolContext } from './types.ts';

const InputFile = systemRow('sys_file', ['id', 'name', 'mime', 'key', 'size']);
const SourceFile = systemRow('sys_file', ['id', 'name', 'mime', 'size', 'key', 'sha256']);
export type SourceFile = typeof SourceFile.Type;
const Blob = systemRow('sys_file', ['key', 'size']);

const decodeFileRefs = Schema.decodeUnknownOption(
	Schema.Struct({ files: Schema.Array(Schema.Struct({ id: Schema.String })) })
);
/** The stored files an input names (`files: [{ id }]`): a host tool's own, or a script's `input`. */
export const namedFiles = (input: Json) =>
	Option.match(decodeFileRefs(input), { onNone: () => [], onSome: ({ files }) => files });

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
/** Whether a name a call gives is a stored file's id. */
export const fileId = (name: string): boolean => isUuid(name);

export const sourceFile = Effect.fnUntraced(function* (x: ToolContext, id: string) {
	const [file] = yield* x.engine.db.rows(SourceFile, sourceFileSql(id));
	return file;
});

export const canRead = Effect.fn('AgentTool.canRead')(function* (x: ToolContext, id: string) {
	const [r] = yield* x.engine.db.read([fileStandingSql(id, x.conv.id)]);
	const row = r?.rows[0],
		field = row?.['field'],
		member = memberId(x.authority);
	if (row?.['mime'] === REFERENCE.mime) return false;
	if (row?.['own'] === true || row?.['here'] === true) return true;
	if (
		field === 'sys_conversation.inputs' &&
		(x.authority.admin || (member !== null && row?.['created_by'] === member))
	)
		return true;
	if (typeof field !== 'string' || !field.includes('.')) return false;
	const { manifest, db, read } = x.engine;
	return yield* readableFile(
		{ manifest, db, read, authority: x.authority, bindings: x.bindings },
		id,
		field
	);
});

type Output = Omit<Downloaded, 'key'>;

/** The reference an output takes. Its id is derived from the call's origin and the file, so a replay files it once. */
const outputRef = (x: ToolContext, turn: string, file: Output) => {
	const h = sha256_hex(
		JSON.stringify([
			'sys_conversation.outputs',
			x.conv.id,
			turn,
			actor_ref(x.authority.actor),
			file.name,
			file.mime,
			file.bytes,
			file.sha256
		])
	);
	const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
	return { id, name: file.name, mime: file.mime, size: file.bytes };
};

/** A stored file, listed with what its call made. */
const offered = <R extends { readonly id: string }>(origin: typeof CallOrigin.Service, ref: R) => {
	if (origin !== undefined && !origin.made.some(({ id }) => id === ref.id)) origin.made.push(ref);
	return ref;
};

const registered = Effect.fnUntraced(function* (x: ToolContext, id: string, file: Output) {
	const row = yield* x.engine.db.one(
		Schema.Struct({ saved: Schema.Boolean }),
		registeredSql(id, memberId(x.authority), file, x.conv.id)
	);
	if (Option.isNone(row))
		return yield* FuselageError.make('invalid_input', 'admission', 'This conversation is gone.');
	return row.value.saved;
});

/** Files a stored blob as an output of the conversation. */
export const recordFile = Effect.fn('Agents.recordFile')(function* (
	x: ToolContext,
	file: Downloaded
) {
	const origin = yield* CallOrigin;
	const ref = outputRef(x, origin?.turn ?? x.turn, file);
	const listed = origin === undefined ? ref : { ...ref, message: origin.message };
	const built = recordFileCommit(
		ref.id,
		file,
		x.bindings.now,
		memberId(x.authority),
		x.conv.id,
		listed
	);
	const commit = yield* Effect.result(
		nativeCommit(
			x.engine.db.write,
			x.engine.live.publish,
			built.chain,
			CapturedResult,
			built.select
		)
	);
	if (Result.isFailure(commit)) {
		if (commit.failure._tag !== 'DbError' || !commit.failure.outcome_unknown)
			return yield* commit.failure;
	} else if (commit.success.captured.length > 0) return offered(origin, ref);
	// A competing registration and an uncertain commit need the same durable proof.
	if (yield* registered(x, ref.id, file)) return offered(origin, ref);
	return yield* Result.isFailure(commit)
		? commit.failure
		: FuselageError.make('corrupt', 'commit', 'export conflicts with an existing file');
});

/** Stores a run's file and files it as an output of the conversation. */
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
		if (yield* registered(x, ref.id, file)) return offered(origin, ref);
		const blob = yield* files.put(f.bytes, { name: f.name, mime: f.mime });
		return yield* recordFile(x, { ...blob, name: f.name, mime: f.mime });
	}).pipe(Effect.ensuring(leader.done));
});

/**
 * The files a run is handed, in the order named. A program that imports its files or finds them by path (a stored
 * module's `.ts` files, a skill's or a host tool's inputs) needs their names apart; inline code reads them by position.
 */
export const conversationFiles = Effect.fn('Agents.runFileInputs')(function* (
	x: ToolContext,
	refs: readonly { readonly id: string }[],
	program?: 'inline' | { readonly entry: string }
) {
	const entry = program === 'inline' ? undefined : program?.entry,
		ids = [...(entry === undefined ? [] : [entry]), ...refs.map((ref) => ref.id)];
	if (ids.length === 0) return [];
	const { db, files } = x.engine,
		member = memberId(x.authority);
	if (member === null || files === undefined)
		return yield* FacilityFailure.invalid('This run can be handed no files.');
	const rows = yield* db.rows(
		InputFile,
		// Running source is private to its owner, including every supplied dependency.
		inputFilesSql(ids, member, entry === undefined ? x.conv.id : null)
	);
	const byId = new Map(rows.map((file) => [file.id, file]));
	// (a record's file, as `read_file` opens it; running source is its owner's alone)
	for (const id of entry === undefined ? ids : []) {
		if (byId.has(id) || !(yield* canRead(x, id))) continue;
		const file = yield* db.one(InputFile, inputFileSql(id));
		if (Option.isSome(file)) byId.set(id, file.value);
	}
	const named: { readonly name: string; readonly file: (typeof rows)[number] }[] = [],
		paths = new Set<string>();
	let bytes = 0,
		sourceBytes = 0;
	for (const id of ids) {
		const file = byId.get(id);
		if (file === undefined)
			return yield* FacilityFailure.invalid(
				`File ${id} is none you may read: give the id of a file of this conversation or of a record.`
			);
		if (file.mime === REFERENCE.mime)
			return yield* FacilityFailure.invalid('Read repository files with read_file and a path.');
		const name = file.name.replaceAll('/', '_'),
			source = entry !== undefined && name.endsWith('.ts');
		if (id === entry && !source)
			return yield* FacilityFailure.invalid(
				`${name} is no .ts script: run_js { code, input: { files: [{ id: '${id}' }] } } reads it as data.`
			);
		if (source) {
			sourceBytes += file.size;
			if (sourceBytes > RUN_JS.sourceBytes || paths.size >= RUN_JS.sourceFiles)
				return yield* FacilityFailure.invalid(
					`Use at most ${RUN_JS.sourceFiles} TypeScript files and ${RUN_JS.sourceBytes / 1024} KiB of source. Pass data as separate input files.`
				);
		}
		if (program === undefined || source) {
			if (paths.has(name)) return yield* FacilityFailure.invalid(`Two files are named ${name}.`);
			paths.add(name);
		}
		bytes += file.size;
		if (bytes > RUN_JS.inBytes)
			return yield* FacilityFailure.invalid(
				`The files are over ${RUN_JS.inBytes / 1024 / 1024} MiB.`
			);
		named.push({ name, file });
	}
	return yield* Effect.forEach(named, ({ name, file }) =>
		Effect.map(files.get(file.key, file.size), (body) => ({
			id: file.id,
			name,
			type: file.mime,
			bytes: body
		}))
	);
});
