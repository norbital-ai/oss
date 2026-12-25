// `run_js` ("Agents' scripts" and "Running a file"): an agent's JavaScript, run in a fresh guest
// isolate through `GuestIsolates`, never in the engine. Inline code is the body of one async function whose only
// crossing is `http`. A file is a skill's or a repository reference's script run as written (a reference's never has
// `fetch`): the host's confined bundler makes its tree one module
// (`Bundler`), and the isolate runs that bundle over a virtual Node (`run-js-node.ts`) whose crossings are its mounts,
// its outputs and `fetch`. HTTP is sent (`script-http.ts`) only for a run granted it; every other call is refused.
// The files a run returns are classified by their bytes, and an executable or an unrecognized binary is never kept.
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import {
	CONVERT_MIME,
	DOWNLOAD,
	type GuestFinal,
	type GuestTurn,
	media_type,
	Port,
	type PortFailure,
	type ScriptDiagnostic
} from '@norbital-ai/host-api';
import { Clock, Effect, Option, Predicate, Result, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { SVG } from '../../protocol/attachments.ts';
import type { FuselageError } from '../../protocol/errors.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import { LIMITS } from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import { PRELUDE } from '../guest/prelude.ts';
import type { Bundler, GuestIsolates, GuestSession, Http } from '../ports.ts';
import type { ToolAnswer } from './ai.ts';
import { checkScript, type ScriptTypes } from './code-mode-check.ts';
import { explainInputBlockCollision } from './code-mode-input-blocks.ts';
import { formatCodeModeFailure, formatCodeModeSuccess, resultWarnings } from './code-mode-result.ts';
import { crossing, errorIn, summarizeCrossing } from './code-mode-trace.ts';
import { isValidUtf8 } from './ingest.ts';
import { given, isList, isObj } from './json.ts';
import { permissionScopeOf } from './permission-scope.ts';
import { BUFFER_SHIM, NODE_SHIM } from './run-js-node.ts';
import { fetchOne, ScriptRequest, sendText } from './script-http.ts';

const MiB = 1024 * 1024;
/** The script's walls besides the host's CPU (what is left of the unit's 3 s) and its 256 MiB heap. */
export const RUN_JS = {
	wallMs: 60_000,
	answerBytes: 4 * MiB,
	/** Console text kept (characters); past it lines are counted, not kept. */
	consoleChars: MiB,
	/** What a file run writes to /out, and the conversation files it is handed at /in. */
	outBytes: 64 * MiB,
	inBytes: 64 * MiB,
	/** Private TypeScript is parsed on the host. Bound the graph before reading any blobs. */
	sourceBytes: 128 * 1024,
	sourceFiles: 32,
	/** A bundle, a cold bundler included. */
	bundleMs: 60_000,
	/** Bound guest requests before dispatch. Sixteen maximum HTTP responses already hold 64 MiB. */
	batch: 16,
	toolCalls: 200
} as const;

// The script is the body of one async function, and everything before it sits on its first line, so the module's
// lines are the script's (a column on line 1 is offset by the head's length).
const HTTP =
	"const http = (request) => globalThis[Symbol.for('norbital.fuselage.call')]('http', [request]).catch((e) => { throw Object.assign(new Error(e.message), { kind: e.kind }); }); ";
// totals without `by` are one row, and the answer of one read is that read: a script that built its request as it ran, or
// hands the answer on, reads both as any other
const TOOL =
	"const totals = (answer) => { for (const one of Object.values(answer)) if (one !== null && typeof one === 'object' && !('rows' in one)) Object.defineProperty(one, 'rows', { value: [one] }); const [only, ...others] = Object.values(answer); if (others.length === 0 && only !== null && typeof only === 'object') for (const key of ['rows', 'total', 'next', 'count']) if (key in only && !(key in answer)) Object.defineProperty(answer, key, { value: only[key] }); return answer; }; const tool = (name, input) => globalThis[Symbol.for('norbital.fuselage.call')]('tool', [name, input]).then((answer) => (name === 'read' ? totals(answer) : answer), (e) => { throw Object.assign(new Error(e.message), { kind: e.kind }); }); const tools = new Proxy({}, { get(_, k) { return typeof k === 'string' ? (arg = {}) => tool(k, arg) : undefined; } }); ";
/** The shape `input.files` has: the conversation files a call names, in its order. */
export const FILE_SHAPE = '{ id, name, type, size, bytes: Uint8Array }';
// the files cross as bytes, never text: a property a file or the list lacks throws, naming the shape
const FILES = `const fileShape = '${FILE_SHAPE}'; const strict = (target, what) => new Proxy(target, { get(t, k) { if (typeof k === 'string' && !(k in t) && k !== 'toJSON' && k !== 'then') throw new TypeError(\`\${what} has no '\${k}': \${Array.isArray(t) ? \`it is an array of \${t.length} \${fileShape}\` : \`each file is \${fileShape}\`}\`); return t[k]; } }); input.files = strict((await globalThis[Symbol.for('norbital.fuselage.call')]('files', [])).map((f, i) => strict(f, \`input.files[\${i}]\`)), 'input.files'); `;
const headOf = (http: boolean, tool: boolean, files: boolean, inputsJson: string | undefined) =>
	`${http ? HTTP : ''}${tool ? TOOL : ''}${inputsJson === undefined ? '' : `const inputs = Object.freeze(${inputsJson}); `}export default { run: async (input) => { ${files ? FILES : ''}`;

/** `line:column` in the script, from a `guest.mjs` position; `undefined` inside the head (the `http` wrapper). */
const at = (head: number, line: number, column: number): string | undefined => {
	if (line > 1) return `line ${line}:${column}`;
	return column > head ? `line 1:${column - head}` : undefined;
};
const positionIn = (head: number, text: string): string | undefined =>
	[...text.matchAll(/guest\.mjs:(\d+):(\d+)/g)]
		.map(([, line, column]) => at(head, Number(line), Number(column)))
		.find((where) => where !== undefined);
const located = (text: string, where: string | undefined) =>
	where === undefined ? text : `${text} (${where})`;

/** A session's failure in the script's terms: its walls by name, a syntax error at its line. */
const failureOf = (error: FuselageError, head: number): string => {
	const cause = error.cause;
	const message =
		Predicate.hasProperty(cause, 'message') && Predicate.isString(cause.message)
			? cause.message
			: '';
	// a compile error is the host's: V8 puts its position at the end of the message
	const syntax = / \[guest\.mjs:(\d+):(\d+)\]$/.exec(message);
	return syntax === null
		? error.message
		: located(
				`SyntaxError: ${message.slice(0, syntax.index)}`,
				at(head, Number(syntax[1]), Number(syntax[2]))
			);
};
const HttpCall = Schema.fromJsonString(Schema.Tuple([ScriptRequest]));
/** Inline code's own tools: `tool(name, input)`. */
const ToolCall = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Json]));
/** A bytes value across the bridge: its index among the call's bytes. */
const Bin = Schema.Struct({ $bin: Schema.Number });
const FetchCall = Schema.fromJsonString(
	Schema.Tuple([Schema.Struct({ ...ScriptRequest.fields, body: Schema.optionalKey(Bin) })])
);
const OutCall = Schema.fromJsonString(
	Schema.Tuple([
		Schema.Struct({ files: Schema.Array(Schema.Struct({ path: Schema.String, bytes: Bin })) })
	])
);
const decodeHttpCall = Schema.decodeUnknownOption(HttpCall);
const decodeToolCall = Schema.decodeUnknownOption(ToolCall);
const decodeFetchCall = Schema.decodeUnknownOption(FetchCall);
const decodeOutCall = Schema.decodeUnknownOption(OutCall);
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const utf8 = new TextEncoder();
/** One crossing's answer, as the prelude's `give` parses it: a JSON text and its bytes. */
type Answer = { readonly text: string; readonly bins: readonly Uint8Array[] };
const answered = (value: Json, bins: readonly Uint8Array[] = []): Answer => ({
	text: JSON.stringify({ ok: true, value }),
	bins
});
const thrown = (kind: string, message: string): Answer => ({
	text: JSON.stringify({ ok: false, error: { kind, message } }),
	bins: []
});
const refuse = (message: string) => thrown('invalid', message);
const unsent = (failure: PortFailure) =>
	thrown(failure._tag === 'Unavailable' ? 'unavailable' : failure.kind, failure.message);
