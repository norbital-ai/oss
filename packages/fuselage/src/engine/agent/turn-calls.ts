// Step tool-call execution: running/settled rows, replay and repeat-failure skips, confirmation cards, question replies and turn guards.
import { Clock, Effect } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { EngineError } from '../errors.ts';
import type { ToolAnswer } from './ai.ts';
import { permissionScopeOf } from './code-mode-lint.ts';
import { bound, wholeResult } from './context.ts';
import { isObj } from './json.ts';
import type { AgentStore } from './messages.ts';
import {
	clip,
	type As,
	type ConversationRow,
	type MessageRow,
	type Meta,
	type ToolCall
} from './schema.ts';
import {
	AGENT_LIMITS,
	callKey,
	clearToolFailures,
	failedResult,
	NUDGE,
	stepKey,
	turnGuard,
	type TurnState
} from './shared.ts';
import type { catalogue } from './tools.ts';
import { CallOrigin } from './tools/types.ts';
import type { TurnIo } from './turn-io.ts';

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
	const batches: ToolCall[][] = [];
	let currentBatch: ToolCall[] = [];
	let mode: 'none' | 'read' | 'edit' = 'none';
	let editPaths = new Set<string>();
	const flush = () => {
		if (currentBatch.length > 0) {
			batches.push(currentBatch);
			currentBatch = [];
			mode = 'none';
			editPaths = new Set();
		}
	};
	for (const call of calls) {
		if (call.invalid === undefined && PARALLEL_READS.has(call.name)) {
			if (mode !== 'read') flush();
			mode = 'read';
			currentBatch.push(call);
			continue;
		}
		const path = editPathOf(call);
		if (path !== null) {
			if (mode !== 'edit' || editPaths.has(path)) flush();
			mode = 'edit';
			editPaths.add(path);
			currentBatch.push(call);
			continue;
		}
		flush();
		batches.push([call]);
	}
	flush();
	return batches;
};

export type TurnCallsDeps = {
	readonly id: string;
	readonly turn: string;
	readonly store: AgentStore;
	readonly io: TurnIo;
	readonly current: TurnState;
	readonly settle: () => Effect.Effect<boolean, EngineError>;
};

