import { Port, tree_digest } from '@norbital-ai/host-api';
import { Effect, Option, PubSub } from 'effect';
import type { AgentQuestionItem } from '../../../protocol/schema.ts';
import { RUN_VIEW_COLUMNS, RunViewRow, run_view, runPending } from '../../runs/rows.ts';
import type { ToolAnswer } from '../ai.ts';
import { isObj } from '../json.ts';
import { SCRIPT_GLOBALS } from '../code-mode-lint.ts';
import { MODULE_NAMES, MODULE_SOURCES } from '../skills.generated.ts';
import { RUN_JS, runFile, runJs } from '../run-js.ts';
import { askTool, runJsTool, taskTool, waitTool } from './definitions.ts';
import { conversationFiles, fileId, referenceHandle, referenceTree, storeFile } from './files.ts';
import { err, ok, readsOnly, scriptHttp } from './helpers.ts';
import { JOBS } from './jobs.ts';
import type {
	AddTool,
	BoundTool,
	Catalogue,
	HoldTool,
	Skill,
	ToolContext
} from './types.ts';

const MODULE_BUFFER = `declare class Buffer extends Uint8Array {
	static from(value: string, encoding?: string): Buffer;
	static from(value: ArrayBuffer | ArrayBufferView | readonly number[]): Buffer;
	static alloc(size: number, fill?: number | string, encoding?: string): Buffer;
	static allocUnsafe(size: number): Buffer;
	static concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
	static isBuffer(value: object | string | number | boolean | null | undefined): value is Buffer;
	toString(encoding?: string, start?: number, end?: number): string;
}`;

const moduleGlobals = [SCRIPT_GLOBALS, MODULE_BUFFER, ...MODULE_NAMES.split(', ').map((name) =>
	'declare module ' + JSON.stringify(name) + ';'
)].join('\n');
const modules = MODULE_SOURCES.map(([path, text]) => [path, new TextEncoder().encode(text)] as const);

