// A conversation's ingests: a file read into HTML and images, or into data, by a job its output entry follows.
import { Deferred, Effect, Option, Schema } from 'effect';
import { sha256_hex } from '@norbital-ai/store';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../../db/captured.ts';
import { Chain } from '../../write/sql.ts';
import type { AgentEngine as Engine } from '../index.ts';
import {
	cached,
	dataLine,
	entryFiles,
	flight,
	imageIngest,
	INGEST_BYTES,
	isWorkbook,
	outlineMap,
	type Route,
	stash,
	type Stash,
	type StoredFile,
	summary,
	textIngest,
	transcriptOf,
	unparsed
} from '../ingest.ts';
import { memberId } from './consent.ts';
import type { SourceFile } from './files.ts';
import { jobId } from './jobs.ts';
import type { ToolContext } from './types.ts';

const common = {
	/** Its name to the agent: `o1`, `o2`, … */
	output: Schema.String,
	/** The file read, and the path inside it when it is an archive. */
	source: Schema.String,
	entry: Schema.optionalKey(Schema.String),
	job: Schema.optionalKey(Schema.String)
};
/** An ingest's output entry: being read, then ready with its files, or failed. */
const Ingest = Schema.Union([
	Schema.Struct({
		name: Schema.String,
		ingest: Schema.Struct({ ...common, status: Schema.Literal('ingesting') })
	}),
	Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		files: Schema.Array(Schema.Struct({ id: Schema.String })),
		ingest: Schema.Struct({ ...common, status: Schema.Literal('ready') })
	}),
	Schema.Struct({
		name: Schema.String,
		ingest: Schema.Struct({
			...common,
			status: Schema.Literal('failed'),
			error: Schema.optionalKey(Schema.String)
		})
	})
]);
export type Ingest = typeof Ingest.Type;
const decodeIngest = Schema.decodeUnknownOption(Ingest);

export const ingestsOf = Effect.fn('AgentTool.ingests')(function* (x: ToolContext) {
	const [r] = yield* x.engine.db.read([
		{ text: 'SELECT outputs FROM sys_conversation WHERE id = $1', params: [x.conv.id] }
	]);
	const outputs = r?.rows[0]?.['outputs'];
	return (Array.isArray(outputs) ? outputs : []).flatMap((entry) =>
		Option.toArray(decodeIngest(entry))
	);
});

/** Changes the entry of `output`: its own fields by `patch`, its ingest's by `state`. */
const patchIngest = (x: ToolContext, output: string, patch: Json, state: Json) => {
	const chain = new Chain();
	capturePiece(
		chain,
		'patched',
		'sys_conversation',
		`UPDATE sys_conversation SET outputs = (SELECT jsonb_agg(CASE WHEN e->'ingest'->>'output' = ${chain.p(output)}
			THEN (e || ${chain.p(JSON.stringify(patch))}::jsonb) || jsonb_build_object('ingest', (e->'ingest') || ${chain.p(JSON.stringify(state))}::jsonb) ELSE e END ORDER BY n)
			FROM jsonb_array_elements(outputs) WITH ORDINALITY AS t(e, n)) WHERE id = ${chain.p(x.conv.id)}`
	);
	return Effect.asVoid(
		nativeCommit(x.engine.db.write, x.engine.live.publish, chain, CapturedResult)
	);
};
const failIngest = (x: ToolContext, output: string, error: string) =>
	patchIngest(x, output, {}, { status: 'failed', error });

const readingKey = (x: ToolContext, output: string) => `${x.conv.id}/${output}`;

/**
 * The newest ingest `id` names, by its own name, its file or (whole, or at `path` inside an archive) its source, and the
 * file that source is. One no job of this engine reads was cut short by a restart: it fails here, to be read again.
 */
