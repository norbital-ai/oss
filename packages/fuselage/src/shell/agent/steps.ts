// How the steps of a transcript read in a person's words: each tool's icon, verb and target, a script's trace, what a
// step found or why it failed. Each is a function of the rows alone, so a reload shows the same thing.
import type { ToolView } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import type { AgentRow } from '../../protocol/wire.ts';
import { handle_words, humanise } from '../i18n.ts';
import { object_of, objects_of, parse_json, text_of, type JsonObject } from './json.ts';

/** How a tool step reads at a glance: its icon, what it did in words, and on what. */
export type StepView = { icon: string; verb: string; target: string };
type Tool = NonNullable<AgentRow['tool']>;

/** A step still being written: a running call, or reasoning whose reply is still streaming. */
export const stepping = (step: AgentRow): boolean =>
	step.tool?.running === true || step.state === 'streaming';

/** A received sub-agent message: the report's body, without the engine's `<task>` envelope; unfamiliar text stays intact. */
export function reportView(row: AgentRow): (StepView & { message: string }) | null {
	if (row.report === undefined) return null;
	const text = row.text ?? '';
	const match =
		/^<task id="([^"]*)" state="[a-z]+">\n<summary>Background task [^:]*: ([\s\S]*?)<\/summary>\n<task_(?:result|error)>\n([\s\S]*)\n<\/task_(?:result|error)>\n<\/task>$/.exec(
			text
		);
	const parsed = match !== null && match[1] === row.report.conversation;
	return {
		icon: row.report.asked === true ? 'lucide:message-circle-question' : 'lucide:inbox',
		verb: row.report.asked === true ? 'Received a question' : 'Received a message',
		target: parsed ? (match[2]?.split('\n')[0] ?? '') : '',
		message: parsed ? (match[3] ?? '') : text
	};
}
const toolTarget = (a: JsonObject) =>
	['query', 'url', 'name', 'id', 'text']
		.map((key) => text_of(a[key]))
		.find((value) => value !== '') ?? '';
/** A read's lines as OpenCode names them: `:10-59` for offset 10 and limit 50, `:10-` from 10 on. */
const lineRange = (offset: Json | undefined, limit: Json | undefined) => {
	if (typeof offset !== 'number' && typeof limit !== 'number') return '';
	const first = typeof offset === 'number' ? offset : 1;
	return `:${first}-${typeof limit === 'number' ? first + limit - 1 : ''}`;
};
/** A file's language by its extension: TypeScript, Svelte and JavaScript highlight as JavaScript. */
export const languageOf = (path: string): 'javascript' | 'json' | 'plaintext' =>
	/\.(m?[jt]sx?|svelte)$/.test(path) ? 'javascript' : /\.json$/.test(path) ? 'json' : 'plaintext';
/** `model.verb` as a person says it: `invoice.update` → "Update invoice", `automation.close` → "Run close". */
export const callableWords = (
	callable: string,
	t: (key: string) => string = (key) => key
): string => {
	const [scope = '', act = ''] = callable.split('.');
	if (scope === 'automation') return t('Run {name}').replace('{name}', handle_words(act));
	const target = act ? handle_words(scope.replace(/^sys_/, '')) : '';
	return `${t(humanise(act || scope))} ${target}`.trim();
};
const patternIn = (a: JsonObject) =>
	[text_of(a['pattern']), text_of(a['path'])].filter((part) => part !== '').join(' in ');
/** The dates a memory lookup spans, for one that names no words. */
const datesIn = (a: JsonObject) =>
	[a['updated'], a['created']]
		.map(object_of)
		.map((range) => [text_of(range['from']), text_of(range['to'])])
		.map((ends) => ends.filter((end) => end !== '').join(' – '))
		.find((range) => range !== '') ?? '';

/** A request through a connection (`ctx.request`) in short: the MCP tool it calls, or its method or operation and the path or table it is for. */
export const requestOf = (a: JsonObject) => {
	const op = object_of(a['op']),
		table = object_of(op['table']),
		method = text_of(op['method']) || text_of(op['op']);
	return {
		tool: text_of(op['tool']),
		method,
		sends: !['', 'GET', 'values', 'read'].includes(method) && !method.startsWith('cdc_'),
		target:
			text_of(op['path']) ||
			[table['schema'], table['name']]
				.map(text_of)
				.filter((part) => part !== '')
				.join('.')
	};
};