const filesGiven = (files: ScriptFiles) =>
	answered(
		files.map(({ id, name, type, bytes }, i) => ({ id, name, type, size: bytes.byteLength, bytes: { $bin: i } })),
		files.map(({ bytes }) => bytes)
	);

/** A call a script made that the person must confirm first. */
export type PendingInnerConfirm = {
	readonly name: string;
	readonly input: Json;
	readonly scope: string;
	readonly revision?: string;
};
/** The catalogue's tools, for a script. */
export type Tool = (name: string, input: unknown) => Effect.Effect<ToolAnswer>;
/** What an inline run's calls leave: their trace, what its reads need said, and the call that paused it for the person. */
type Crossings = {
	readonly trace: ScriptTraceEntry[];
	readonly notes: Map<string, string>;
	/** The refusals its calls got, in the tools' own words. */
	readonly failed: string[];
	paused: PendingInnerConfirm | undefined;
};
/** Totals `read` says by currency: `12.50 CNY, 3.00 USD`. */
const WITH_CURRENCY = /^-?\d[\d.]* [A-Z]{3}(?:, |$)/;
const saidByCurrency = (rows: readonly Json[]): ReadonlySet<string> =>
	new Set(
		rows.flatMap((row) =>
			(isObj(row) ? [row['sum'], row['avg'], row['min'], row['max']] : []).flatMap((of) =>
				Object.entries(isObj(of) ? of : {}).flatMap(([money, value]) =>
					typeof value === 'string' && WITH_CURRENCY.test(value) ? [money] : []
				)
			)
		)
	);