export function bindRuntimeTools(
	x: ToolContext,
	add: AddTool,
	hold: HoldTool,
	options: {
		readonly agent: boolean;
		readonly staff: boolean;
		readonly skills: readonly (readonly [string, Skill])[];
		readonly entries: ReadonlyMap<string, BoundTool>;
		readonly mcpEntries: ReadonlyMap<string, BoundTool>;
		readonly getSelf: () => Catalogue['run'] | undefined;
		readonly getScopeDts: () => string;
		readonly fallbackNames: string;
		readonly declarationOf: (name: string) => Effect.Effect<string | undefined>;
	}
): boolean {
	const { agent, staff, skills, entries, mcpEntries, getSelf, getScopeDts, fallbackNames, declarationOf } = options;
	const e = x.engine;

	if (agent) {
		add(taskTool, function* (i) {
			const action = i.action ?? 'start';
			if (action === 'read') {
				if (i.task_id === undefined || i.task_id.trim() === '')
					return err("task action 'read' requires task_id.");
				return ok(yield* x.subagent.read(i.task_id));
			}
			if (action === 'stop') {
				if (i.task_id === undefined || i.task_id.trim() === '')
					return err("task action 'stop' requires task_id.");
				return ok(yield* x.subagent.stop(i.task_id));
			}
			if (i.prompt === undefined || i.prompt.trim() === '')
				return err("task action 'start' requires prompt.");
			const subagentType = i.subagent_type ?? 'general';
			if (!x.agents.includes(subagentType))
				return err(
					`Unknown agent type: ${subagentType} is not a valid agent type. Agent types: ${x.agents.join(', ')}`
				);
			const description = i.description ?? i.prompt.slice(0, 60);
			const started = yield* x.subagent.task({
				description,
				prompt: i.prompt,
				agent: subagentType,
				task: i.task_id
			});
			if ('error' in started) return err(started.error);
			return ok(
				[
					`<task id="${started.id}" state="running">`,
					`<summary>${started.running ? 'Background task already running' : 'Background task started'}</summary>`,
					'<task_result>',
					...(started.running
						? [
								'The task is already working in the background.',
								'The task is still working in the background. You will be notified automatically when it finishes.'
							]
						: [
								'The task is working in the background. You will be notified automatically when it finishes.'
							]),
					"DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
					`Work on non-overlapping tasks, or briefly tell the user ${started.running ? 'it is still running' : 'what you launched'} and end your response.`,
					'</task_result>',
					'</task>'
				].join('\n')
			);
		});
	}

	const store = e.files,
		guest = e.guest,
		bundler = e.bundler,
		http = scriptHttp(x);

	const inner = (call: string) => {
		let used = 0;
		return (name: string, input: unknown): Effect.Effect<ToolAnswer> => {
			const self = getSelf();
			const entry = entries.get(name) ?? mcpEntries.get(name);
			if (self === undefined || entry === undefined)
				return Effect.succeed(err(`A script cannot call '${name}': it calls your other tools by name.`));
			if (entry.tool.caller === 'direct')
				return Effect.succeed(err(`A script cannot call '${name}': call it directly as its own tool call.`));
			return self(name, input, `${call}:${++used}`);
		};
	};

	if (guest !== undefined) {
		const privateFiles = bundler !== undefined && staff && x.inApp && store !== undefined;
		const script = runJsTool({
			bundler: bundler === undefined ? 'off' : privateFiles ? 'module' : 'tree',
			http: http === undefined ? 'off' : agent && !x.child ? 'send' : 'read',
			files: agent && store !== undefined
		});
		add(script, function* (i, callId) {
			if (i.file !== undefined && i.code !== undefined) return err('Omit code to run a file. Omit file to run inline code.');
			if (i.file !== undefined && bundler === undefined) return err('This workspace runs no files: give code.');
			if (i.code !== undefined && (i.code.length > RUN_JS.sourceBytes ||
				new TextEncoder().encode(i.code).length > RUN_JS.sourceBytes))
				return err('Use at most ' + RUN_JS.sourceBytes / 1024 + ' KiB of source. Pass data as separate input files.');
			const entryId = i.file && fileId(i.file) ? i.file : undefined;
			if (entryId !== undefined) {
				if (!privateFiles) return err('Private scripts run only for staff in the app.');
				if (i.http) return err('Private scripts run without HTTP.');
			}
			if (i.http !== undefined && i.http !== false && http === undefined)
				return err('Your policies do not grant scripts HTTP: run it without http.');
			if (!agent && i.http === 'send')
				return err('Plan mode is read-only: run without http: "send".');
			let httpSendNeedsConfirm = false;
			if (i.http === 'send') {
				if (x.child)
					return err(
						'Subagents cannot run approval-gated HTTP sends; return what you found to the main agent.'
					);
				if (i.file === undefined) {
					// Intercept non-read HTTP sends per-request at the host bridge so the
					// confirmation card displays the concrete resolved URL, method, headers, and body.
					httpSendNeedsConfirm = x.inApp && !x.approved('http', {});
				} else {
					const held = hold(script.name, i, 'run a script that sends HTTP');
					if (held !== undefined) return held;
				}
			}
			const keep =
				!agent || store === undefined
					? undefined
					: (file: { name: string; mime: string; bytes: Uint8Array }) =>
							Effect.andThen(x.beforeCall ?? Effect.void, () => storeFile(x, store, file));
			const granted =
				http === undefined
					? undefined
					: i.http === 'send'
						? http
						: i.http === true
							? readsOnly(http)
							: undefined;
			const program = i.file === undefined ? 'inline' : entryId === undefined ? undefined : { entry: entryId };
			const named = yield* conversationFiles(x, i.files ?? [], program);
			if (typeof named === 'string') return err(named);
			const given = i.input ?? null;
			const { inputs = [], sources = [] } = Object.groupBy(named, (file) =>
				entryId !== undefined && file.name.endsWith('.ts') ? 'sources' : 'inputs'
			);
			if (inputs.length && given !== null && !isObj(given))
				return err('With files, input is an object: the files join it as input.files.');
			const input = inputs.length ? given ?? {} : given;
			if (i.file === undefined || bundler === undefined) {
				if (i.code === undefined) return err(bundler ? 'Give code, or a file to run.' : 'Give inline TypeScript in code.');
				const outcome = yield* runJs({
					code: i.code,
					input,
					guest,
					http: granted,
					tool: inner(callId),
					files: inputs,
					invocation: callId,
					keep,
					scopeDts: getScopeDts(),
					fallbackNames,
					declarationOf,
					direct: (name) => (entries.get(name) ?? mcpEntries.get(name))?.tool.caller === 'direct',
					typeService: x.typeService,
					canSaveModule: privateFiles && agent,
					httpSendNeedsConfirm
				});
				if (outcome.kind === 'confirm') {
					return {
						confirm: true,
						inner: { name: outcome.inner.name, input: outcome.inner.input },
						scope: outcome.inner.scope,
						...(outcome.inner.revision === undefined ? {} : { revision: outcome.inner.revision }),
						...(outcome.trace.length === 0 ? {} : { trace: outcome.trace })
					} as const;
				}
				return {
					result: outcome.value,
					...(outcome.trace.length > 0 ? { trace: outcome.trace } : {})
				};
			}
			const common = { guest, bundler, inputs, args: i.args ?? [], invocation: callId, keep };
			if (entryId !== undefined) {
				const entry = sources[0]?.name;
				if (!entry) return err('Give a TypeScript file id.');
				const typeService = x.typeService;
				if (typeService !== undefined) {
					const decoder = new TextDecoder();
					const moduleFiles = sources.map((f) => [f.name, decoder.decode(f.bytes)] as const);
					const checked = yield* Port.attempt('typing', (signal) =>
						typeService.check_script(
							{
								code: '',
								scopeDts: moduleGlobals,
								http: false,
								moduleFiles
							},
							signal
						)
					);
					if (!checked.ok)
						return err(checked.diagnostics.map((d) => d.message + ' (' + d.code + ')').join('\n'));
				}
				const tree = [...sources.map((f) => [f.name, f.bytes] as const), ...modules];
				return ok(yield* runFile({
					...common, entry, tree, digest: tree_digest(tree), module: input, http: undefined
				}));
			}
			const slash = i.file.indexOf('/'),
				name = i.file.slice(0, Math.max(slash, 0)),
				entry = i.file.slice(slash + 1);
			const reference = referenceHandle(name);
			if (reference && granted !== undefined)
				return err("A repository reference's file runs without fetch: run it without http.");
			const skill = reference ? undefined : skills.find(([n]) => n === name)?.[1];
			if (!reference && skill === undefined)
				return err(`No skill '${name}' is available: file is '<skill>/<path>'.`);
			if (skill !== undefined && !skill.files.includes(entry))
				return err(`The skill ${name} has no file '${entry}'.`);
			const fileSource =
				skill === undefined
					? yield* referenceTree(x, name, entry)
					: {
							digest: skill.digest,
							tree: yield* Effect.forEach(
								skill.files,
								(path) =>
									Effect.map(skill.read(path), (bytes): readonly [string, Uint8Array] => [
										path,
										bytes
									]),
								{ concurrency: 8 }
							)
						};
			if (typeof fileSource === 'string') return err(fileSource);
			return ok(yield* runFile({ ...common, ...fileSource, entry, http: granted }));
		});
	}

	add(askTool, function* (i) {
		const intro = (i.question ?? '').trim();
		const prompts = i.questions?.length ? i.questions : [{ ...i, prompt: intro }];
		if (i.questions?.length && (i.options !== undefined || i.multiple !== undefined))
			return err('Put choices on each question, not on the introduction.');
		const items: AgentQuestionItem[] = [];
		for (const item of prompts) {
			const prompt = item.prompt.trim();
			if (!prompt) return err('Ask a question.');
			const [first, ...rest] = new Set(item.options?.map((value) => value.trim()).filter(Boolean));
			if (first !== undefined)
				items.push({ prompt, kind: item.multiple ? 'multiple' : 'single', options: [first, ...rest] });
			else if (item.multiple || item.options !== undefined)
				return err('Supply at least one non-empty choice or omit options for free text.');
			else items.push({ prompt, kind: 'text' });
		}
		const [first, ...rest] = items;
		if (!first) return err('Ask a question.');
		if (!x.ask({ question: intro || first.prompt, items: [first, ...rest] }))
			return err('One question is already waiting in this step.');
		return ok({ asked: true, to: x.child ? 'the delegating agent' : 'the person' });
	});

	/** A wait that ended with its work still going: its end comes back by itself, so waiting again only spends steps. */
	const STILL_RUNNING =
		'Still running. Its end reaches this conversation by itself, after this turn too: end the turn rather than wait again.';
	add(waitTool, function* (i) {
		const heard = x.heard.pipe(
			Effect.map(() =>
				ok({
					settled: null,
					pending: x.jobs.pending(),
					note: 'New input arrived: it is your next message. What you waited for keeps running.'
				})
			)
		);
		return yield* Effect.raceFirst(
			heard,
			Effect.gen(function* () {
				const ids = i.jobs ?? [];
				const ms = Math.min(Math.max(1000, (i.seconds ?? Infinity) * 1000), JOBS.waitMs);
				if (ids.length > 0 && ids.every((id) => !x.jobs.has(id))) {
					const readRuns = x.engine.db
						.rows(RunViewRow, {
							text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))`,
							params: [JSON.stringify(ids)]
						})
						.pipe(
							Effect.map((rows) =>
								rows.flatMap((row) => {
									const view = run_view(x.authority, row);
									return view === null ? [] : [view];
								})
							)
						);
					return yield* Effect.scoped(
						Effect.gen(function* () {
							const { runEnds } = x.engine;
							const subscription =
								runEnds === undefined ? null : yield* PubSub.subscribe(runEnds);
							const views = yield* readRuns;
							if (views.length === 0) return err(`No job or automation run ${ids.join(', ')}.`);
							const isSettled = (view: (typeof views)[number]) => !runPending(view.status);
							const settled = views.find(isSettled);
							if (settled !== undefined) return ok({ settled });
							const visible = new Set(views.map((view) => view.id));
							const waited =
								subscription === null
									? Effect.never
									: PubSub.take(subscription).pipe(
											Effect.repeat({
												until: (ended) => ended.some((id) => visible.has(id))
											})
										);
							const ended = yield* waited.pipe(Effect.timeoutOption(ms));
							if (Option.isNone(ended)) return ok({ settled: null, running: views, note: STILL_RUNNING });
							const current = yield* readRuns;
							const answer = current.find(isSettled);
							return answer === undefined
								? ok({ settled: null, running: current, note: STILL_RUNNING })
								: ok({ settled: answer });
						})
					);
				}
				if (
					ids.length === 0 &&
					x.jobs.pending().length === 0 &&
					(yield* x.subagent.running()) > 0
				)
					return ok(
						(yield* x.subagent.report(ms))
							? {
									report: 'arrived',
									note: 'A sub-agent report arrived: it is your next message.'
								}
							: { report: null, running: yield* x.subagent.running() }
					);
				if (ids.length === 0 && x.jobs.pending().length === 0)
					return ok({
						settled: null,
						pending: [],
						waited: 0,
						note: 'Nothing of this turn is running. To wait for an automation, pass its run id (a write answers the runs it started).'
					});
				const got = yield* x.jobs.wait(ids, ms);
				return ok({
					settled: got,
					pending: x.jobs.pending(),
					...(got === null && x.jobs.pending().length > 0 ? { note: STILL_RUNNING } : {}),
					...(got && isObj(got.result) && typeof got.result['error'] === 'string'
						? { error: got.result['error'] }
						: {})
				});
			})
		);
	});
	return guest !== undefined && http !== undefined;
}
