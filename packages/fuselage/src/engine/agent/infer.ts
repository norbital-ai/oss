// `ctx.ai.sys_2.infer`: a prompt, optional files and an `output`, continued while it progresses. Its caller chooses `mode`:
// - `single`: one native request, structured output as the provider's own `json_schema`, no tools and no batches.
// - `multi`: turns with tools until one submits or refuses. Scripts call the read-only tools (`CodeModeInfer`) when the
//   host lends a guest and there is a tool, a draft or a second batch to work with, else the model calls them directly
//   (`DirectInfer`). More files than one request takes are read in batches that carry the draft; the last is checked.
import { FacilityFailure, type PortFailure, Unavailable } from '@norbital-ai/host-api';
import { Clock, Effect, Schema } from 'effect';
import type { CrossAnswer } from '../contracts.ts';
import type { Ai } from '../ports.ts';
import type { FacilityCall } from '../services.ts';
import { type InferTool, MODEL_FILES, MODEL_FILES_TEXT, type ModelFile } from './ai.ts';
import { buildCodeModeScopeDts, MUTATING_SDK_METHODS } from './code-mode-scope.ts';
import { InferArgs } from './infer-args.ts';
import { type InferMode, offerOf, RUN_JS } from './infer-offer.ts';
import { outputOf } from './infer-output.ts';
import { checked, converse, type Inference, type InferOptions } from './infer-turns.ts';

/** An inference that hears no model token, reply or tool result for this long is ended. */
export const STALL_MS = 5 * 60_000;
/** The turn's own tools: steps of a conversation with a person, never an inference's. */
const TURN_TOOLS: ReadonlySet<string> = new Set([
	RUN_JS,
	'task',
	'ask',
	'wait',
	'update_plan',
	'connect',
	'walkthrough'
]);
const invalid = (message: string) => Effect.fail(FacilityFailure.invalid(message));
const noFiles = () =>
	Effect.fail(new Unavailable({ facility: 'files', reason: 'the host provides no file reads' }));

/** What one request reads: the parts of the next `refs` files. */
type FileBatch = { readonly refs: number; readonly files: readonly ModelFile[] };
const bytesOf = (files: readonly ModelFile[]) =>
	files.reduce((sum, file) => sum + file.bytes.length, 0);
const fits = (files: readonly ModelFile[]) =>
	files.length <= MODEL_FILES.count && bytesOf(files) <= MODEL_FILES.bytes;
/** The next files one request takes, each run; a file that would overflow a batch opens the one after. */
const batched = (
	refs: readonly { readonly id: string }[],
	load: NonNullable<InferOptions['load']>
): Effect.Effect<FileBatch, PortFailure> => {
	const left = [...refs];
	let held: readonly ModelFile[] | undefined;
	return Effect.gen(function* () {
		let batch: FileBatch = held === undefined ? { refs: 0, files: [] } : { refs: 1, files: held };
		held = undefined;
		while (batch.files.length < MODEL_FILES.count && bytesOf(batch.files) <= MODEL_FILES.bytes) {
			const ref = left.shift();
			if (ref === undefined) break;
			const files = [...batch.files, ...(yield* load(ref.id))];
			if (batch.refs > 0 && !fits(files)) {
				held = files.slice(batch.files.length);
				break;
			}
			batch = { refs: batch.refs + 1, files };
		}
		return batch;
	});
};