type View = (a: JsonObject) => StepView;
const reads =
	(icon: string, verb: string, target: (a: JsonObject) => string = () => ''): View =>
	(a) => ({ icon, verb, target: target(a) });
const field = (key: string) => (a: JsonObject) => text_of(a[key]);
/** A command's last argument: the file it writes. */
const lastArgument = (a: JsonObject) => (Array.isArray(a['args']) ? text_of(a['args'].at(-1)) : '');

/** A call of one of `ctx`'s members: its name in its group, what it was given first, and the options after. */
const memberOf = (a: JsonObject) => {
	const [first, options] = Array.isArray(a['args']) ? a['args'] : [];
	return { member: text_of(a['member']).split('.')[1] ?? '', first, options: object_of(options) };
};

/** A change of a site the person signed in to (`ctx.signed_in.act`): where, what in Norbius's words, and its steps, a file by its name. */
export const siteChange = (a: JsonObject) => {
	const { first, options } = memberOf(a);
	return {
		site: text_of(options['site']),
		what: text_of(options['what']),
		steps: objects_of(first).map((step) =>
			step['upload'] === undefined
				? step
				: { upload: objects_of(object_of(step['upload'])['files']).map(field('name')) }
		)
	};
};

const VIEWS: { readonly [tool: string]: View } = {
	query: (a) => ({
		icon: 'lucide:database',
		verb: object_of(a['read'])['aggregate'] === undefined ? 'Read records' : 'Counted',
		target: handle_words(text_of(a['model']))
	}),
	record_history: reads('lucide:history', 'Read the history', (a) =>
		handle_words(text_of(a['model']))
	),
	approvals: reads('lucide:list-checks', 'Read approvals'),
	approval: reads('lucide:list-checks', 'Read an approval'),
	runs: reads('lucide:database', 'Read runs'),
	logs: reads('lucide:database', 'Read the logs'),
	audit: reads('lucide:database', 'Read the audit trail'),
	submit: reads('lucide:send', 'Submitted the answer'),
	act: (a) => ({
		icon: 'lucide:square-pen',
		verb:
			Object.keys(object_of(a['acts']))
				.map((callable) => callableWords(callable))
				.join(', ') || 'Write records',
		target: ''
	}),
	run: reads('lucide:play', 'Run', (a) => handle_words(text_of(a['automation']))),
	decide: (a) => ({
		icon: 'lucide:check',
		verb: humanise(text_of(a['decision'])),
		target: 'approval'
	}),
	update_plan: reads('lucide:notebook-pen', 'Wrote the plan'),
	skill: reads('lucide:book-open', 'Read skill', (a) => humanise(text_of(a['name']))),
	history: reads('lucide:history', 'Searched past messages', field('query')),
	memory: (a) => {
		const titles = [a['save'], a['forget']].flatMap(objects_of).map(field('title')).join(', ');
		return {
			icon: 'lucide:brain',
			verb:
				a['save'] !== undefined
					? 'Saved to memory'
					: a['forget'] !== undefined
						? 'Removed from memory'
						: 'Looked in memory for',
			target: titles || text_of(a['search']) || datesIn(a)
		};
	},
	read_messages: reads('lucide:messages-square', 'Read messages'),
	read_file: (a) =>
		(a['image'] !== undefined || a['page'] !== undefined
			? reads('lucide:image', 'Viewed an image')
			: reads('lucide:file-text', 'Read file', field('find')))(a),
	read_output: reads('lucide:file-output', 'Read the full result'),
	geo: reads('lucide:map-pin', 'Looked up a place', (a) => text_of(memberOf(a).first)),
	web: reads('lucide:globe', 'Read a web page', (a) => text_of(memberOf(a).first)),
	files: (a) => {
		const { member, options } = memberOf(a);
		return member === 'put'
			? { icon: 'lucide:file-plus', verb: 'Saved a file', target: text_of(options['name']) }
			: { icon: 'lucide:file-text', verb: 'Read file', target: '' };
	},
	workspace_grep: reads('lucide:folder-search', 'Searched the source', patternIn),
	workspace_glob: reads('lucide:folder-search', 'Found source files', patternIn),
	workspace_list_dir: reads('lucide:folder-tree', 'Listed the source', field('path')),
	workspace_read: reads(
		'lucide:file-code',
		'Read source',
		(a) => `${text_of(a['path'])}${lineRange(a['offset'], a['limit'])}`
	),
	workspace_diagnose: reads('lucide:stethoscope', 'Diagnosed workspace'),
	workspace_verify: reads('lucide:shield-check', 'Verified workspace', field('spec')),
	task: (a) =>
		(a['action'] === 'read'
			? reads('lucide:bot', 'Checked a subagent')
			: a['action'] === 'stop'
				? reads('lucide:circle-stop', 'Stopped a subagent')
				: a['action'] === 'tell'
					? reads('lucide:send', 'Sent a message to a subagent', field('prompt'))
					: reads('lucide:bot', 'Started a subagent', field('description')))(a),
	wait: reads('lucide:hourglass', 'Waited for background work'),
	convert: (a) => {
		const { member, options } = memberOf(a);
		return member === 'document'
			? { icon: 'lucide:file-plus', verb: 'Made a document', target: text_of(options['name']) }
			: { icon: 'lucide:file-text', verb: 'Read file', target: '' };
	},
	ffmpeg: (a) =>
		(a['save'] === true
			? reads('lucide:clapperboard', 'Edited media', lastArgument)
			: reads('lucide:scan-search', 'Looked closer'))(a),
	describe_workspace: reads('lucide:map', 'Looked up the workspace', (a) =>
		Array.isArray(a['names']) ? a['names'].map(text_of).join(', ') : ''
	),
	walkthrough: reads('lucide:compass', 'Started a walkthrough', field('goal')),
	browser: (a) => {
		const { member, first } = memberOf(a);
		return member === 'download'
			? { icon: 'lucide:download', verb: 'Downloaded', target: text_of(first) }
			: {
					icon: 'lucide:globe',
					verb: 'Used the browser',
					target: Array.isArray(first)
						? `${first.length} steps`
						: member === 'navigate'
							? text_of(first)
							: ''
				};
	},
	signed_in: (a) => {
		const { site, what } = siteChange(a);
		return what === ''
			? { icon: 'lucide:globe', verb: 'Read a site as you', target: text_of(memberOf(a).first) }
			: { icon: 'lucide:globe', verb: 'Changed a site as you', target: `${site}: ${what}` };
	},
	mcp: (a) => ({
		icon: 'lucide:plug-zap',
		verb: humanise(text_of(a['tool'])),
		target: handle_words(text_of(a['server']))
	}),
	view_page: reads('lucide:app-window', 'Viewed a page', (a) =>
		text_of(object_of(a['workspace'])['path'])
	),
	request: (a) => {
		const { tool, sends, target } = requestOf(a);
		if (tool !== '') return { icon: 'lucide:plug-zap', verb: humanise(tool), target };
		return {
			icon: 'lucide:plug',
			verb: sends ? 'Sent a request' : 'Read from a connection',
			target
		};
	},
	// one that names no file is read by its trace (`scriptView`)
	run_js: reads('lucide:code', 'Ran a script', field('stored_script'))
};

