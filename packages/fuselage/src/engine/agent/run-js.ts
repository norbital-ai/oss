// `run_js` ("Agents' scripts" and "Running a file"): an agent's JavaScript, run in a fresh guest
// isolate through `GuestIsolates`, never in the engine. Inline code is the body of one async function whose only
// crossing is `http`. A file is a skill's or a repository reference's script run as written (a reference's never has
// `fetch`): the host's confined bundler makes its tree one module
// (`Bundler`), and the isolate runs that bundle over a virtual Node (`run-js-node.ts`) whose crossings are its mounts,
// its outputs and `fetch`. HTTP is answered here through `Http` only for a run granted it; every other call is refused.
// The files a run returns are classified by their bytes, and an executable or an unrecognized binary is never kept.
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { Array as EffectArray, Clock, Effect, Option, Predicate, Result, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import {
	CONVERT_MIME,
	DOWNLOAD,
	type GuestTurn,
	type HttpRequest,
	media_type,
	Port,
	type PortFailure,
	type TypingPort
} from '@norbital-ai/host-api';
import { LIMITS } from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import { PRELUDE } from '../guest/prelude.ts';
import type { Bundler, GuestIsolates, Http } from '../ports.ts';
import type { FuselageError } from '../../protocol/errors.ts';
import type { ToolAnswer } from './ai.ts';
import { isValidUtf8 } from './ingest.ts';
import {
	explainInputBlockCollision,
	parseInputBlocks
} from './code-mode-input-blocks.ts';
import {
	formatCodeModeFailure,
	formatCodeModeSuccess,
	lintCodeModeResult,
	permissionScopeOf,
	type CodeModeDiagnostic
} from './code-mode-lint.ts';
import { NODE_SHIM } from './run-js-node.ts';

const MiB = 1024 * 1024;
/** The script's walls besides the host's CPU (what is left of the unit's 3 s) and its 256 MiB heap. */
export const RUN_JS = {
	wallMs: 60_000,
	httpMs: 20_000,
	httpBytes: 4 * MiB,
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
const TOOL =
	"const tool = (name, input) => globalThis[Symbol.for('norbital.fuselage.call')]('tool', [name, input]).catch((e) => { throw Object.assign(new Error(e.message), { kind: e.kind }); }); const tools = new Proxy({}, { get(_, k) { return typeof k === 'string' ? (arg = {}) => tool(k, arg) : undefined; } }); ";
/** The shape `input.files` has: the conversation files a call names, in its order. */
export const FILE_SHAPE = '{ id, name, type, size, bytes: Uint8Array }';
// the files cross as bytes, never text: a property a file or the list lacks throws, naming the shape
const FILES = `const fileShape = '${FILE_SHAPE}'; const strict = (target, what) => new Proxy(target, { get(t, k) { if (typeof k === 'string' && !(k in t) && k !== 'toJSON' && k !== 'then') throw new TypeError(\`\${what} has no '\${k}': \${Array.isArray(t) ? \`it is an array of \${t.length} \${fileShape}\` : \`each file is \${fileShape}\`}\`); return t[k]; } }); input.files = strict((await globalThis[Symbol.for('norbital.fuselage.call')]('files', [])).map((f, i) => strict(f, \`input.files[\${i}]\`)), 'input.files'); `;
/** A type error at `tools.<direct tool>` says where that tool is called: in the turn, as its own tool call. */
const directCall = (message: string, direct: ((name: string) => boolean) | undefined): string => {
	const name = /^Property '([^']+)' does not exist on type '(?:CodeModeTools|Pick<NativeCodeModeTools)/.exec(message)?.[1];
	return name !== undefined && direct?.(name) === true
		? `'${name}' is not a script tool: call it directly, as its own tool call in this step.`
		: message;
};

const headOf = (http: boolean, tool: boolean, files = false, inputsJson?: string) =>
	`${http ? HTTP : ''}${tool ? TOOL : ''}${inputsJson === undefined ? '' : `const inputs = Object.freeze(${inputsJson}); `}export default { run: async (input) => { ${files ? FILES : ''}`;

/** `line:column` in the script, from a `guest.mjs` position; `undefined` inside the head (the `http` wrapper). */
const at = (head: number, line: number, column: number): string | undefined =>
	line > 1 ? `line ${line}:${column}` : column > head ? `line 1:${column - head}` : undefined;