/** A batch's first message: the caller's prompt, which files these are and the draft they add to. */
const promptOf = (
	{ args, draft, mode, output }: Inference,
	{ from, to, count }: { readonly from: number; readonly to: number; readonly count: number }
): string => {
	const scripted = mode._tag === 'CodeModeInfer',
		written = () => `\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``;
	const prior =
		from === 0
			? ''
			: scripted
				? ' Prior batches are in `input.draft`: preserve and merge with what these files add.'
				: ` Prior batches produced this draft JSON — preserve and merge with what these files add:\n${written()}`;
	const next =
		to >= count
			? 'These are the last files: call `submit` when complete.'
			: 'Merge these files into the draft and call `submit` to advance to the next batch.';
	const lead =
		from === 0 && to >= count
			? ''
			: `You are reading ${count} source files in batches; these are files ${from + 1}–${to}.${prior} ${next}`;
	const note =
		output._tag === 'Text' || draft === undefined
			? ''
			: scripted
				? 'An initial draft is available in `run_js` as `input.draft`.'
				: from > 0
					? ''
					: `Initial draft JSON:\n${written()}`;
	return [args.prompt ?? '', lead, note].filter((part) => part !== '').join('\n\n');
};

/** Completes once the inference has heard nothing for `STALL_MS`: with its draft when that already holds. */
const stall = Effect.fnUntraced(function* (
	inference: Inference
): Effect.fn.Return<CrossAnswer, PortFailure> {
	const clock = yield* Clock.Clock,
		left = () => STALL_MS - (clock.currentTimeMillisUnsafe() - inference.heardAt);
	yield* Effect.repeat(
		Effect.suspend(() => Effect.sleep(left())),
		{ while: () => left() > 0 }
	);
	const { draft, output } = inference;
	const held =
		output._tag === 'Text' || draft === undefined ? undefined : yield* checked(inference, draft);
	return held?.ok === true
		? held
		: yield* new FacilityFailure({
				kind: 'timeout',
				message: `the inference made no progress for ${STALL_MS / 60_000} minutes`
			});
});

const infer = Effect.fnUntraced(function* (
	ai: Ai['Service'] | undefined,
	options: InferOptions,
	args: InferArgs,
	tools: readonly InferTool[]
): Effect.fn.Return<CrossAnswer, PortFailure> {
	const refs = args.files ?? [];
	const output = yield* outputOf(args);
	const forbidden = tools.find(
		(t) =>
			MUTATING_SDK_METHODS.has(t.name) || TURN_TOOLS.has(t.name) || t.behavior.source_edit === true
	);
	if (forbidden !== undefined)
		return yield* invalid(
			`tool '${forbidden.name}' cannot run inside ai.infer: only read-only tools are permitted`
		);
	if (args.mode === 'single' && tools.length > 0)
		return yield* invalid("tools are not permitted in mode 'single'; use mode 'multi'");
	if (args.mode === 'single' && options.validate !== undefined)
		return yield* invalid("validate requires mode 'multi'");
	const oneRequest =
		output._tag === 'Text'
			? { reader: 'a text answer', instead: 'ask for a structured output to read more' }
			: args.mode === 'single'
				? {
						reader: "mode 'single'",
						instead: "use mode 'multi' to read larger file sets in batches"
					}
				: undefined;
	if (oneRequest !== undefined && refs.length > MODEL_FILES.count)
		return yield* invalid(
			`${oneRequest.reader} reads at most ${MODEL_FILES.count} files; ${oneRequest.instead}`
		);
	const nextBatch = batched(refs, options.load ?? noFiles);
	let batch = yield* nextBatch;
	const batches = batch.refs < refs.length;
	if (oneRequest !== undefined && (batches || !fits(batch.files)))
		return yield* invalid(
			`${oneRequest.reader} reads at most ${MODEL_FILES_TEXT}; ${oneRequest.instead}`
		);

	const mode: InferMode =
		args.mode === 'single'
			? { _tag: 'SingleInfer' }
			: options.guest !== undefined && (tools.length > 0 || args.initial !== undefined || batches)
				? {
						_tag: 'CodeModeInfer',
						guest: options.guest,
						typeService: options.typeService,
						// only the admitted read-only tools: no HTTP, no files
						scopeDts: buildCodeModeScopeDts(undefined, tools, {
							http: false,
							files: false,
							ledgers: []
						})
					}
				: { _tag: 'DirectInfer' };
	const offer = offerOf(mode, output, tools, args.system);
	const names = offer.working.map(({ name }) => name);
	const twice = names.find((name, index) => names.indexOf(name) !== index);
	if (twice !== undefined)
		return yield* invalid(`two tools are named '${twice}': each offered name is one tool`);

	const clock = yield* Clock.Clock;
	const inference: Inference = {
		ai,
		args,
		options,
		tools,
		mode,
		output,
		offer,
		draft: args.initial,
		written: 0,
		heardAt: clock.currentTimeMillisUnsafe()
	};
	const answering = Effect.gen(function* (): Effect.fn.Return<CrossAnswer, PortFailure> {
		let from = 0;
		for (;;) {
			const to = from + batch.refs,
				final = to >= refs.length;
			const prompt = promptOf(inference, { from, to, count: refs.length });
			const answer = yield* converse(inference, { files: batch.files, prompt, final });
			if (final || !answer.ok) return answer;
			from = to;
			// one batch's bytes are let go before the next one's are read
			batch = { refs: 0, files: [] };
			batch = yield* nextBatch;
		}
	});
	return yield* Effect.raceFirst(answering, stall(inference));
});

const failed = (error: PortFailure): CrossAnswer => ({
	ok: false,
	error:
		error._tag === 'Unavailable'
			? { kind: 'unavailable', facility: error.facility, reason: error.reason }
			: {
					kind: error.kind,
					message: error.message,
					...(error.status === undefined ? {} : { status: error.status })
				}
});
/**
 * The facility over a host's AI port. Arguments that do not decode fail; whatever else keeps an inference from its
 * answer is the answer's own error.
 */
export function infer_facility(ai: Ai['Service'] | undefined, options: InferOptions = {}) {
	return Effect.fn('Ai.inferFacility')(function* (
		call: Extract<FacilityCall, { _tag: 'ai.sys_2.infer' }>,
		tools: readonly InferTool[] = []
	): Effect.fn.Return<CrossAnswer, FacilityFailure> {
		const args = yield* Schema.decodeUnknownEffect(InferArgs)(call.args[0] ?? {}).pipe(
			Effect.mapError((error) => FacilityFailure.invalid(error.message))
		);
		return yield* infer(ai, options, args, tools).pipe(
			Effect.catch((error) => Effect.succeed(failed(error)))
		);
	});
}
