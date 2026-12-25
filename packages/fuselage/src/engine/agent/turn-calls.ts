// A step's tool calls: which may run side by side, the row each call and its answer share, the card one waits on, and
// how the step ends.
import { Clock, Effect } from 'effect';
import type { AgentQuestion } from '../../protocol/schema.ts';
import type { ToolAnswer } from './ai.ts';
import { callKey } from './calls.ts';
import { scriptCall } from './client-calls.ts';
import { permissionScopeOf } from './permission-scope.ts';
import { bound, wholeResult } from './context.ts';
import { isObj } from './json.ts';
import { clip, type FileRef, type MessageRow, type Meta, type ToolCall } from './schema.ts';
import { invalidCall } from './step.ts';
import { CallOrigin } from './tools/types.ts';
import { finalReply, halt, rewrite, settle, wrote } from './turn-io.ts';
import { Turn, type Step } from './turn-state.ts';

const PARALLEL_CONCURRENCY = 6;
/** Pure read-only tools that never mutate state, trigger confirmations, or pause the turn. */
const PARALLEL_READS: ReadonlySet<string> = new Set([
	'workspace_read',
	'workspace_grep',
	'workspace_glob',
	'workspace_list_dir',
	'workspace_lang',
	'skill',
	'describe_workspace',
	'history'
]);
/** Lock-free working-tree edits that may run concurrently when every call in a batch targets a distinct path. */
const PARALLEL_EDITS: ReadonlySet<string> = new Set(['workspace_write', 'workspace_edit']);

const editPathOf = (call: ToolCall): string | null => {
	if (!PARALLEL_EDITS.has(call.name) || call.invalid !== undefined || !isObj(call.input)) return null;
	const raw = call.input['path'];
	if (typeof raw !== 'string') return null;
	const normalized = raw.trim().replace(/^\/+/, '').replace(/\/+/g, '/');
	return normalized.length === 0 ? null : normalized;
};

/** Partition consecutive calls into safe concurrent batches while preserving exact call order. */
export const batchCalls = (calls: readonly ToolCall[]): readonly (readonly ToolCall[])[] => {
	const batches: {
		readonly lane: 'read' | 'edit' | 'alone';
		readonly calls: ToolCall[];
		readonly paths: Set<string>;
	}[] = [];
	for (const call of calls) {
		const path = editPathOf(call),
			reads = call.invalid === undefined && PARALLEL_READS.has(call.name),
			lane = path !== null ? 'edit' : reads ? 'read' : 'alone';
		const last = batches.at(-1);
		if (last?.lane !== lane || lane === 'alone' || (path !== null && last.paths.has(path))) {
			batches.push({ lane, calls: [call], paths: new Set(path === null ? [] : [path]) });
			continue;
		}
		last.calls.push(call);
		if (path !== null) last.paths.add(path);
	}
	return batches.map((batch) => batch.calls);
};

/** The call's running row, and why it will not run if it will not. */
const prepare = Effect.fn('Agents.prepareCall')(function* (
	{ toolset }: Step,
	reply: MessageRow,
	call: ToolCall
) {
	const { agent, id, turn, state } = yield* Turn;
	const startedAt = yield* Clock.currentTimeMillis,
		args = clip(call.input, 8000),
		{ name, input, behavior, studio, view } = toolset.presentation(call.name, call.input);
	const content = {
		id: call.id,
		name: call.name,
		assistant: reply.id,
		args,
		behavior,
		...(studio === undefined ? {} : { studio }),
		...(view === undefined ? {} : { view }),
		...(name === call.name ? {} : { display: { name, args: clip(input, 8000) } })
	};
	const row = yield* agent.store.insert({
		conversation: id,
		role: 'tool',
		content,
		state: 'running',
		turn
	});
	const key = callKey(call.name, call.input),
		repeats = state.guard.refuses(key, call.name, args, behavior.pure === true),
		offered = toolset.direct.some((tool) => tool.name === call.name),
		scripted = toolset.available.some(
			(tool) => tool.name === call.name && tool.caller === 'script'
		),
		inScript = scriptCall(call.name, call.input);
	const missing = scripted || inScript.startsWith('ctx.')
		? `'${call.name}' runs inside run_js: await ${inScript}(…).`
		: `No tool '${call.name}'.`;
	const refusal = !offered
		? { error: missing }
		: (invalidCall(call) ?? (repeats === undefined ? undefined : { error: repeats }));
	return {
		call,
		key,
		startedAt,
		made: new Array<FileRef>(),
		content,
		row,
		refusal,
		check: behavior.progress_check === true,
		skipped: !offered || repeats !== undefined
	};
});
type Prepared = Effect.Success<ReturnType<typeof prepare>>;

/** The card a held call waits on: the call as approval runs it, and how a script's own inner call reads. */
const cardOf = (
	{ toolset, sender }: Step,
	call: ToolCall,
	held: Extract<ToolAnswer, { readonly confirm: true }>
) => {
	const { inner, revision } = held,
		stored = held.input === undefined ? call : { ...call, input: held.input },
		asked = inner ?? stored,
		scope = held.scope ?? permissionScopeOf(asked.name, asked.input),
		shown = inner === undefined ? undefined : toolset.presentation(inner.name, inner.input);
	const meta: Meta = {
		tag: 'confirm',
		call: stored,
		...(revision === undefined ? {} : { revision }),
		...(inner === undefined ? {} : { inner }),
		...(isObj(asked.input) && isObj(asked.input['acts'])
			? { acts: Object.keys(asked.input['acts']) }
			: {}),
		// a host-started admin task takes a person's approval call by call: "Allow similar" is never offered
		scope: 'run' in sender && sender.admin === true ? `task:${scope}` : scope
	};
	return {
		meta,
		role: {
			...(shown?.view === undefined ? {} : { view: shown.view }),
			...(shown?.studio === undefined ? {} : { studio: shown.studio })
		}
	};
};