const positionIn = (head: number, text: string): string | undefined => {
	for (const [, line = '0', column = '0'] of text.matchAll(/guest\.mjs:(\d+):(\d+)/g)) {
		const where = at(head, Number(line), Number(column));
		if (where !== undefined) return where;
	}
	return undefined;
};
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
const request = {
	method: Schema.optionalKey(Schema.String),
	url: Schema.String,
	headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
};
const ScriptRequest = Schema.Struct({ ...request, body: Schema.optionalKey(Schema.String) });
const HttpCall = Schema.fromJsonString(Schema.Tuple([ScriptRequest]));
const frozenRequest = Schema.decodeUnknownOption(ScriptRequest, { onExcessProperty: 'error' });
/** A bytes value across the bridge: its index among the call's bytes. */
const Bin = Schema.Struct({ $bin: Schema.Number });
const FetchCall = Schema.fromJsonString(
	Schema.Tuple([Schema.Struct({ ...request, body: Schema.optionalKey(Bin) })])
);
const OutCall = Schema.fromJsonString(
	Schema.Tuple([
		Schema.Struct({ files: Schema.Array(Schema.Struct({ path: Schema.String, bytes: Bin })) })
	])
);
const decodeHttpCall = Schema.decodeUnknownOption(HttpCall);
const decodeFetchCall = Schema.decodeUnknownOption(FetchCall);
const decodeOutCall = Schema.decodeUnknownOption(OutCall);
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const utf8 = new TextEncoder();
/** One crossing's answer, as the prelude's `give` parses it: a JSON text and its bytes. */
type Answer = { readonly text: string; readonly bins: readonly Uint8Array[] };
const answered = (value: Json): Answer => ({ text: JSON.stringify(value), bins: [] });
const refuse = (message: string) => answered({ ok: false, error: { kind: 'invalid', message } });
/** One request under the script egress policy: no redirects, at most 4 MiB, 20 s. */
const fetchOne = (http: Http['Service'], req: HttpRequest) =>
	http.fetch(req, { redirects: 0, max_bytes: RUN_JS.httpBytes }).pipe(
		Port.call('http', RUN_JS.httpMs),
		Effect.mapError((failure) =>
			answered({
				ok: false,
				error: {
					kind: failure._tag === 'Unavailable' ? 'unavailable' : failure.kind,
					message: failure.message
				}
			})
		),
		Effect.result
	);
export type PendingInnerConfirm = {
	readonly name: string;
	readonly input: Json;
	readonly scope: string;
	readonly revision?: string;
};
/** The catalogue's tools, for a script. */
export type Tool = (name: string, input: unknown) => Effect.Effect<ToolAnswer>;
/** Inline code's crossings: `tool`, and `http` for a run granted it. */
const ToolCall = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Json]));
const decodeToolCall = Schema.decodeUnknownOption(ToolCall);
const TRACE_ARGS_CHARS = 400;
export const clipTraceArgs = (input: unknown): string | undefined => {
	try {
		const raw = JSON.stringify(input);
		if (raw === undefined || raw === '{}' || raw === 'null') return undefined;
		return raw.length > TRACE_ARGS_CHARS ? `${raw.slice(0, TRACE_ARGS_CHARS)}…` : raw;
	} catch {
		return undefined;
	}
};