export const makeExecuteCalls = (deps: TurnCallsDeps) => {
	const { id, turn, store, io, current, settle } = deps;

	return Effect.fn('Agents.calls')(function* (
		conv: ConversationRow,
		sender: As,
		toolset: Effect.Success<ReturnType<typeof catalogue>>,
		tools: readonly { readonly name: string }[],
		row: MessageRow,
		calls: readonly ToolCall[],
		window: number,
		origin: string
	) {
		let waiting = false,
			failed = 0;

		const prepare = Effect.fn('Agents.prepareCall')(function* (call: ToolCall) {
			const invalid =
				call.invalid === undefined
					? undefined
					: {
							error: `Not run: the arguments were not valid JSON (${call.invalid}). Call ${call.name} again with valid JSON arguments.`
						};
			const started = yield* Clock.currentTimeMillis,
				args = clip(call.input, 8000);
			const operation = toolset.presentation(call.name, call.input);
			const role = {
				behavior: operation.behavior,
				...(operation.studio === undefined ? {} : { studio: operation.studio }),
				...(operation.view === undefined ? {} : { view: operation.view }),
				...(operation.name === call.name
					? {}
					: {
							display: { name: operation.name, args: clip(operation.input, 8000) }
						})
			};
			const step = yield* store.insert({
				conversation: id,
				role: 'tool',
				content: { id: call.id, name: call.name, assistant: row.id, args, ...role },
				state: 'running',
				turn
			});
			const tool = tools.find((t) => t.name === call.name),
				key = callKey(call.name, call.input);
			// a call the dead generation made (its result never recorded) is not made again unless it changes nothing
			// (`pure`); nor one that already failed this often
			const replayed = current.replayed.delete(stepKey(call.name, args));
			const skipped =
				replayed && operation.behavior.pure !== true
					? NUDGE.replayed
					: (current.failures.get(key) ?? 0) >= AGENT_LIMITS.sameFailure
						? 'Not run: this call hit a limit or already failed several times this turn.'
						: undefined;
			const skip = tool === undefined || skipped !== undefined;
			return { call, invalid, started, args, operation, role, step, tool, key, skipped, skip };
		});

		type Prepared = Effect.Success<ReturnType<typeof prepare>>;

		const invoke = Effect.fn('Agents.invokeCall')(function* (entry: Prepared): Effect.fn.Return<ToolAnswer, EngineError> {
			const { call, invalid, tool, skipped } = entry;
			if (tool === undefined)
				return {
					result: {
						error: toolset.available.some((t) => t.name === call.name && t.caller === 'script')
							? `'${call.name}' runs inside run_js: await tools.${call.name}(input).`
							: `No tool '${call.name}'.`
					}
				};
			if (invalid !== undefined) return { result: invalid };
			if (skipped !== undefined) return { result: { error: skipped } };
			return yield* toolset.run(call.name, call.input, call.id).pipe(
				Effect.provideService(CallOrigin, { turn: origin, message: entry.step.id })
			);
		});

		const finishEntry = Effect.fn('Agents.finishCall')(function* (entry: Prepared, answer: ToolAnswer) {
			const { call, started, args, operation, role, step, key, skip } = entry;
			/** The running row finished in place with the call's answer. */
			const finish = Effect.fnUntraced(function* (
				result?: Json,
				meta: Meta | null = null,
				extra: { state?: 'confirm'; as?: As } = {},
				trace?: readonly import('../../protocol/schema.ts').ScriptTraceEntry[],
				contentExtra?: Readonly<Record<string, Json>>
			) {
				const ms = (yield* Clock.currentTimeMillis) - started;
				const content = {
					id: call.id,
					name: call.name,
					...role,
					...(contentExtra ?? {}),
					args,
					...(trace === undefined || trace.length === 0 ? {} : { trace }),
					...(result === undefined ? {} : { ms, result })
				};
				yield* io.wrote(yield* io.rewrite(step, content, null, meta, extra));
			});
			// what the call opened goes right after the call's result, on the next request
			for (const file of current.files) file.call ??= call.id;
			if ('confirm' in answer && conv.parent !== null)
				yield* finish({
					error: "This needs the person's confirmation; hand it back to the delegating agent."
				});
			else if ('confirm' in answer) {
				waiting = true;
				const storedCall = answer.input === undefined ? call : { ...call, input: answer.input };
				const rawScope =
					answer.scope ??
					permissionScopeOf(
						answer.inner?.name ?? storedCall.name,
						answer.inner?.input ?? storedCall.input
					);
				// Host-started admin system tasks require explicit per-call human approval: never offer "Allow similar".
				const scope =
					sender !== null && 'run' in sender && sender.admin === true
						? `task:${rawScope}`
						: rawScope;
				const innerPresentation =
					answer.inner === undefined
						? undefined
						: toolset.presentation(answer.inner.name, answer.inner.input);
				const innerRole: Record<string, Json> = {};
				if (innerPresentation?.view !== undefined) innerRole['view'] = innerPresentation.view;
				if (innerPresentation?.studio !== undefined) innerRole['studio'] = innerPresentation.studio;
				yield* finish(
					undefined,
					{
						tag: 'confirm',
						call: storedCall,
						...(answer.revision === undefined ? {} : { revision: answer.revision }),
						...(answer.inner === undefined ? {} : { inner: answer.inner }),
						scope
					},
					{ state: 'confirm', as: sender },
					answer.trace,
					innerRole
				);
			} else {
				const result = answer.result;
				const isProgressCheck =
					operation.behavior.progress_check === true ||
					(call.name === 'run_js' &&
						(answer.trace ?? []).some(
							(t) => toolset.presentation(t.tool, {}).behavior.progress_check === true
						));
				if (failedResult(result)) {
					// Progress-check tools (diagnose/test) are governed by per-tool `recordCheckProgress` rather than `sameFailure`.
					if (call.name === 'run_js' && typeof result['limit'] === 'string') {
						// Success on another tool cannot make this same workload fit.
						current.failures.set(key, AGENT_LIMITS.sameFailure);
						current.failureTools.delete(key);
					} else if (!isProgressCheck) {
						current.failures.set(key, (current.failures.get(key) ?? 0) + 1);
						if (call.name === 'run_js' && (answer.trace?.length ?? 0) > 0) {
							current.failureTools.set(
								key,
								new Set((answer.trace ?? []).map((t) => t.tool))
							);
						}
					}
					failed++;
					current.tool_errors++;
					if (!skip || current.lastError === '') current.lastError = String(result['error']); // staff see the real failure, not the cut-short
				} else if (call.name === 'run_js') {
					current.failures.delete(key);
					current.failureTools.delete(key);
					const succeededTools = new Set(
						(answer.trace ?? []).filter((t) => t.ok).map((t) => t.tool)
					);
					if (succeededTools.size > 0) {
						for (const [failedKey, tools] of current.failureTools) {
							for (const tool of tools) {
								if (succeededTools.has(tool)) {
									current.failures.delete(failedKey);
									current.failureTools.delete(failedKey);
									break;
								}
							}
						}
					}
				} else clearToolFailures(current.failures, call.name); // only this tool's progress clears its earlier failures
				// the transcript takes the result within its bound; a cut one keeps the whole for `read_output`
				const shown = bound(result, wholeResult(call.id));
				// a live approval card is a direct call's (`workspace_merge`, `workspace_rollback`): its result names it
				const approvalId =
					conv.parent === null &&
					isObj(result) &&
					isObj(result['approval']) &&
					typeof result['approval']['id'] === 'string'
						? result['approval']['id']
						: undefined;
				yield* finish(
					shown,
					shown === result ? null : { tag: 'output', full: result },
					{},
					answer.trace,
					approvalId === undefined ? undefined : { approval_id: approvalId }
				);
				// a live approval card (e.g. workspace_merge / workspace_rollback) pauses the main turn until the person decides
				if (approvalId !== undefined) waiting = true;
			}
		});

		for (const batch of batchCalls(calls)) {
			const prepared = yield* Effect.forEach(batch, prepare);
			const answers = yield* Effect.forEach(prepared, invoke, { concurrency: PARALLEL_CONCURRENCY });
			for (const [index, entry] of prepared.entries()) {
				const answer = answers[index];
				if (answer !== undefined) yield* finishEntry(entry, answer);
			}
		}
		if (waiting) {
			if (!(yield* store.active(id, turn))) yield* store.declinePending(id, turn);
			current.phase = { _tag: 'Idle' };
			return true;
		}
		// Channels receive the same question in plain words; the shell retains its structured controls.
		if (current.phase._tag === 'Asking') {
			const question = current.phase.question;
			const structuredItems = question.items;
			const text =
				structuredItems.length > 1 || structuredItems[0].prompt !== question.question
					? [
							...(question.question && question.question !== structuredItems[0]?.prompt
								? [question.question]
								: []),
							...structuredItems.map((item, idx) =>
								[
									`${idx + 1}. ${item.prompt}${item.kind === 'multiple' ? ' (select all that apply)' : ''}`,
									...(item.options ?? []).map((opt, optIdx) => `   ${String.fromCharCode(97 + optIdx)}) ${opt}`)
								].join('\n')
							)
						].join('\n\n')
					: [
							question.question,
							...(structuredItems[0].options ?? []).map((option, index) => `${index + 1}. ${option}`)
						].join('\n\n');
			current.phase = {
				_tag: 'Replied',
				row: yield* io.reply(null, { text, toolCalls: [] }, text, {
					tag: 'reply',
					receipts: [...current.receipts],
					asked: true,
					question,
					usage: { ...current.usage, context: current.lastInput, window, model: conv.model }
				})
			};
			current.receipts.length = 0;
			return yield* settle();
		}
		const guard = turnGuard(current, calls.length, failed);
		if (guard !== undefined) {
			yield* io.fail(conv, guard.text, guard.code, current.lastError);
			yield* store.cancelQueued(id);
			return true;
		}
		return false;
	});
};