/**
 * Notes what a read's answer alone may not show: totals said by currency, and a page that holds fewer rows than were
 * asked, until the script asks for the next.
 */
const noteRead = ({ notes }: Crossings, input: Json, result: Json): void => {
	const request = isObj(input) ? input['request'] : undefined;
	if (!isObj(request) || !isObj(result)) return;
	for (const [name, node] of Object.entries(request)) {
		const page = result[name];
		if (!isObj(node) || !isObj(page)) continue;
		if (typeof node['after'] === 'string') notes.delete(node['after']);
		const rows = isList(page['rows']) ? page['rows'] : [page],
			{ limit } = node;
		for (const money of saidByCurrency(rows))
			notes.set(
				`${name}.${money}`,
				`${name}: ${money} is in several currencies, so its totals are text that names each ("12.50 CNY, 3.00 USD"). For numbers, add its currency to by`
			);
		if (typeof page['next'] !== 'string' || (typeof limit === 'number' && limit <= rows.length)) continue;
		const of = typeof page['total'] === 'number' ? ` of ${page['total']}` : '';
		notes.set(
			page['next'],
			`${name}: the first ${rows.length}${of} rows alone were read. Page on with after: <the answer's next>, or total them with aggregate`
		);
	}
};
/** A script that changes something. */
const WRITES = /\btools\s*\??\.\s*(?:act|run|sync|settings|decide)\b/;
const pause = (left: Crossings, inner: PendingInnerConfirm): Answer => {
	left.paused ??= inner;
	return refuse('__confirm_pause__');
};
const callTool = Effect.fnUntraced(function* (
	run: RunJs,
	tool: Tool,
	left: Crossings,
	args: string
): Effect.fn.Return<Answer> {
	const decoded = decodeToolCall(args);
	if (Option.isNone(decoded)) return refuse('tool takes (name, input)');
	const [name, input] = decoded.value;
	const from = yield* Clock.currentTimeMillis;
	const answer = yield* tool(name, input);
	const ms = (yield* Clock.currentTimeMillis) - from;
	if (!('result' in answer)) {
		if (run.allowConfirm === false)
			return refuse("this call needs the person's confirmation: make it as its own tool call");
		const inner = { name, input: answer.input ?? input, ...answer.inner };
		const scope = answer.scope ?? permissionScopeOf(inner.name, inner.input);
		return pause(left, given({ ...inner, scope, revision: answer.revision }));
	}
	const { result } = answer,
		failed = errorIn(result);
	const summary = summarizeCrossing(name, input, result);
	left.trace.push(crossing(left.trace, { name, input }, { ms, ok: failed === undefined, summary }));
	if (name === 'read') noteRead(left, input, result);
	const { notes = [] } = answer;
	// (nothing is written by an answer that lacks a part of what was asked)
	if (failed === undefined && answer.partial === true && WRITES.test(run.code)) return refuse(`${name}: ${notes.join('\n')}`);
	for (const note of notes) left.notes.set(note, note);
	if (failed !== undefined) left.failed.push(`${name}: ${failed}`);
	// a failed call throws at its line with the tool's own words, never a value the script reads on past
	return failed === undefined ? answered(result) : refuse(`${name}: ${failed}`);
});
const READS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
const callHttp = Effect.fnUntraced(function* (
	run: RunJs,
	http: Http['Service'],
	left: Crossings,
	args: string
): Effect.fn.Return<Answer> {
	const decoded = decodeHttpCall(args);
	if (Option.isNone(decoded)) return refuse('http takes { method?, url, headers?, body? }');
	const [{ method: verb = 'GET', url, ...rest }] = decoded.value,
		method = verb.toUpperCase(),
		request = { method, url, ...rest };
	if (run.httpSendNeedsConfirm === true && !READS.has(method))
		return pause(left, { name: 'http', input: request, scope: 'http:send' });
	const from = yield* Clock.currentTimeMillis;
	const got = yield* sendText(http, request);
	const ms = (yield* Clock.currentTimeMillis) - from;
	const came = Result.match(got, { onFailure: () => 'failed', onSuccess: ({ status }) => `→ ${status}` });
	const entry = { ms, ok: Result.isSuccess(got), summary: `${method} ${url} ${came}` };
	left.trace.push(crossing(left.trace, { name: 'http', input: { method, url } }, entry));
	return Result.match(got, { onFailure: unsent, onSuccess: (response) => answered(response) });
});
/** Inline code's crossings: the files it was given, `tool`, and `http` for a run granted it. */
const serveInline = (run: RunJs, left: Crossings, member: string, args: string): Effect.Effect<Answer> => {
	const { files = [], http, tool } = run;
	if (member === 'files' && files.length > 0) return Effect.succeed(filesGiven(files));
	if (member === 'tool' && tool !== undefined) return callTool(run, tool, left, args);
	if (member !== 'http') return Effect.succeed(refuse(`a script can only call http, not '${member}'`));
	return http === undefined ? Effect.succeed(refuse('this run has no http')) : callHttp(run, http, left, args);
};