/** Ground-truth compact factual summary computed on the host side from the actual tool call & result. */
export const summarizeCrossing = (
	name: string,
	input: unknown,
	result: Json,
	failed?: string
): string | undefined => {
	if (failed !== undefined) return failed.slice(0, 140);
	if (name === 'read' && Predicate.isObject(result)) {
		const parts: string[] = [];
		for (const [model, page] of Object.entries(result)) {
			if (!Predicate.isObject(page)) continue;
			if (Array.isArray(page['rows'])) {
				const n = page['rows'].length;
				const total = typeof page['total'] === 'number' && page['total'] > n ? ` of ${page['total']}` : '';
				parts.push(`${model}: ${n}${total} row${n === 1 ? '' : 's'}`);
			} else if ('aggregate' in page) {
				parts.push(`${model}: aggregate`);
			}
		}
		return parts.length > 0 ? parts.slice(0, 4).join(', ') : undefined;
	}
	if (name === 'act' && Predicate.isObject(result)) {
		const kind = typeof result['kind'] === 'string' ? result['kind'] : 'done';
		if (Array.isArray(result['records'])) {
			const counts = new Map<string, number>();
			for (const rec of result['records']) {
				if (Predicate.isObject(rec) && typeof rec['model'] === 'string') {
					counts.set(rec['model'], (counts.get(rec['model']) ?? 0) + 1);
				}
			}
			const detail = [...counts].map(([m, c]) => `${c} ${m}`).join(', ');
			return detail ? `${kind} (${detail})` : kind;
		}
		return kind;
	}
	if (name === 'workspace_read' && Predicate.isObject(result)) {
		const path = typeof result['path'] === 'string' ? result['path'] : undefined;
		const lines = typeof result['lines'] === 'number' ? result['lines'] : undefined;
		if (path !== undefined) return lines !== undefined ? `${path} (${lines} lines)` : path;
	}
	if (name === 'workspace_diagnose' && Predicate.isObject(result)) {
		const failing = typeof result['failing'] === 'number' ? result['failing'] : 0;
		return failing === 0 ? '0 errors' : `${failing} error${failing === 1 ? '' : 's'}`;
	}
	if (name === 'workspace_test' && Predicate.isObject(result)) {
		const state = typeof result['state'] === 'string' ? result['state'] : undefined;
		const total = typeof result['total'] === 'number' ? result['total'] : undefined;
		if (state !== undefined) return total !== undefined ? `${state} (${total} tests)` : state;
	}
	if (name === 'read_file' && Predicate.isObject(result)) {
		if (typeof result['attached'] === 'string') return 'viewed image';
		if (typeof result['name'] === 'string') return result['name'];
	}
	if (name === 'describe_workspace' && Predicate.isObject(input) && Array.isArray(input['names'])) {
		return input['names'].filter((x): x is string => typeof x === 'string').join(', ') || undefined;
	}
	if (name === 'skill' && Predicate.isObject(input) && typeof input['name'] === 'string') {
		return input['name'];
	}
	return undefined;
};

const sendScriptRequest = (http: Http['Service'], req: typeof ScriptRequest.Type, method: string) =>
	fetchOne(http, {
		method,
		url: req.url,
		headers: Object.entries(req.headers ?? {}),
		...(req.body === undefined ? {} : { body: utf8.encode(req.body) })
	}).pipe(Effect.map(Result.map((response) => ({
		status: response.status,
		headers: Object.fromEntries(response.headers),
		text: new TextDecoder().decode(response.body)
	}))));

/** Send only the approved request. A lost response cannot establish whether the provider committed. */
export const executeFrozenHttp = Effect.fn('Agents.executeFrozenHttp')(function* (
	http: Http['Service'],
	input: Json
) {
	const decoded = frozenRequest(input);
	if (Option.isNone(decoded) || !decoded.value.method || !decoded.value.url)
		return { ok: false as const, error: 'Invalid HTTP confirmation.', summary: 'invalid http request' };
	const { method, url } = decoded.value;
	const got = yield* sendScriptRequest(http, decoded.value, method);
	return Result.isFailure(got)
		? {
				ok: false as const,
				error: 'The outcome is unknown. Check the destination for this request before retrying.',
				summary: `${method} ${url} → unknown`
			}
		: { ok: true as const, value: got.success, summary: `${method} ${url} → ${got.success.status}` };
});