type TraceRun = {
	readonly key: string;
	readonly count: number;
	readonly ok: boolean;
	readonly failedCount: number;
	readonly ms: number;
};
/** One node of a script's flow: a call with its repeats right after it, or a cycle of two or three calls run again and again. */
export type TraceFlowNode =
	| (TraceRun &
			StepView & {
				readonly kind: 'step';
				readonly tool: string;
				readonly summary: string;
				readonly entries: readonly ScriptTraceEntry[];
			})
	| (TraceRun & {
			readonly kind: 'cycle';
			readonly steps: readonly StepView[];
			readonly iterations: readonly (readonly ScriptTraceEntry[])[];
	  });

const ROW_COUNT_PART = /^([A-Za-z0-9_$-]+):\s*(\d+)(?:\s+of\s+\d+)?\s+rows?$/;
function summaryOf(entries: readonly ScriptTraceEntry[], failed: number): string {
	if (entries.length === 1) return entries[0]?.summary ?? '';
	if (failed === entries.length) return `${failed} failed`;
	if (failed > 0) return `${entries.length - failed} ok, ${failed} failed`;
	// looped reads add up: 12 × "contacts: 4 rows" is "contacts: 48 rows"
	const totals = new Map<string, number>();
	for (const part of entries.flatMap((entry) => (entry.summary ?? '').split(','))) {
		const [, model, count] = ROW_COUNT_PART.exec(part.trim()) ?? [];
		if (model === undefined || count === undefined) return `${entries.length} calls`;
		totals.set(model, (totals.get(model) ?? 0) + Number(count));
	}
	return [...totals]
		.slice(0, 3)
		.map(([model, n]) => `${model}: ${n} row${n === 1 ? '' : 's'}`)
		.join(', ');
}