type Resource = 'cpu_budget' | 'memory' | 'wall' | 'calls';
type Outcome =
	| { readonly ok: true; readonly answer: Json }
	| { readonly ok: false; readonly error: string; readonly limit?: Resource };
const limited = (limit: Resource, reason: string): Outcome => ({
	ok: false, limit, error: `${reason}. Reduce the work or explain the limit. Check prior effects before retrying.`
});
/** How a run's failures read: a throw (name, message, stack) and a session's own failure. */
type Failures = {
	readonly thrown: (name: string, message: string, stack: string) => string;
	readonly session: (error: FuselageError) => string;
};
/** A script in a fresh isolate, and the host's side of it. */
type Execution = {
	readonly guest: GuestIsolates['Service'];
	readonly source: string;
	readonly input: Json;
	readonly invocation: string;
	readonly log: ConsoleLog;
	readonly serve: (member: string, args: string, bins: readonly Uint8Array[]) => Effect.Effect<Answer>;
	/** Whether a call paused the run for the person: the guest is not answered again. */
	readonly paused?: () => boolean;
	readonly failures: Failures;
};
const ended = (final: GuestFinal, failures: Failures): Outcome => {
	if (final[0] === 'error') return { ok: false, error: failures.thrown(final[1], final[2], final[3]) };
	if (final[0] !== 'ok') return { ok: false, error: final[1] };
	if (utf8.encode(final[1]).byteLength > RUN_JS.answerBytes)
		return { ok: false, error: `the answer is over ${RUN_JS.answerBytes / MiB} MiB` };
	const answer = decodeJsonString(final[1]);
	return Option.isSome(answer)
		? { ok: true, answer: answer.value }
		: { ok: false, error: 'the answer is not JSON' };
};
/** Why a batch of calls does not run, with `left` of the script's calls to go. */
const overLimit = (calls: number, left: number): Outcome | undefined => {
	if (calls === 0)
		return { ok: false, error: 'the script awaits something that never settles (only tool and http answer)' };
	if (calls > RUN_JS.batch)
		return limited('calls', `At most ${RUN_JS.batch} calls per batch. This batch did not run`);
	if (calls > left)
		return limited('calls', `At most ${RUN_JS.toolCalls} host calls per script. This batch did not run`);
	return undefined;
};
/** The guest loop: answers each batch of calls until the body settles. */
const drive = Effect.fnUntraced(function* (
	{ failures, input, invocation, log, paused, serve }: Execution,
	session: GuestSession
): Effect.fn.Return<Outcome, FuselageError> {
	let turn = yield* session.start({
		kind: 'tool',
		path: ['run'],
		input: JSON.stringify([input]),
		ctx: '{}',
		invocation
	});
	let left: number = RUN_JS.toolCalls;
	for (;;) {
		print(log, turn);
		const [final, calls, bins, ranTimer] = turn.taken;
		if (ranTimer) {
			turn = yield* session.take;
			continue;
		}
		if (final !== null) return ended(final, failures);
		const refused = overLimit(calls.length, left);
		if (refused !== undefined) return refused;
		left -= calls.length;
		const answers = yield* Effect.forEach(
			calls,
			([member, args], i) => serve(member, args, bins[i] ?? []),
			{ concurrency: 4 }
		);
		if (paused?.() === true) return { ok: false, error: '__confirm_pause__' };
		turn = yield* session.give({
			ids: calls.map((call) => call[3]),
			texts: answers.map(({ text }) => text),
			bins: answers.map((answer) => answer.bins)
		});
	}
});
/** A host can impose a smaller budget than the defaults advertised at the start of a turn. */
const broken = (error: FuselageError, failures: Failures): Outcome => {
	if (error.code === 'cpu_budget') return limited(error.code, 'CPU budget exhausted');
	if (error.code === 'memory') return limited(error.code, 'Memory budget exhausted');
	return { ok: false, error: failures.session(error) };
};
const execute = (run: Execution): Effect.Effect<Outcome> =>
	run.guest
		.open(
			{ source: run.source },
			{
				prelude: PRELUDE,
				seed: globalThis.crypto.randomUUID(),
				memory_mib: LIMITS.guestMemoryMiB,
				once: true
			}
		)
		.pipe(
			Effect.flatMap((session) => drive(run, session)),
			Effect.scoped,
			Effect.catch((error) => Effect.succeed(broken(error, run.failures))),
			Effect.timeoutOrElse({
				duration: RUN_JS.wallMs,
				orElse: () => Effect.succeed(limited('wall', `Time limit exceeded (${RUN_JS.wallMs / 1000} s)`))
			})
		);

const ascii = (b: Uint8Array, at: number, length: number): string =>
	String.fromCharCode(...b.subarray(at, at + length));