const inlineAnswer = (
	http: Http['Service'] | undefined,
	tool: Tool | undefined,
	member: string,
	args: string,
	onConfirm?: (pending: PendingInnerConfirm) => void,
	onTrace?: (entry: ScriptTraceEntry) => void,
	nextSeq?: () => number,
	httpSendNeedsConfirm?: boolean
) =>
	Effect.gen(function* () {
		const startedAt = yield* Clock.currentTimeMillis;
		if (member === 'tool' && tool !== undefined) {
			const decoded = decodeToolCall(args);
			if (Option.isNone(decoded)) return refuse('tool takes (name, input)');
			const [toolName, toolInput] = decoded.value;
			const answer = yield* tool(toolName, toolInput);
			const ms = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
			if (!('result' in answer)) {
				if (onConfirm !== undefined) {
					const innerInput = answer.input ?? toolInput;
					const innerName = answer.inner?.name ?? toolName;
					const resolvedInput = answer.inner?.input ?? innerInput;
					onConfirm({
						name: innerName,
						input: resolvedInput,
						...(answer.revision === undefined ? {} : { revision: answer.revision }),
						scope: answer.scope ?? permissionScopeOf(innerName, resolvedInput)
					});
					return refuse('__confirm_pause__');
				}
				return refuse("this call needs the person's confirmation: make it as its own tool call");
			}
			// a failed call throws at its line with the tool's own words, never a value the script reads on past
			const failed = Predicate.isObject(answer.result) && typeof answer.result['error'] === 'string' ? answer.result['error'] : undefined;
			if (onTrace !== undefined && nextSeq !== undefined) {
				const clippedArgs = clipTraceArgs(toolInput);
				const summary = summarizeCrossing(toolName, toolInput, answer.result, failed);
				onTrace({
					seq: nextSeq(),
					tool: toolName,
					...(clippedArgs === undefined ? {} : { args: clippedArgs }),
					ms,
					ok: failed === undefined,
					...(summary === undefined ? {} : { summary })
				});
			}
			return failed === undefined ? answered({ ok: true, value: answer.result }) : refuse(`${toolName}: ${failed}`);
		}
		if (member !== 'http' || http === undefined)
			return refuse(
				member === 'http' ? 'this run has no http' : `a script can only call http, not '${member}'`
			);
		const decoded = decodeHttpCall(args);
		if (Option.isNone(decoded)) return refuse('http takes { method?, url, headers?, body? }');
		const [req] = decoded.value;
		const method = (req.method ?? 'GET').toUpperCase();
		if (httpSendNeedsConfirm === true && method !== 'GET' && method !== 'HEAD' && onConfirm !== undefined) {
			onConfirm({
				name: 'http',
				input: {
					method,
					url: req.url,
					...(req.headers === undefined ? {} : { headers: req.headers }),
					...(req.body === undefined ? {} : { body: req.body })
				},
				scope: 'http:send'
			});
			return refuse('__confirm_pause__');
		}
		const got = yield* sendScriptRequest(http, req, method);
		const ms = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
		if (onTrace !== undefined && nextSeq !== undefined) {
			const clippedArgs = clipTraceArgs({ method, url: req.url });
			onTrace({
				seq: nextSeq(),
				tool: 'http',
				...(clippedArgs === undefined ? {} : { args: clippedArgs }),
				ms,
				ok: Result.isSuccess(got),
				summary: Result.isSuccess(got)
					? `${method} ${req.url} → ${got.success.status}`
					: `${method} ${req.url} failed`
			});
		}
		return Result.isFailure(got) ? got.failure : answered({ ok: true, value: got.success });
	});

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
/** The guest loop: start, answer each batch of calls, until the body settles. */
const execute = (
	guest: GuestIsolates['Service'],
	source: string,
	input: Json,
	invocation: string,
	said: (turn: GuestTurn) => void,
	answer: (member: string, args: string, bins: readonly Uint8Array[]) => Effect.Effect<Answer>,
	failures: Failures,
	aborted?: () => boolean
): Effect.Effect<Outcome> => {
	const turn = (next: Effect.Effect<GuestTurn, FuselageError>) =>
		Effect.tap(next, (t) => Effect.sync(() => said(t)));
	return Effect.gen(function* () {
		const session = yield* guest.open(
			{ source },
			{
				prelude: PRELUDE,
				seed: globalThis.crypto.randomUUID(),
				memory_mib: LIMITS.guestMemoryMiB,
				once: true
			}
		);
		let { taken } = yield* turn(
			session.start({
				kind: 'tool',
				path: ['run'],
				input: JSON.stringify([input]),
				ctx: '{}',
				invocation
			})
		);
		let remaining = RUN_JS.toolCalls;
		for (;;) {
			const [final, calls, bins, ranTimer] = taken;
			if (ranTimer) {
				({ taken } = yield* turn(session.take));
				continue;
			}
			if (final !== null)
				switch (final[0]) {
					case 'ok': {
						if (utf8.encode(final[1]).byteLength > RUN_JS.answerBytes)
							return {
								ok: false,
								error: `the answer is over ${RUN_JS.answerBytes / MiB} MiB`
							} as const;
						const value = decodeJsonString(final[1]);
						return Option.isSome(value)
							? ({ ok: true, answer: value.value } as const)
							: ({ ok: false, error: 'the answer is not JSON' } as const);
					}
					case 'error':
						return { ok: false, error: failures.thrown(final[1], final[2], final[3]) } as const;
					default:
						return { ok: false, error: final[1] } as const;
				}
			if (calls.length === 0)
				return {
					ok: false,
					error: 'the script awaits something that never settles (only tool and http answer)'
				} as const;
			if (calls.length > RUN_JS.batch)
				return limited('calls', `At most ${RUN_JS.batch} calls per batch. This batch did not run`);
			if (calls.length > remaining)
				return limited('calls', `At most ${RUN_JS.toolCalls} host calls per script. This batch did not run`);
			remaining -= calls.length;
			const answers = yield* Effect.forEach(
				calls,
				([member, args], i) => answer(member, args, bins[i] ?? []),
				{ concurrency: 4 }
			);
			if (aborted?.() === true) return { ok: false, error: '__confirm_pause__' } as const;
			({ taken } = yield* turn(
				session.give({
					ids: calls.map((call) => call[3]),
					texts: answers.map((a) => a.text),
					bins: answers.map((a) => a.bins)
				})
			));
		}
	}).pipe(
		Effect.scoped,
		Effect.catch((error: FuselageError) => Effect.succeed(
			// A host can impose a smaller budget than the defaults advertised at the start of a turn.
			error.code === 'cpu_budget' ? limited(error.code, 'CPU budget exhausted')
			: error.code === 'memory' ? limited(error.code, 'Memory budget exhausted')
			: { ok: false, error: failures.session(error) } as const
		)),
		Effect.timeoutOrElse({
			duration: RUN_JS.wallMs,
			orElse: () => Effect.succeed(limited('wall', `Time limit exceeded (${RUN_JS.wallMs / 1000} s)`))
		})
	);
};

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
	markdown: 'text/markdown'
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
export type RunJs = {
	readonly code: string;
	readonly input: Json;
	readonly guest: GuestIsolates['Service'];
	/** Only for a run granted HTTP: the script then has `http`. */
	readonly http: Http['Service'] | undefined;
	readonly tool?: Tool | undefined;
	/** The conversation files the call names: the script reads them as `input.files`, `FILE_SHAPE`, their bytes crossing as bytes. */
	readonly files?: readonly { readonly id: string; readonly name: string; readonly type: string; readonly bytes: Uint8Array }[];
	/** The call id: the guest invocation's. */
	readonly invocation: string;
	readonly keep: Keep;
	/** Minimal actor-scoped `.d.ts` declaring `CodeModeTools` over `@norbital-ai/fuselage`. */
	readonly scopeDts?: string | undefined;
	/** Manifest-derived `.norbital/names.ts` fallback when a synthetic/legacy workspace has none on disk. */
	readonly fallbackNames?: string | undefined;
	/** Each workspace name's TS 7 declaration, attached to a type error at a call that uses the name. */
	readonly declarationOf?: ((name: string) => Effect.Effect<string | undefined>) | undefined;
	/** Whether a tool is called directly in the turn, never as `tools.<name>` in a script. */
	readonly direct?: ((name: string) => boolean) | undefined;
	/** The host's unified TypeScript 7 typing port for Code Mode script checking. */
	readonly typeService?: TypingPort | undefined;
	readonly canSaveModule?: boolean;
	/** When true, non-read HTTP sends pause at the bridge for confirmation. */
	readonly httpSendNeedsConfirm?: boolean | undefined;
	/** When false, any confirmation attempt fails closed instead of pausing (used by `ai.infer`). */
	readonly allowConfirm?: boolean | undefined;
};
/** The console a run printed, at most `consoleChars`; past it lines are counted. */
const printer = () => {
	const lines: string[] = [];
	let chars = 0,
		dropped = 0;
	return {
		said: ({ lines: turn, dropped: lost }: GuestTurn) => {
			dropped += lost;
			for (const [level, line] of turn) {
				const text = level === 'log' || level === 'info' ? line : `${level}: ${line}`;
				if (chars + text.length > RUN_JS.consoleChars) dropped++;
				else {
					lines.push(text);
					chars += text.length;
				}
			}
		},
		printed: () => ({
			...(lines.length === 0 ? {} : { console: lines }),
			...(dropped === 0 ? {} : { dropped })
		})
	};
};
/** Each file classified and kept, or refused with the reason. */
const keepAll = Effect.fn('Agents.runJsKeep')(function* (
	files: readonly { readonly name: string; readonly bytes: Uint8Array }[],
	keep: Keep
) {
	const kept: Json[] = [],
		refused: Json[] = [];
	let failed: string | undefined;
	for (const file of files) {
		const type = output_type(file.bytes, file.name);
		if ('refused' in type) refused.push({ name: file.name, reason: type.refused });
		else if (keep === undefined)
			refused.push({ name: file.name, reason: 'this workspace keeps no files' });
		else {
			// A failed store ends the export. The files already kept stay, so the error names them.
			const stored = yield* Effect.result(keep({ name: file.name, mime: type.mime, bytes: file.bytes }));
			if (Result.isFailure(stored)) {
				failed = `${file.name} was not kept: ${stored.failure.message}`;
				break;
			}
			kept.push(stored.success);
		}
	}
	return { kept, refused: refused.length === 0 ? {} : { refused }, failed };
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

export const runJs = Effect.fn('Agents.runJs')(function* (run: RunJs): Effect.fn.Return<RunJsOutcome, EngineError | PortFailure> {
	let scriptWarnings: readonly CodeModeDiagnostic[] = [];
	const trace: ScriptTraceEntry[] = [];
	let traceSeq = 0;
	const parsedBlocks = parseInputBlocks(run.code);
	if (!parsedBlocks.ok) {
		return {
			kind: 'done',
			trace,
			value: {
				error: parsedBlocks.error.message,
				diagnostics: [
					{
						code: 'code-mode/input-block',
						severity: 'error',
						line: parsedBlocks.error.line,
						column: parsedBlocks.error.column,
						message: parsedBlocks.error.message
					}
				]
			} satisfies Json
		};
	}
	let codeToRun = parsedBlocks.code;
	const blocksOk = parsedBlocks;
	if (run.typeService !== undefined) {
		const typing = run.typeService;
		const inputNames = blocksOk.inputs === undefined ? undefined : Object.keys(blocksOk.inputs);
		const linted = yield* Port.attempt('typing', (signal) =>
			typing.check_script(
				{
					code: codeToRun,
					scopeDts: run.scopeDts ?? '',
					http: run.http !== undefined,
					...(inputNames === undefined ? {} : { inputNames }),
					...(run.fallbackNames === undefined ? {} : { fallbackNames: run.fallbackNames })
				},
				signal
			)
		);
		if (!linted.ok) {
			const diagnostics = linted.diagnostics.map((d) => ({
				code: d.code,
				severity: d.severity,
				line: d.line,
				column: d.column,
				message: d.code.startsWith('TS1')
					? explainInputBlockCollision(blocksOk, d.message)
					: directCall(d.message, run.direct)
			}));
			// a type error at a `tools.*` call carries the exact TS 7 declaration of every name that call used
			const failingNames = [
				...new Set(linted.diagnostics.flatMap((d) => (d.severity === 'error' ? (d.names ?? []) : [])))
			];
			const declarationOf = run.declarationOf;
			const resolved =
				declarationOf === undefined
					? []
					: yield* Effect.forEach(failingNames, (name) =>
							declarationOf(name).pipe(
								Effect.map((declaration) =>
									declaration === undefined ? undefined : ([name, declaration] as const)
								)
							)
						);
			const declarations = Object.fromEntries(
				resolved.filter((entry): entry is readonly [string, string] => entry !== undefined)
			);
			const needsModule = run.canSaveModule && diagnostics.some(({ code }) =>
				code === 'TS1232' || code === 'TS2307' || code === 'code-mode/no-dynamic-import'
			);
			const baseError = needsModule
				? 'Inline code cannot import. Return { files: [{ name: "main.ts", text: source }] } with imports and export default input => value. Then run_js with file set to its id, omit code. Only listed packages and supplied .ts files work.'
				: `Static analysis failed (${diagnostics.length} issue${diagnostics.length === 1 ? '' : 's'}); script was not executed.`;
			return {
				kind: 'done',
				trace,
				value: {
					error: diagnostics.some((d) => d.code.startsWith('TS1'))
						? explainInputBlockCollision(blocksOk, baseError)
						: baseError,
					diagnostics,
					...(Object.keys(declarations).length === 0 ? {} : { declarations })
				} satisfies Json
			};
		}
		codeToRun = linted.js;
		scriptWarnings = linted.warnings;
	}
	const { said, printed } = printer();
	const files = run.files ?? [];
	const inputsJson =
		blocksOk.inputs === undefined ? undefined : JSON.stringify(blocksOk.inputs);
	const head = headOf(run.http !== undefined, run.tool !== undefined, files.length > 0, inputsJson);
	let pendingConfirm: PendingInnerConfirm | undefined;
	const outcome = yield* execute(
		run.guest,
		`${head}${codeToRun}\n} };`,
		run.input,
		run.invocation,
		said,
		(member, args) =>
			member === 'files' && files.length > 0
				? Effect.succeed(scriptFiles(files))
				: inlineAnswer(
						run.http,
						run.tool,
						member,
						args,
						run.allowConfirm === false
							? undefined
							: (pending) => {
									pendingConfirm ??= pending;
								},
						(entry) => {
							trace.push(entry);
						},
						() => ++traceSeq,
						run.httpSendNeedsConfirm
					),
		{
			thrown: (name, message, stack) =>
				located(`${name}: ${message}`, positionIn(head.length, stack)),
			session: (error) => failureOf(error, head.length)
		},
		() => pendingConfirm !== undefined
	);
	if (pendingConfirm !== undefined) {
		return { kind: 'confirm', inner: pendingConfirm, trace };
	}
	const result = !outcome.ok && outcome.error.startsWith('SyntaxError:')
		? { ok: false as const, error: explainInputBlockCollision(blocksOk, outcome.error) }
		: outcome;
	return { kind: 'done', trace, value: yield* scriptResult(result, run.keep, printed(), trace, scriptWarnings) };
});

const scriptFiles = (files: NonNullable<RunJs['files']>) => ({
	text: JSON.stringify({
		ok: true,
		value: files.map(({ id, name, type, bytes }, i) => ({ id, name, type, size: bytes.byteLength, bytes: { $bin: i } }))
	}),
	bins: files.map(({ bytes }) => bytes)
});

/** Inline scripts and private modules return the same values, files, warnings and diagnostics. */
const scriptResult = Effect.fn('Agents.scriptResult')(function* (
	outcome: Outcome,
	keep: Keep,
	printed: { readonly console?: readonly string[]; readonly dropped?: number },
	trace: readonly ScriptTraceEntry[] = [],
	scriptWarnings: readonly CodeModeDiagnostic[] = []
): Effect.fn.Return<Json, EngineError | PortFailure> {
	const logs = {
		...(printed.console === undefined ? {} : { logs: printed.console }),
		...(printed.dropped === undefined ? {} : { dropped: printed.dropped })
	};
	const failure = (error: string) => ({ error: formatCodeModeFailure({ error, trace, ...logs }) });
	if (!outcome.ok) return { ...failure(outcome.error), ...(outcome.limit && { limit: outcome.limit }) };
	let answer = outcome.answer;
	let keptFiles: Effect.Success<ReturnType<typeof keepAll>> | undefined;
	if (Predicate.isObject(answer) && 'files' in answer) {
		const returned = decodeReturned(answer);
		if (Option.isSome(returned)) {
			keptFiles = yield* keepAll(
				returned.value.files.map((file) => ({
					name: file.name,
					bytes: 'text' in file ? utf8.encode(file.text) : file.base64
				})),
				keep
			);
			if (keptFiles.failed !== undefined)
				return {
					...failure(keptFiles.failed),
					...(keptFiles.kept.length === 0 ? {} : { files: keptFiles.kept })
				};
			answer = { ...answer, files: keptFiles.kept };
		} else if (
			EffectArray.isArray(answer['files']) &&
			answer['files'].some((file) => Predicate.isObject(file) && ('text' in file || 'base64' in file))
		) {
			// Other arrays named files may be ordinary data.
			return failure('files must be [{ name, text } | { name, base64 }]');
		}
	}
	const lint = lintCodeModeResult(answer, {
		hasConsole: printed.console !== undefined,
		hasFiles: (keptFiles?.kept.length ?? 0) > 0,
		hasCalls: trace.length > 0
	});
	if (!lint.ok) return { ...failure(lint.error), diagnostics: lint.diagnostics };
	return formatCodeModeSuccess({
		value: lint.value,
		warnings: [
			...scriptWarnings.map((w) => ({ code: w.code, message: `(line ${w.line}) ${w.message}` })),
			...lint.warnings.map((w) => ({
				code: w.code,
				message: `${w.path ? `(${w.path}) ` : ''}${w.message}`
			}))
		],
		...logs,
		...keptFiles?.refused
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
	readonly inputs: NonNullable<RunJs['files']>;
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
/** A throw's stack with each bundle position at the author's `file:line:column`; frames outside the tree are dropped. */
const mapped = (map: string, name: string, message: string, stack: string) => {
	const trace = new TraceMap(map);
	const frames = stack
		.split('\n')
		.filter((line) => /^\s+at /.test(line))
		.flatMap((line) => {
			const position = /guest\.mjs:(\d+):(\d+)/.exec(line);
			if (position === null) return [];
			const original = originalPositionFor(trace, {
				line: Number(position[1]),
				column: Number(position[2]) - 1
			});
			const { source, line: at, column } = original;
			return source === null || at === null || column === null || source.includes('\0')
				? []
				: [line.replace(position[0], `${source}:${at}:${column + 1}`)];
		});
	return [`${name}: ${message}`, ...frames].join('\n');
};
/**
 * Runs a skill's script as written: one bundle from the host's bundler, one fresh isolate over its mounts. Answers
 * `{ exitCode, files?, refused?, console?, dropped? }` (only successful exits commit /out) or
 * `{ error, … }`: a bundle's errors at the author's `file:line:column`, a throw mapped back through the source map.
 */
export const runFile = Effect.fn('Agents.runFile')(function* (run: RunFile) {
	const bundled = yield* run.bundler
		.bundle({ digest: run.digest, entry: run.entry, files: run.tree })
		.pipe(Port.call('bundler', RUN_JS.bundleMs), Effect.result);
	if (Result.isFailure(bundled))
		return { error: `the script could not be bundled: ${bundled.failure.message}` } satisfies Json;
	if ('errors' in bundled.success)
		return { error: bundled.success.errors.join('\n') } satisfies Json;
	const { code, map } = bundled.success;
	const { said, printed } = printer();
	const mounts = run.module !== undefined ? [] : [
		...run.tree.map(([path, bytes]) => [`/app/${path}`, bytes] as const),
		...run.inputs.map(({ name, bytes }) => [`/in/${name}`, bytes] as const)
	];
	const outputs = new Map<string, Uint8Array>();
	let written = 0;
	const answer = (member: string, args: string, bins: readonly Uint8Array[]) =>
		Effect.gen(function* () {
			if (member === 'mounts' && run.module !== undefined) return scriptFiles(run.inputs);
			if (member === 'mounts')
				return {
					text: JSON.stringify({
						ok: true,
						value: {
							paths: mounts.map(([path]) => path),
							bytes: mounts.map((_, i) => ({ $bin: i }))
						}
					}),
					bins: mounts.map(([, bytes]) => bytes)
				};
			if (member === 'out') {
				if (run.module !== undefined) return refuse('Return files from the module instead of writing /out.');
				const decoded = decodeOutCall(args);
				if (Option.isNone(decoded)) return refuse('out takes { files: [{ path, bytes }] }');
				for (const file of decoded.value[0].files) {
					const bytes = bins[file.bytes.$bin];
					if (bytes === undefined) return refuse('out names bytes it did not send');
					written += bytes.byteLength;
					if (written > RUN_JS.outBytes) return refuse(`outputs over ${RUN_JS.outBytes / MiB} MiB`);
					outputs.set(file.path, bytes);
				}
				return answered({ ok: true, value: null });
			}
			if (member !== 'fetch' || run.http === undefined)
				return refuse(
					member === 'fetch'
						? 'this run has no fetch'
						: `a file run can only call fetch, not '${member}'`
				);
			const decoded = decodeFetchCall(args);
			if (Option.isNone(decoded))
				return refuse('fetch takes a url and { method?, headers?, body? }');
			const [req] = decoded.value;
			const body = req.body === undefined ? undefined : bins[req.body.$bin];
			const got = yield* fetchOne(run.http, {
				method: req.method ?? 'GET',
				url: req.url,
				headers: Object.entries(req.headers ?? {}),
				...(body === undefined ? {} : { body })
			});
			return Result.isFailure(got)
				? got.failure
				: {
						text: JSON.stringify({
							ok: true,
							value: {
								status: got.success.status,
								headers: Object.fromEntries(got.success.headers),
								body: { $bin: 0 }
							}
						}),
						bins: [got.success.body]
					};
		});
	const outcome = yield* execute(
		run.guest,
		`${code}\n${NODE_SHIM}`,
		{
			entry: `/app/${run.entry}`,
			args: [...run.args],
			http: run.http !== undefined,
			...(run.module === undefined ? {} : { module: run.module })
		},
		run.invocation,
		said,
		answer,
		{
			thrown: (name, message, stack) => mapped(map, name, message, stack),
			session: (error) => error.message
		}
	);
	if (run.module !== undefined) return yield* scriptResult(outcome, run.keep, printed());
	if (!outcome.ok)
		return { error: outcome.error, ...(outcome.limit && { limit: outcome.limit }), ...printed() } satisfies Json;
	const exit = decodeExitCode(outcome.answer);
	if (Option.isNone(exit)) return { error: 'Missing script exit status.', ...printed() } satisfies Json;
	const { exitCode } = exit.value;
	if (exitCode !== 0) return { exitCode, ...printed() } satisfies Json;
	const { kept, refused, failed } = yield* keepAll(
		[...outputs].map(([name, bytes]) => ({ name, bytes })),
		run.keep
	);
	return {
		...(failed === undefined ? { exitCode } : { error: failed }),
		...(kept.length === 0 ? {} : { files: kept }),
		...refused,
		...printed()
	} satisfies Json;
});