/**
 * A trace cut where it repeats: from each call on, the shortest pattern of at most `longest` calls that runs again right
 * after itself, else that one call. Every call keeps its order, time and failure.
 */
export function compressTraceFlow(
	trace: readonly ScriptTraceEntry[],
	longest: 1 | 3 = 3
): readonly TraceFlowNode[] {
	const calls = trace.map((entry) => {
		const view = stepView(entry.tool, stepArgs(entry.args));
		return { tool: entry.tool, view, sign: `${entry.tool}\u0000${view.verb}\u0000${view.target}` };
	});
	const again = (at: number, size: number, times: number) =>
		calls.slice(at, at + size).every((call, i) => call.sign === calls[at + times * size + i]?.sign);
	const flow: TraceFlowNode[] = [];
	let at = 0;
	for (let first = calls[at]; first !== undefined; first = calls[at]) {
		const start = at,
			size = [1, 2, 3].find((n) => n <= longest && again(start, n, 1)) ?? 1;
		let count = 1;
		while (again(start, size, count)) count++;
		at += size * count;
		const entries = trace.slice(start, at),
			failedCount = entries.filter((entry) => !entry.ok).length;
		const run: TraceRun = {
			key: String(start),
			count,
			ok: failedCount === 0,
			failedCount,
			ms: entries.reduce((ms, entry) => ms + entry.ms, 0)
		};
		flow.push(
			size === 1
				? {
						kind: 'step',
						...run,
						...first.view,
						tool: first.tool,
						summary: summaryOf(entries, failedCount),
						entries
					}
				: {
						kind: 'cycle',
						...run,
						steps: calls.slice(start, start + size).map((call) => call.view),
						iterations: Array.from({ length: count }, (_, i) =>
							entries.slice(i * size, (i + 1) * size)
						)
					}
		);
	}
	return flow;
}
/** A trace with only a call that repeats right after itself folded: no cycles. */
export const collapseScriptTrace = (trace: readonly ScriptTraceEntry[]) =>
	compressTraceFlow(trace, 1).filter((node) => node.kind === 'step');

/** A script's heading, from the calls the host recorded: never one inner call's icon, which would mislead for the others. */
function scriptView(trace: readonly ScriptTraceEntry[]): StepView {
	const heading = { icon: 'lucide:zap', verb: 'Ran action' };
	const flow = compressTraceFlow(trace),
		calls = trace.length,
		steps = flow.length;
	if (calls === 0) return { ...heading, target: '' };
	const targets = [
		...new Set(
			flow
				.flatMap((node) => (node.kind === 'step' ? [node] : node.steps))
				.map((step) => (step.target || step.verb).trim())
				.filter((target) => target !== '')
		)
	];
	if (targets.length === 0) return { ...heading, target: `${calls} call${calls === 1 ? '' : 's'}` };
	const more = targets.length > 3 ? ` +${targets.length - 3}` : '';
	const note =
		calls > steps
			? ` (${steps} step${steps === 1 ? '' : 's'}, ×${calls})`
			: steps > 1
				? ` (${steps} steps)`
				: '';
	return { ...heading, target: `${targets.slice(0, 3).join(', ')}${more}${note}` };
}