/** Finishes a call's running row in place with its answer; answers whether the turn now waits for the person. */
const finish = Effect.fn('Agents.finishCall')(function* (
	step: Step,
	entry: Prepared,
	answer: ToolAnswer
) {
	const { state } = yield* Turn;
	const { call, row, made } = entry,
		{ toolset, conv } = step,
		trace = answer.trace ?? [],
		content = {
			...entry.content,
			...(trace.length === 0 ? {} : { trace }),
			...(made.length === 0 ? {} : { made })
		},
		ms = (yield* Clock.currentTimeMillis) - entry.startedAt;
	// what the call opened goes right after the call's result, on the next request
	for (const file of state.files) file.call ??= call.id;
	if ('confirm' in answer) {
		if (conv.parent !== null) {
			const error =
				"This needs the person's confirmation; hand it back to the delegating agent.";
			yield* wrote(yield* rewrite(row, { content: { ...entry.content, ms, result: { error } } }));
			return false;
		}
		const { meta, role } = cardOf(step, call, answer);
		yield* wrote(
			yield* rewrite(row, {
				content: { ...content, ...role },
				meta,
				state: 'confirm',
				as: step.sender
			})
		);
		return true;
	}
	const { result } = answer;
	state.guard.settled({ key: entry.key, name: call.name }, result, trace, {
		check:
			entry.check ||
			(call.name === 'run_js' &&
				trace.some(({ tool }) => toolset.presentation(tool, {}).behavior.progress_check === true)),
		skipped: entry.skipped
	});
	// the transcript takes the result within its bound; a cut one keeps the whole for `read_output`
	const shown = bound(result, wholeResult(call.id));
	// a live approval card (`workspace_merge`, `workspace_rollback`) pauses the main turn until the person decides
	const approval = conv.parent === null && isObj(result) ? result['approval'] : undefined,
		approval_id = isObj(approval) ? approval['id'] : undefined,
		waits = typeof approval_id === 'string';
	yield* wrote(
		yield* rewrite(row, {
			content: { ...content, ms, result: shown, ...(waits ? { approval_id } : {}) },
			meta: shown === result ? null : { tag: 'output', full: result }
		})
	);
	return waits;
});

/** Channels receive the same question in plain words; the shell retains its structured controls. */
const questionText = ({ question, items }: AgentQuestion): string => {
	const [first] = items;
	if (items.length === 1 && first.prompt === question)
		return [question, ...(first.options ?? []).map((option, at) => `${at + 1}. ${option}`)].join(
			'\n\n'
		);
	const listed = items.map(({ prompt, kind, options }, at) =>
		[
			`${at + 1}. ${prompt}${kind === 'multiple' ? ' (select all that apply)' : ''}`,
			...(options ?? []).map((option, n) => `   ${String.fromCharCode(97 + n)}) ${option}`)
		].join('\n')
	);
	return [...(question && question !== first.prompt ? [question] : []), ...listed].join('\n\n');
};

/** Runs the calls of the step's `reply`: the turn goes on with their answers, waits for the person, asks, or stops. */
export const executeCalls = Effect.fn('Agents.calls')(function* (
	step: Step,
	reply: MessageRow,
	calls: readonly ToolCall[]
) {
	const { agent, id, turn, state } = yield* Turn;
	const { guard } = state,
		failedBefore = guard.failed,
		heard = step.rows.findLast((row) => row.state === 'consumed' && row.delivered_turn != null),
		origin = heard?.delivered_turn ?? turn;
	const invoke = ({ call, row, made, refusal }: Prepared): Effect.Effect<ToolAnswer> =>
		refusal !== undefined
			? Effect.succeed({ result: refusal })
			: step.toolset
					.run(call.name, call.input, call.id)
					.pipe(Effect.provideService(CallOrigin, { turn: origin, message: row.id, made }));
	let waiting = false;
	for (const batch of batchCalls(calls)) {
		const prepared = yield* Effect.forEach(batch, (call) => prepare(step, reply, call));
		const answered = yield* Effect.forEach(
			prepared,
			(entry) => Effect.map(invoke(entry), (answer) => ({ entry, answer })),
			{ concurrency: PARALLEL_CONCURRENCY }
		);
		for (const { entry, answer } of answered)
			if (yield* finish(step, entry, answer)) waiting = true;
	}
	if (waiting) {
		if (!(yield* agent.store.active(id, turn))) yield* agent.store.declinePending(id, turn);
		return state.end();
	}
	if (state.phase._tag === 'Asking') {
		const { question } = state.phase;
		const said = { text: questionText(question), toolCalls: [] };
		yield* finalReply(step, null, said, { asked: true, question });
		return yield* settle;
	}
	const stop = guard.stops(calls.length, guard.failed - failedBefore);
	if (stop !== undefined) yield* halt(step.conv, stop.text, stop.code, guard.lastError);
});
