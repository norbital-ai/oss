// `read_file`: a file of the conversation, of a record or of a repository reference, by its id; and `read_output`.
import { Effect, Option, Predicate, Schema } from 'effect';
import { Port, REFERENCE } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { row as systemRow } from '../../system/rows.ts';
import { outputText } from '../context.ts';
import {
	grep,
	isArchive,
	isUtf8Text,
	route,
	TEXT_MIME,
	TEXT_SNIFF_BYTES,
	unparsed
} from '../ingest.ts';
import { isObj } from '../json.ts';
import { internal, memberId } from './consent.ts';
import { readFileTool, readOutputTool } from './definitions.ts';
import { canRead, fileId, type SourceFile, sourceFile } from './files.ts';
import { err, filePage, guard, ok } from './helpers.ts';
import { type ReadFileInput, readIngest } from './ingest-view.ts';
import { decodeReport, findIngest, ingestsOf, startIngest } from './ingests.ts';
import { jobFailed, JOBS } from './jobs.ts';
import { showVideo } from './media.ts';
import { showPicture } from './picture.ts';
import { readReference } from './references.ts';
import { type AddTool, type AttachmentPort, LINE_CHARS, type ToolContext } from './types.ts';

const Version = systemRow('sys_file', ['id', 'size', 'sha256', 'created_at']);
const LINE_WRAP = new RegExp(`.{${LINE_CHARS}}(?=.)`, 'gu');

/** The person's newest files of that exact name, in their own chat alone. */
const versionsOf = Effect.fnUntraced(function* (x: ToolContext, name: string) {
	const { authority: a, conv } = x,
		member = memberId(a);
	if (
		!internal(a) ||
		!x.inApp ||
		x.child ||
		a.preview ||
		a.kiosk ||
		conv.owner !== member ||
		conv.parent ||
		conv.integration ||
		conv.envoy ||
		conv.run
	)
		return err('Look up versions in your own workspace chat.');
	const versions = yield* x.engine.db.rows(Version, {
		text: `SELECT id, size, sha256, created_at FROM sys_file
					WHERE created_by = $1 AND name = $2 AND mime <> $3
					AND field IN ('sys_conversation.inputs', 'sys_conversation.outputs')
					ORDER BY created_at DESC, id DESC LIMIT 16`,
		params: [member, name, REFERENCE.mime]
	});
	return ok({ versions: [...versions] });
});

/** The files people attached to this conversation, as its messages list them. */
const attachedTo = Effect.fnUntraced(function* (x: ToolContext) {
	const [r] = yield* x.engine.db.read([
		{
			text: `SELECT i - 'message' AS file FROM sys_conversation c, jsonb_array_elements(c.inputs) i WHERE c.id = $1`,
			params: [x.conv.id]
		}
	]);
	return (r?.rows ?? []).flatMap(({ file }) => (isObj(file) ? [file] : []));
});

/** Why `id` reads as no file: what it is instead, a call or a path of the workspace's source. */
const unreadable = Effect.fnUntraced(function* (
	x: ToolContext,
	id: string,
	attached: readonly { readonly [key: string]: Json }[]
) {
	const called = (yield* x.output(id)) !== undefined,
		readsSource =
			(x.draft ?? x.workspace) !== undefined && (x.audience === 'staff' || x.audience === 'system');
	const instead = called
		? ` It is a call: read_output { call: ${JSON.stringify(id)} } reads its result.`
		: !/[\\/]|\.[A-Za-z0-9]{1,5}$/.test(id)
			? ''
			: ` read_file reads conversation and record files by id, not workspace source${readsSource ? ': workspace_read { path } reads that' : ''}.`;
	const files = attached.slice(-20).map((file) => `${String(file['name'])} ${String(file['id'])}`);
	return err(
		`No file you can read has this id.${instead}${files.length === 0 ? '' : ` This conversation's files: ${files.join(', ')}`}`
	);
});

/** A file whole, as the host answers it: a picture in the turn's view, or its text. */
const readWhole = Effect.fn('AgentTool.readStored')(function* (
	x: ToolContext,
	port: AttachmentPort,
	file: Json,
	named: { readonly id: string; readonly name: string }
) {
	const got = yield* port.read(file).pipe(Port.call('files', 30000));
	if (
		Predicate.isObject(got) &&
		'bytes' in got &&
		got.bytes instanceof Uint8Array &&
		'mime' in got &&
		typeof got.mime === 'string'
	)
		return ok({ attached: yield* showPicture(x, { mime: got.mime, bytes: got.bytes, ...named }) });
	return ok(
		yield* Schema.decodeUnknownEffect(Schema.Json)(got).pipe(
			Effect.mapError((error) =>
				FuselageError.make('invalid_input', 'decode', error.message, error)
			)
		)
	);
});