/** A tool step's view, with its arguments decoded once: a native tool's own, else the host's declared one (`HostTool.view`). */
export function stepView(
	name: string,
	args: Json,
	view?: ToolView,
	trace: readonly ScriptTraceEntry[] = []
): StepView {
	const a = object_of(args);
	if (name === 'run_js' && typeof a['stored_script'] !== 'string') return scriptView(trace);
	const known = VIEWS[name];
	if (known !== undefined) return known(a);
	if (view !== undefined) return { icon: view.icon, verb: view.verb, target: view.target };
	return { icon: 'lucide:wrench', verb: humanise(name), target: toolTarget(a) };
}
/** A clipped input retains its first act's name for the activity line. */
export const stepArgs = (text: string | undefined): Json => {
	const complete = parse_json(text);
	if (complete !== null) return complete;
	const callable = parse_json(/"acts"\s*:\s*\{\s*("(?:[^"\\]|\\.)*")\s*:/.exec(text ?? '')?.[1]);
	return {
		...Object.fromEntries(
			[...(text ?? '').matchAll(/"(\w+)":"((?:[^"\\]|\\.)*)"/g)]
				.reverse()
				.map(([, key = '', value = '']) => [key, value])
		),
		...(typeof callable === 'string' ? { acts: { [callable]: null } } : {})
	};
};
/** A transcript row's call as its step reads. */
export const toolView = (tool: Tool): StepView =>
	stepView(tool.name, stepArgs(tool.args), tool.view, tool.trace);

/**
 * What a check that ran found: its type errors and whether its tests failed. A check's findings are its answer, never a
 * failed step; null for any other step, and for a check that could not run (no `types` or `tests` in its answer).
 */
export function checkOf(
	tool: AgentRow['tool']
): { readonly typeErrors: number; readonly testsFailed: boolean } | null {
	if (tool?.behavior.diagnostics !== true) return null;
	const answer = object_of(parse_json(tool.result));
	if (answer['types'] === undefined && answer['tests'] === undefined) return null;
	const total = object_of(answer['types'])['total'];
	return {
		typeErrors: typeof total === 'number' ? total : 0,
		testsFailed: object_of(answer['tests'])['state'] === 'failed'
	};
}
/** Why a failed step failed: its error, else its result as it came (a clipped one does not parse); '' for any other step. */
export function failureOf(tool: AgentRow['tool']): string {
	if (tool?.failed !== true || checkOf(tool) !== null) return '';
	const error = object_of(parse_json(tool.result))['error'];
	return typeof error === 'string' ? error : (tool.result ?? '');
}
/** The calls of a group that failed for good: one that succeeded when tried again later in the group stays quiet. */
export function failedCalls(steps: readonly AgentRow[]): ReadonlyMap<string, Tool> {
	const succeeded = new Set<string>(),
		failed: [string, Tool][] = [];
	for (const { id, tool } of steps.toReversed()) {
		if (tool === undefined) continue;
		if (!tool.failed && tool.running !== true) succeeded.add(tool.name);
		else if (tool.failed && !succeeded.has(tool.name) && checkOf(tool) === null)
			failed.push([id, tool]);
	}
	return new Map(failed.reverse());
}
/** What each of a group's `failedCalls` did, in words. */
export const failedVerbs = (steps: readonly AgentRow[]): string[] =>
	[...failedCalls(steps).values()].map((tool) => toolView(tool).verb);

/** A running group's folded line: the running call's own words, else its latest step's, so it says what it is doing. */
export const doingOf = (steps: readonly AgentRow[], t: (key: string) => string): string => {
	const running = steps.findLast((s) => s.tool?.running === true)?.tool?.view?.doing;
	if (running !== undefined) return t(running);
	const last = steps.findLast((s) => s.tool !== undefined)?.tool;
	if (last === undefined) return t('Working…');
	const v = toolView(last);
	return [t(v.verb), v.target].filter((part) => part !== '').join(' ');
};