const starts = (b: Uint8Array, magic: readonly number[]) => magic.every((x, i) => b[i] === x);
/** ELF, PE (and DOS), Mach-O thin and fat. */
const EXECUTABLES = [
	[0x7f, 0x45, 0x4c, 0x46],
	[0x4d, 0x5a],
	[0xfe, 0xed, 0xfa, 0xce],
	[0xfe, 0xed, 0xfa, 0xcf],
	[0xce, 0xfa, 0xed, 0xfe],
	[0xcf, 0xfa, 0xed, 0xfe],
	[0xca, 0xfe, 0xba, 0xbe]
];
// a zip is an office document by its name, else an archive; a legacy (OLE) office file only by its name
const ZIPPED: { readonly [ext: string]: string } = {
	docx: CONVERT_MIME.docx,
	pptx: CONVERT_MIME.pptx,
	odt: CONVERT_MIME.odt,
	epub: CONVERT_MIME.epub,
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	ods: 'application/vnd.oasis.opendocument.spreadsheet',
	odp: 'application/vnd.oasis.opendocument.presentation'
};
const OLE: { readonly [ext: string]: string } = {
	doc: 'application/msword',
	xls: 'application/vnd.ms-excel',
	ppt: 'application/vnd.ms-powerpoint'
};
const ARCHIVES: readonly (readonly [magic: readonly number[], mime: string])[] = [
	[[0x1f, 0x8b], 'application/gzip'],
	[[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], 'application/x-7z-compressed'],
	[[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], 'application/x-xz'],
	[[0x42, 0x5a, 0x68], 'application/x-bzip2']
];
const TEXT: { readonly [ext: string]: string } = {
	csv: 'text/csv',
	tsv: 'text/tab-separated-values',
	json: 'application/json',
	md: 'text/markdown',
	markdown: 'text/markdown',
	svg: SVG
};
/**
 * What a returned file is, by its bytes (the name only tells office documents and text kinds apart): media, an office
 * document or a PDF, an archive, or UTF-8 text. An executable or any other binary is refused.
 */