export const findIngest = Effect.fn('AgentTool.findIngest')(function* (
	x: ToolContext,
	id: string,
	path: string | undefined
) {
	const all = yield* ingestsOf(x),
		named = (one: Ingest) => one.ingest.output === id || ('id' in one && one.id === id);
	const source = path === undefined ? id : (all.findLast(named)?.ingest.source ?? id);
	const found = all.findLast((one) =>
		path === undefined
			? named(one) || (one.ingest.source === id && one.ingest.entry === undefined)
			: one.ingest.source === source && one.ingest.entry === path
	);
	if (found?.ingest.status === 'ingesting' && !x.reading.has(readingKey(x, found.ingest.output))) {
		yield* failIngest(x, found.ingest.output, 'a restart cut it short');
		return { source, found: undefined };
	}
	// a failed one answers for itself alone: its source is read again
	const answers = found?.ingest.status !== 'failed' || found.ingest.output === source;
	return { source, found: answers ? found : undefined };
});

const AddedOutput = Schema.Struct({
	...CapturedResult.fields,
	output: Schema.NullOr(Schema.String)
});

/** Adds the entry of an ingest that starts, under the conversation's next output name. */
const addIngest = Effect.fnUntraced(function* (x: ToolContext, entry: Json, state: Json) {
	const chain = new Chain();
	capturePiece(
		chain,
		'added',
		'sys_conversation',
		`UPDATE sys_conversation SET outputs = outputs || jsonb_build_array(${chain.p(JSON.stringify(entry))}::jsonb || jsonb_build_object('ingest',
			${chain.p(JSON.stringify(state))}::jsonb || jsonb_build_object('output', 'o' || (1 + (SELECT count(*) FROM jsonb_array_elements(outputs) e WHERE e ? 'ingest')))))
			WHERE id = ${chain.p(x.conv.id)}`,
		{ returning: (_before, after) => `${after}.outputs->-1->'ingest'->>'output' AS output` }
	);
	const { output } = yield* nativeCommit(
		x.engine.db.write,
		x.engine.live.publish,
		chain,
		AddedOutput,
		'(SELECT output FROM added) AS output'
	);
	return (
		output ??
		(yield* FuselageError.make('invalid_input', 'admission', 'This conversation is gone.'))
	);
});

/** What is read, and how: `path` is a file inside an archive. */
type Reading = {
	readonly file: SourceFile;
	readonly how: Exclude<Route, 'video' | 'unsupported'>;
	readonly password: string | undefined;
	readonly path: string | undefined;
};
type Files = NonNullable<Engine['files']>;

const convert = Effect.fnUntraced(function* (
	x: ToolContext,
	files: Files,
	{ file, how, password, path }: Reading
) {
	const { sha256, name, mime, key, size } = file;
	if (how === 'image')
		return imageIngest({ name, mime, bytes: yield* files.get(key, INGEST_BYTES) });
	if (how === 'text') return textIngest(yield* files.get(key, INGEST_BYTES));
	const read = {
		...(password === undefined ? {} : { password }),
		...(path === undefined ? {} : { entry: path })
	};
	const got =
		x.ingest === undefined ? undefined : yield* x.ingest({ sha256, name, mime, key, size }, read);
	return got === undefined || 'unsupported' in got
		? yield* FuselageError.make('invalid_input', 'decode', unparsed(name, mime, size))
		: got;
});

/** The stored ingest of a file: an earlier one of the same bytes read the same way, else one converted now. */
const stored = Effect.fnUntraced(function* (x: ToolContext, files: Files, reading: Reading) {
	const { file, how, password, path } = reading,
		{ db, live } = x.engine;
	// Both the converter (e.g. sheet labels) and the stored paths depend on the original name.
	const reader =
			how === 'convert' && isWorkbook(file.mime, path ?? file.name) ? 'workbook-v2' : how,
		key = sha256_hex(JSON.stringify([file.sha256, reader, file.mime, file.name, password, path])),
		leader = flight(live, key);
	const log = (event: string, attributes: { readonly [key: string]: Json }) =>
		x.logs.write({ event, attributes });
	const converted = (kind: Stash['kind'], from: { readonly [key: string]: Json }) =>
		log('ingest.convert', { sha256: file.sha256, mime: file.mime, kind, ...from });
	return yield* Effect.gen(function* () {
		if (leader.wait !== undefined) yield* Deferred.await(leader.wait);
		const hit = yield* cached(db, files, key);
		if (hit !== undefined) {
			yield* converted(hit.kind, { cached: true, bytes: file.size });
			return hit;
		}
		const got = yield* convert(x, files, reading),
			usage = got.meta.usage;
		if (usage !== undefined)
			yield* log('ai.call', {
				calls: usage.calls,
				model: usage.model,
				input: usage.input,
				output: usage.output,
				cost: usage.cost,
				facility: 'convert.ingest',
				settlement: usage.calls.length === 0 ? 'attention' : 'pending'
			});
		const name = path?.split('/').pop() ?? file.name,
			base = name.replace(/\.[^./]*$/, '').replaceAll('/', '_') || 'file',
			made = yield* stash(
				db,
				live.publish,
				files,
				{ sha256: key, base, member: memberId(x.authority), now: x.bindings.now },
				got
			);
		yield* converted(got.kind, { cached: false, ...got.meta.stats });
		return made;
	}).pipe(Effect.ensuring(leader.done));
});