/** How a file reads: by its type, and as text when a type nothing here parses holds text all the same. */
const routeOf = Effect.fnUntraced(function* (x: ToolContext, file: SourceFile) {
	const typed = route(file.mime, file.name),
		files = x.engine.files;
	const unread =
		typed === 'unsupported' ||
		(typed === 'convert' && x.ingest === undefined && TEXT_MIME.test(file.mime));
	const sniffed =
		unread &&
		!/^(audio|video|image)\//.test(file.mime) &&
		file.size <= TEXT_SNIFF_BYTES &&
		files !== undefined &&
		isUtf8Text(yield* files.get(file.key, file.size));
	return { how: sniffed ? ('text' as const) : typed, sniffed };
});

const readFile = Effect.fn('AgentTool.readFile')(function* (
	x: ToolContext,
	given: string,
	i: ReadFileInput
) {
	const slash = given.indexOf('/');
	if (given.includes('@') || (slash >= 0 && fileId(given.slice(0, slash))))
		return yield* readReference(x, given, i);
	const path = i.path?.replace(/^\/+|\/+$/g, '') || undefined,
		{ source: id, found } = yield* findIngest(x, given, path);
	if (found !== undefined) return yield* readIngest(x, found, i);

	const file = yield* sourceFile(x, id);
	if (file?.mime === REFERENCE.mime) return yield* readReference(x, file.id, i);
	if (x.attachments === undefined) return err('This host reads no files.');
	const attached = yield* attachedTo(x),
		input = attached.find((one) => one['id'] === id);
	if (input === undefined && !(yield* canRead(x, id))) return yield* unreadable(x, id, attached);
	if (file === undefined)
		return yield* readWhole(x, x.attachments, input ?? { id }, { id, name: id });
	if (path !== undefined && !isArchive(file.mime, file.name))
		return err(`${file.name} is not an archive: path names a file inside a zip, tar or tar.gz.`);

	const { how, sniffed } = yield* routeOf(x, file),
		files = x.engine.files;
	if (how === 'video' && x.engine.convert?.transform !== undefined)
		return yield* showVideo(x, x.engine.convert.transform, file);
	if (how === 'video' || how === 'unsupported')
		return err(unparsed(file.name, file.mime, file.size));
	const part = [path, i.offset, i.limit, i.find, i.page].some((asked) => asked !== undefined);
	const converts = how === 'convert' || how === 'audio';
	if (!converts && !sniffed && !part && i.image === undefined)
		return yield* readWhole(x, x.attachments, input ?? { id }, file);
	if (files === undefined || (converts && x.ingest === undefined))
		return err('This host cannot parse files.');

	const { job, output } = yield* startIngest(x, files, { file, how, password: i.password, path });
	const settled = yield* x.jobs.wait([job], x.inlineMs ?? JOBS.inlineMs);
	if (settled === null)
		return ok({
			reading: file.name,
			job,
			note: `Still being read. wait { jobs: ['${job}'] } returns when it ends.`
		});
	const failed = jobFailed(settled.result);
	if (failed !== undefined) return err(failed);
	const ready = (yield* ingestsOf(x)).findLast((one) => one.ingest.output === output);
	if (ready === undefined) return err('This conversation is gone.');
	const answer = yield* guard(readIngest(x, ready, i)),
		report = decodeReport(settled.result);
	if (!('result' in answer) || Option.isNone(report)) return answer;
	const { result } = answer,
		{ lines } = report.value;
	if (typeof result === 'string')
		return ok([...lines.map((line) => line.trim()), result].join('\n'));
	return isObj(result) ? ok({ ...result, about: lines }) : answer;
});

export function bindReadFile(x: ToolContext, add: AddTool): void {
	add(readFileTool, function* (i) {
		if (i.name === undefined)
			return i.id ? yield* readFile(x, i.id, i) : err('Give a file id or an exact name.');
		if (!i.name.trim() || Object.keys(i).length !== 1)
			return err('Give the exact file name alone.');
		return yield* versionsOf(x, i.name);
	});
	add(readOutputTool, function* ({ call, offset, limit, find }) {
		const whole = yield* x.output(call);
		if (whole === undefined) return err(`No call '${call}' has a result in this conversation.`);
		// (a line past what a page shows of one is carried on to the next, so nothing is out of reach)
		const text = outputText(whole).replace(LINE_WRAP, '$&\n');
		if (find === undefined) return ok(filePage(call, text, offset, limit));
		const { total, hits } = grep(text, find, limit ?? 100, 'text');
		return ok(
			[`${total} lines hold '${find}'`, ...hits.map((hit) => `${hit.from}: ${hit.text}`)].join('\n')
		);
	});
}