export function output_type(
	bytes: Uint8Array,
	name: string
): { mime: string } | { refused: string } {
	const head = bytes.subarray(0, DOWNLOAD.headBytes),
		binary = bytes.includes(0),
		ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
	// every executable header holds a NUL, so a text that happens to start "MZ" stays text
	if (binary && EXECUTABLES.some((magic) => starts(head, magic)))
		return { refused: 'an executable' };
	const media = media_type(head);
	if (media !== undefined) return { mime: media };
	if (ascii(head, 0, 4) === 'PK\x03\x04' || ascii(head, 0, 4) === 'PK\x05\x06')
		return { mime: ZIPPED[ext] ?? 'application/zip' };
	const legacy = OLE[ext];
	if (legacy !== undefined && starts(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
		return { mime: legacy };
	const archive = ARCHIVES.find(([magic]) => starts(head, magic));
	if (archive !== undefined) return { mime: archive[1] };
	if (ascii(head, 257, 5) === 'ustar') return { mime: 'application/x-tar' };
	if (!binary && isValidUtf8(bytes)) return { mime: TEXT[ext] ?? 'text/plain' };
	return { refused: 'not a recognized file type' };
}

const Returned = Schema.Struct({
	files: Schema.Array(
		Schema.Union([
			Schema.Struct({ name: Schema.NonEmptyString, text: Schema.String }),
			Schema.Struct({ name: Schema.NonEmptyString, base64: Schema.Uint8ArrayFromBase64 })
		])
	)
});
const decodeReturned = Schema.decodeUnknownOption(Returned);
export type RunJsFile = {
	readonly name: string;
	readonly mime: string;
	readonly bytes: Uint8Array;
};
/** Keeps a returned file as the person's output (`storeFile`) and answers its reference; absent, files are refused. */
type Keep = ((file: RunJsFile) => Effect.Effect<Json, EngineError | PortFailure>) | undefined;
/** The conversation files a call names, in its order. */
type ScriptFiles = readonly {
	readonly id: string;
	readonly name: string;
	readonly type: string;
	readonly bytes: Uint8Array;
}[];
export type RunJs = ScriptTypes & {
	readonly code: string;
	readonly input: Json;
	readonly guest: GuestIsolates['Service'];
	/** Only for a run granted HTTP: the script then has `http`. */
	readonly http: Http['Service'] | undefined;
	readonly tool?: Tool | undefined;
	/** The script reads them as `input.files`, `FILE_SHAPE`, their bytes crossing as bytes. */
	readonly files?: ScriptFiles;
	/** The call id: the guest invocation's. */
	readonly invocation: string;
	readonly keep: Keep;
	/** When true, non-read HTTP sends pause at the bridge for confirmation. */
	readonly httpSendNeedsConfirm?: boolean | undefined;
	/** When false, any confirmation attempt fails closed instead of pausing (used by `ai.infer`). */
	readonly allowConfirm?: boolean | undefined;
};
/** The console a run printed, at most `consoleChars`; past it lines are counted. */
type ConsoleLog = { readonly lines: string[]; chars: number; dropped: number };
const emptyLog = (): ConsoleLog => ({ lines: [], chars: 0, dropped: 0 });
/** The levels whose lines carry no label. */
const UNLABELLED: ReadonlySet<string> = new Set(['log', 'info']);
const print = (log: ConsoleLog, { dropped, lines }: GuestTurn): void => {
	log.dropped += dropped;
	for (const [level, line] of lines) {
		const text = UNLABELLED.has(level) ? line : `${level}: ${line}`;
		if (log.chars + text.length > RUN_JS.consoleChars) {
			log.dropped++;
			continue;
		}
		log.lines.push(text);
		log.chars += text.length;
	}
};
type Printed = { readonly console?: readonly string[]; readonly dropped?: number };
const printed = ({ dropped, lines }: ConsoleLog): Printed => ({
	...(lines.length === 0 ? {} : { console: lines }),
	...(dropped === 0 ? {} : { dropped })
});
type Kept = {
	readonly kept: readonly Json[];
	readonly refused: readonly Json[];
	/** A store that failed, which ended the export: the files already kept stay, so the error is told with them. */
	readonly failed?: string;
};
/** Each file classified and kept, or refused with the reason. */
const keepAll = Effect.fn('Agents.runJsKeep')(function* (
	files: readonly { readonly name: string; readonly bytes: Uint8Array }[],
	keep: Keep
): Effect.fn.Return<Kept> {
	const kept: Json[] = [],
		refused: Json[] = [];
	for (const { bytes, name } of files) {
		const type = output_type(bytes, name);
		if ('refused' in type) {
			refused.push({ name, reason: type.refused });
			continue;
		}
		if (keep === undefined) {
			refused.push({ name, reason: 'this workspace keeps no files' });
			continue;
		}
		const stored = yield* Effect.result(keep({ name, mime: type.mime, bytes }));
		if (Result.isFailure(stored))
			return { kept, refused, failed: `${name} was not kept: ${stored.failure.message}` };
		kept.push(stored.success);
	}
	return { kept, refused };
});
/**
 * Runs the script and answers what the model sees: `{ answer, refused?, console?, dropped? }` (its returned files
 * replaced by their references) or `{ error, console?, dropped? }`.
 */
export type RunJsOutcome =
	| {
			readonly kind: 'done';
			readonly value: Json;
			readonly trace: readonly ScriptTraceEntry[];
	  }
	| {
			readonly kind: 'confirm';
			readonly inner: PendingInnerConfirm;
			readonly trace: readonly ScriptTraceEntry[];
	  };

export const runJs = Effect.fn('Agents.runJs')(function* (
	run: RunJs
): Effect.fn.Return<RunJsOutcome, PortFailure> {
	const left: Crossings = { trace: [], notes: new Map(), failed: [], paused: undefined },
		{ trace } = left;
	const script = yield* checkScript(run.code, run.http !== undefined, run);
	if ('refused' in script) return { kind: 'done', trace, value: script.refused };
	const { files = [], http, tool } = run,
		{ blocks, js, warnings } = script,
		inputs = blocks.inputs && JSON.stringify(blocks.inputs),
		head = headOf(http !== undefined, tool !== undefined, files.length > 0, inputs),
		log = emptyLog();
	const outcome = yield* execute({
		guest: run.guest,
		source: `${head}${js}\n} };${/\bBuffer\b/.test(js) ? BUFFER_SHIM : ''}`,
		input: run.input,
		invocation: run.invocation,
		log,
		serve: (member, args) => serveInline(run, left, member, args),
		paused: () => left.paused !== undefined,
		failures: {
			thrown: (name, message, stack) =>
				located(`${name}: ${message}`, positionIn(head.length, stack)),
			session: (error) => failureOf(error, head.length)
		}
	});
	if (left.paused !== undefined) return { kind: 'confirm', inner: left.paused, trace };
	const result =
		!outcome.ok && outcome.error.startsWith('SyntaxError:')
			? { ...outcome, error: explainInputBlockCollision(blocks, outcome.error) }
			: outcome;
	// (a failure the script took and went on from, saying nothing of it)
	const answer = JSON.stringify([result.ok ? result.answer : null, printed(log)]),
		taken = left.failed.filter((said) => !answer.includes(JSON.stringify(said).slice(1, -1)));
	return {
		kind: 'done',
		trace,
		value: yield* scriptResult(result, run.keep, printed(log), trace, [
			...warnings.map((w) => ({ code: w.code, message: `(line ${w.line}) ${w.message}` })),
			...[...left.notes.values()].map((message) => ({ code: 'read', message })),
			...[...new Set(taken)].map((said) => ({ code: 'call', message: `The script went on past a call that failed: ${said}` }))
		])
	};
});

const NO_FILES: Kept = { kept: [], refused: [] };
const FILES_SHAPE = 'files must be [{ name, text } | { name, base64 }]';
const looksReturned = (files: Json | undefined) =>
	isList(files) && files.some((file) => isObj(file) && ('text' in file || 'base64' in file));
/** The files an answer returns, kept: an array named `files` of anything else is ordinary data. */
const keepReturned = Effect.fnUntraced(function* (answer: Json, keep: Keep): Effect.fn.Return<Kept | undefined> {
	if (!isObj(answer) || !('files' in answer)) return undefined;
	const returned = decodeReturned(answer);
	if (Option.isNone(returned))
		return looksReturned(answer['files']) ? { ...NO_FILES, failed: FILES_SHAPE } : undefined;
	const files = returned.value.files.map((file) => ({
		name: file.name,
		bytes: 'text' in file ? utf8.encode(file.text) : file.base64
	}));
	return yield* keepAll(files, keep);
});
/** Inline scripts and private modules return the same values, files, warnings and diagnostics. */
const scriptResult = Effect.fn('Agents.scriptResult')(function* (
	outcome: Outcome,
	keep: Keep,
	{ console, dropped }: Printed,
	trace: readonly ScriptTraceEntry[] = [],
	warnings: readonly { readonly code: string; readonly message: string }[] = []
): Effect.fn.Return<Json> {
	const logs = given({ logs: console, dropped });
	const failure = (error: string) => ({ error: formatCodeModeFailure({ error, trace, ...logs }) });
	if (!outcome.ok) return { ...failure(outcome.error), ...(outcome.limit && { limit: outcome.limit }) };
	const { answer } = outcome;
	const files = yield* keepReturned(answer, keep);
	if (files?.failed !== undefined)
		return { ...failure(files.failed), ...(files.kept.length === 0 ? {} : { files: files.kept }) };
	const value = files !== undefined && isObj(answer) ? { ...answer, files: files.kept } : answer;
	return formatCodeModeSuccess({
		value,
		warnings: [
			...warnings,
			...(answer === null && console === undefined && trace.length === 0
				? [{ code: 'NothingReturned', message: 'The script returned nothing: return the value to answer with.' }]
				: []),
			...resultWarnings(value).map((w) => ({ code: w.code, message: `(${w.path || 'root'}) ${w.message}` }))
		],
		...logs,
		refused: files?.refused ?? []
	});
});

export type RunFile = {
	/** The script's path in its tree. */
	readonly entry: string;
	/** The tree (a skill's folder, a repository reference): its digest and every file by its path. */
	readonly digest: string;
	readonly tree: readonly (readonly [path: string, bytes: Uint8Array])[];
	/** `process.argv` after the script. */
	readonly args: readonly string[];
	/** The conversation files the call names, read-only at `/in/<name>`. */
	readonly inputs: ScriptFiles;
	/** A private TypeScript entry's default export receives this input and returns an inline result. */
	readonly module?: Json;
	readonly guest: GuestIsolates['Service'];
	readonly bundler: Bundler['Service'];
	/** Only for a run granted HTTP: the script then has `fetch`. */
	readonly http: Http['Service'] | undefined;
	readonly invocation: string;
	readonly keep: Keep;
};
const ExitCode = Schema.Struct({ exitCode: Schema.Number });
const decodeExitCode = Schema.decodeUnknownOption(ExitCode);
/** A stack frame with its bundle position at the author's `file:line:column`; none for one outside the tree. */
const framed = (map: TraceMap, frame: string): string[] => {
	const position = /guest\.mjs:(\d+):(\d+)/.exec(frame);
	if (position === null) return [];
	const { source, line, column } = originalPositionFor(map, {
		line: Number(position[1]),
		column: Number(position[2]) - 1
	});
	return source === null || line === null || column === null || source.includes('\0')
		? []
		: [frame.replace(position[0], `${source}:${line}:${column + 1}`)];
};
const mapped = (map: string, name: string, message: string, stack: string) => {
	const trace = new TraceMap(map);
	const frames = stack
		.split('\n')
		.filter((line) => /^\s+at /.test(line))
		.flatMap((line) => framed(trace, line));
	return [`${name}: ${message}`, ...frames].join('\n');
};
/** What a file run wrote to /out, each path as last written; every byte written counts. */
type Outputs = { readonly files: Map<string, Uint8Array>; bytes: number };
const writeOut = (outputs: Outputs, args: string, bins: readonly Uint8Array[]): Answer => {
	const decoded = decodeOutCall(args);
	if (Option.isNone(decoded)) return refuse('out takes { files: [{ path, bytes }] }');
	for (const file of decoded.value[0].files) {
		const bytes = bins[file.bytes.$bin];
		if (bytes === undefined) return refuse('out names bytes it did not send');
		outputs.bytes += bytes.byteLength;
		if (outputs.bytes > RUN_JS.outBytes) return refuse(`outputs over ${RUN_JS.outBytes / MiB} MiB`);
		outputs.files.set(file.path, bytes);
	}
	return answered(null);
};
const callFetch = Effect.fnUntraced(function* (
	http: Http['Service'],
	args: string,
	bins: readonly Uint8Array[]
): Effect.fn.Return<Answer> {
	const decoded = decodeFetchCall(args);
	if (Option.isNone(decoded)) return refuse('fetch takes a url and { method?, headers?, body? }');
	const [{ body, headers = {}, method = 'GET', url }] = decoded.value;
	const sent = body && bins[body.$bin];
	const got = yield* fetchOne(
		http,
		given({ method, url, headers: Object.entries(headers), body: sent })
	);
	return Result.match(got, {
		onFailure: unsent,
		onSuccess: (response) =>
			answered(
				{ status: response.status, headers: Object.fromEntries(response.headers), body: { $bin: 0 } },
				[response.body]
			)
	});
});
/** The tree at `/app` and the call's files at `/in`, as the virtual Node mounts them. */
const mounted = ({ inputs, tree }: RunFile) => {
	const mounts = [
		...tree.map(([path, bytes]) => [`/app/${path}`, bytes] as const),
		...inputs.map(({ name, bytes }) => [`/in/${name}`, bytes] as const)
	];
	return answered(
		{ paths: mounts.map(([path]) => path), bytes: mounts.map((_, i) => ({ $bin: i })) },
		mounts.map(([, bytes]) => bytes)
	);
};
/** A file run's crossings: its mounts (a module's are its input files), its outputs, and `fetch` for a run granted it. */
const serveFile = (
	run: RunFile,
	outputs: Outputs,
	member: string,
	args: string,
	bins: readonly Uint8Array[]
): Effect.Effect<Answer> => {
	const module = run.module !== undefined;
	switch (member) {
		case 'mounts':
			return Effect.succeed(module ? filesGiven(run.inputs) : mounted(run));
		case 'out':
			return Effect.succeed(
				module ? refuse('Return files from the module instead of writing /out.') : writeOut(outputs, args, bins)
			);
		case 'fetch':
			return run.http === undefined
				? Effect.succeed(refuse('this run has no fetch'))
				: callFetch(run.http, args, bins);
		default:
			return Effect.succeed(refuse(`a file run can only call fetch, not '${member}'`));
	}
};
/** A script's exit: only a successful one commits /out. */
const exited = Effect.fnUntraced(function* (
	outcome: Outcome,
	outputs: Outputs,
	keep: Keep,
	printed: Printed
): Effect.fn.Return<Json> {
	if (!outcome.ok) return { error: outcome.error, ...(outcome.limit && { limit: outcome.limit }), ...printed };
	const exit = decodeExitCode(outcome.answer);
	if (Option.isNone(exit)) return { error: 'Missing script exit status.', ...printed };
	const { exitCode } = exit.value;
	if (exitCode !== 0) return { exitCode, ...printed };
	const { failed, kept, refused } = yield* keepAll(
		[...outputs.files].map(([name, bytes]) => ({ name, bytes })),
		keep
	);
	return {
		...(failed === undefined ? { exitCode } : { error: failed }),
		...(kept.length === 0 ? {} : { files: kept }),
		...(refused.length === 0 ? {} : { refused }),
		...printed
	};
});
/**
 * Runs a skill's script as written: one bundle from the host's bundler, one fresh isolate over its mounts. Answers
 * `{ exitCode, files?, refused?, console?, dropped? }` (only successful exits commit /out) or
 * `{ error, … }`: a bundle's errors at the author's `file:line:column`, a throw mapped back through the source map.
 */
export const runFile = Effect.fn('Agents.runFile')(function* (run: RunFile): Effect.fn.Return<Json> {
	const bundled = yield* run.bundler
		.bundle({ digest: run.digest, entry: run.entry, files: run.tree })
		.pipe(Port.call('bundler', RUN_JS.bundleMs), Effect.result);
	if (Result.isFailure(bundled))
		return { error: `the script could not be bundled: ${bundled.failure.message}` };
	if ('errors' in bundled.success) return { error: bundled.success.errors.join('\n') };
	const { code, map } = bundled.success;
	const log = emptyLog(),
		outputs: Outputs = { files: new Map(), bytes: 0 };
	const outcome = yield* execute({
		guest: run.guest,
		source: `${code}\n${NODE_SHIM}`,
		input: given({
			entry: `/app/${run.entry}`,
			args: [...run.args],
			http: run.http !== undefined,
			module: run.module
		}),
		invocation: run.invocation,
		log,
		serve: (member, args, bins) => serveFile(run, outputs, member, args, bins),
		failures: {
			thrown: (name, message, stack) => mapped(map, name, message, stack),
			session: (error) => error.message
		}
	});
	return yield* run.module === undefined
		? exited(outcome, outputs, run.keep, printed(log))
		: scriptResult(outcome, run.keep, printed(log));
});