const runOf = (file: StoredFile) =>
	`${file.name.split('/').pop()} ${file.id} — run_js { files: [{ id }] }`;

/** What a finished ingest tells the agent: a document's counts and outline, or its data's size, and what run_js computes from. */
const linesOf = Effect.fnUntraced(function* (files: Files, made: Stash, how: Reading['how']) {
	const main = Effect.map(files.get(made.main.key, made.main.size), (bytes) =>
		new TextDecoder().decode(bytes)
	);
	if (made.kind === 'data') {
		const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(yield* main);
		return [
			`  ${Option.isNone(json) ? 'unreadable data' : dataLine(json.value)}`,
			`  Compute from it with run_js, never retype: ${runOf(made.main)}`
		];
	}
	const typed = made.files.find((f) => f.name.endsWith('/transcript.json')),
		heard = how === 'audio' ? transcriptOf(yield* main) : undefined;
	if (how === 'audio' && heard === undefined)
		return ['  No words were heard in it: that is no silence, it may hold music or other sounds.'];
	return [
		`  ${summary(made.index, heard)}`,
		`  Map: ${outlineMap(made.index)}`,
		...(typed === undefined
			? []
			: [`  Typed JSON for run_js (compute from it, never retype): ${runOf(typed)}`])
	];
});

/** A finished ingest's job result: its title and what it tells the agent (`linesOf`). */
export const decodeReport = Schema.decodeUnknownOption(
	Schema.Struct({ title: Schema.String, lines: Schema.Array(Schema.String) })
);

/** Starts reading a file as a job that outlives the turn: the job and the entry it fills. */
export const startIngest = Effect.fn('AgentTool.ingestFile')(function* (
	x: ToolContext,
	files: Files,
	reading: Reading
) {
	const { file, how, path } = reading,
		name = path === undefined ? file.name : `${file.name}/${path}`,
		kind = how === 'audio' ? 'transcript' : 'ingested';
	const job = jobId();
	const output = yield* addIngest(
		x,
		{ name: `${name} (${kind})`, mime: 'text/html' },
		{
			source: file.id,
			sha256: file.sha256,
			status: 'ingesting',
			job,
			...(path === undefined ? {} : { entry: path })
		}
	);
	const key = readingKey(x, output);
	const work = Effect.gen(function* () {
		const made = yield* stored(x, files, reading),
			lines = yield* linesOf(files, made, how),
			title = `${name} (${made.kind === 'data' ? 'data' : kind})`,
			{ id, mime, size } = made.main;
		yield* patchIngest(
			x,
			output,
			{ id, name: title, mime, size, files: entryFiles(made.files) },
			{ status: 'ready', ...(made.kind === 'document' ? { lines: made.index.lines } : {}) }
		);
		return { title, lines };
	}).pipe(
		Effect.tapError((error) =>
			failIngest(x, output, error.message).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
		),
		Effect.ensuring(Effect.sync(() => x.reading.delete(key)))
	);
	x.reading.add(key);
	yield* x.jobs.add(`reading ${name}`, work, {
		id: job,
		detach: true,
		done: (id, result) => {
			const { title, lines } = Option.getOrElse(decodeReport(result), () => ({
				title: name,
				lines: []
			}));
			return [
				`[job ${id} done] ingest of ${name}: read_file { id: ${output} } "${title}"`,
				...lines
			].join('\n');
		}
	});
	return { job, output };
});
