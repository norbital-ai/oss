// The agent panel's pure projections of its transcript rows: the orb's mark, the context view
// and the model-change dividers. Each is a function of the rows alone, so a reload shows the same thing.
import { Array as Arr, Option, Predicate, Schema } from 'effect';
import type { AgentConversation, AgentRow } from '../../protocol/wire.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import type { StudioView, ToolView } from '@norbital-ai/host-api';
import { humanise, handle_words } from '../i18n.ts';

/** One mark per state: waiting on a person is not failing, and a finished or stopped turn is not idle. */
export type Orb = 'ready' | 'working' | 'waiting' | 'failed' | 'done' | 'stopped';
/** Every mark's name (a `t()` key) and icon; `working` is the accretion disc. */
export const ORB: { readonly [o in Orb]: { label: string; icon: string } } = {
	ready: { label: 'Ready', icon: 'lucide:circle-dashed' },
	working: { label: 'Working…', icon: 'lucide:loader' },
	waiting: { label: 'Waiting for you', icon: 'lucide:hand' },
	failed: { label: 'Failed', icon: 'lucide:circle-alert' },
	done: { label: 'Done', icon: 'lucide:circle-check' },
	stopped: { label: 'Stopped', icon: 'lucide:circle-stop' }
};
/** A later input continues the conversation even when it came from the ordinary composer. */
export const waiting_question = (rows: readonly AgentRow[]) => rows.findLast((row) =>
	row.question !== undefined && row.answered !== true && !rows.some((later) =>
		later.seq > row.seq && later.role === 'user' && later.report === undefined && later.tag !== 'ambient' && later.state !== 'cancelled' && later.state !== 'scheduled'));
/**
 * The conversation's mark. A caller's own knowledge wins: `failed` (a send it saw fail) over everything, `pending` (a
 * turn it just dispatched, before any status arrived) over the rows.
 */
export function orbState(o: {
	status: 'idle' | 'running' | 'stopped';
	rows: readonly AgentRow[];
	pending?: boolean;
	failed?: boolean;
}): Orb {
	if (o.failed === true) return 'failed';
	if (o.pending === true || o.status === 'running' || o.rows.some((r) => r.state === 'approved'))
		return 'working';
	if (o.status === 'stopped') return 'stopped';
	if (o.rows.some((r) => r.state === 'confirm')) return 'waiting';
	if (waiting_question(o.rows) !== undefined) return 'waiting';
	const last = o.rows.findLast((r) => r.role === 'assistant');
	return last?.tag === 'failed' ? 'failed' : last?.tag === 'reply' ? 'done' : 'ready';
}

/**
 * What the model no longer reads: rows summarized into the latest checkpoint (not the ones it kept, and never input
 * still waiting or delivered after it), and the discussion before an executed plan. A draft plan moves nothing, so a
 * planning revision stays in full view until its plan runs. `origin` is the latest checkpoint's own provenance.
 */
export function contextView(
	rows: readonly AgentRow[],
	plan: AgentConversation['plan'] | undefined
): {
	outside: ReadonlySet<string>;
	superseded: ReadonlySet<string>;
	origin: 'manual' | 'requested' | 'automatic' | null;
} {
	const latest = rows.findLast((r) => r.compact !== undefined);
	const planAt =
		plan !== null && plan !== undefined && plan.status !== 'draft' ? plan.checkpoint : undefined;
	const superseded = new Set(rows.flatMap((r) => (r.supersedes === undefined ? [] : [r.supersedes])));
	const outside = new Set<string>(superseded);
	for (const r of rows) {
		if (r.state === 'queued' || r.state === 'scheduled' || r.state === 'pending') continue;
		if (r.id === latest?.id) continue;
		const summarized =
			latest?.compact !== undefined &&
			r.seq <= latest.compact.cutoff &&
			!latest.compact.keep.includes(r.id);
		if (summarized || (planAt !== undefined && r.seq <= planAt)) outside.add(r.id);
	}
	return { outside, superseded, origin: latest?.compact?.origin ?? null };
}

/** A checkpoint is written as a two-column table (a header row, then Goal, Progress, …), which reads badly to a person: shown as headed sections instead. */
export function checkpointSections(text: string): string {
	const cells = text
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l.startsWith('|'))
		.map((l) =>
			l
				.slice(1, l.endsWith('|') ? -1 : undefined)
				.split(/(?<!\\)\|/)
				.map((c) => c.trim().replace(/\\\|/g, '|'))
		)
		.flatMap((c): [string, string][] => {
			const [section, body] = c;
			return c.length === 2 && section !== undefined && body !== undefined && !/^[-:\s]+$/.test(section)
				? [[section, body]]
				: [];
		});
	if (cells.length < 2) return text;
	return cells
		.slice(1)
		.map(([section, body]) => `#### ${section}\n\n${body}`)
		.join('\n\n');
}

/** A person's posted messages can be edited, including their stored attachments. */
export const revisable = (r: AgentRow) =>
	r.role === 'user' && r.tag !== 'ambient' && r.report === undefined;

/** Each reply whose model differs from the reply before it, and that model; a reply with no model is skipped. */
export function modelDividers(rows: readonly AgentRow[]): ReadonlyMap<string, string> {
	const out = new Map<string, string>();
	let prev: string | undefined;
	for (const r of rows) {
		const model = r.usage?.model;
		if (r.role !== 'assistant' || model === undefined) continue;
		if (prev !== undefined && model !== prev) out.set(r.id, model);
		prev = model;
	}
	return out;
}

/**
 * A sub-agent's state for its chip and panel. Its conversation's status decides stopped (a stop between steps leaves no
 * row that says so); otherwise a reply or call still being written, or no settled reply yet, is working.
 */
export function childStatus(
	rows: readonly AgentRow[],
	status: 'idle' | 'running' | 'stopped' | undefined
): 'running' | 'stopped' | 'failed' | 'asking' | 'done' {
	if (status === 'stopped') return 'stopped';
	const last = rows.findLast((r) => r.role === 'assistant');
	if (
		rows.some((r) => r.state === 'streaming' || r.state === 'running') ||
		last === undefined ||
		(last.tag !== 'reply' && last.tag !== 'failed' && last.tag !== 'cut')
	)
		return 'running';
	if (last.tag === 'cut') return 'stopped';
	if (last.tag === 'failed') return 'failed';
	const thread = rows
		.slice(rows.findIndex((r) => r.role === 'user') + 1)
		.filter(
			(r) =>
				!!r.text &&
				(r.role === 'user' || (r.role === 'assistant' && (r.tag === 'reply' || r.tag === 'failed')))
		);
	return thread.at(-1)?.asked === true ? 'asking' : 'done';
}

/** The detached work a conversation started, in the order it started: each sub-agent and each automation run, once. */
export function background(
	rows: readonly AgentRow[]
): readonly { kind: 'agent' | 'run'; id: string }[] {
	const out = new Map<string, { kind: 'agent' | 'run'; id: string }>();
	for (const r of rows) {
		if (r.tool?.child !== undefined && !out.has(r.tool.child))
			out.set(r.tool.child, { kind: 'agent', id: r.tool.child });
		for (const id of r.tool?.runs ?? []) if (!out.has(id)) out.set(id, { kind: 'run', id });
	}
	return [...out.values()];
}

/** An automation run's state in the session rail: queued and waiting (suspended, still owning work) count as running, a skipped run as done. */
export const runState = (status: string): 'running' | 'done' | 'failed' | 'stopped' =>
	status === 'queued' || status === 'running' || status === 'waiting'
		? 'running'
		: status === 'failed'
			? 'failed'
			: status === 'stopped'
				? 'stopped'
				: 'done';

/** How a tool step reads at a glance: its icon, what it did in words, on what, and any code it carried (highlighted). */
export type StepView = {
	icon: string;
	verb: string;
	target: string;
	code?: { text: string; language: 'javascript' | 'json' | 'plaintext' };
};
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
type Args = { readonly [k: PropertyKey]: unknown };
const obj = (v: unknown): Args => (Predicate.isObject(v) && !Arr.isArray(v) ? v : {});
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const toolTarget = (a: Args) =>
	['query', 'url', 'name', 'id', 'text'].map((key) => str(a[key])).find((value) => value !== '') ??
	'';
/** A read's lines as OpenCode names them: `:10-59` for offset 10 and limit 50, `:10-` from 10 on. */
const lineRange = (offset: unknown, limit: unknown) =>
	typeof offset !== 'number' && typeof limit !== 'number'
		? ''
		: `:${typeof offset === 'number' ? offset : 1}-${typeof limit === 'number' ? (typeof offset === 'number' ? offset : 1) + limit - 1 : ''}`;
/** A file's language by its extension: TypeScript, Svelte and JavaScript highlight as JavaScript. */
export const languageOf = (path: string): 'javascript' | 'json' | 'plaintext' =>
	/\.(m?[jt]sx?|svelte)$/.test(path) ? 'javascript' : /\.json$/.test(path) ? 'json' : 'plaintext';
/** `model.verb` as a person says it: `invoice.update` → "Update invoice", `automation.close` → "Run close". */
export const callableWords = (callable: string) => {
	const [scope = '', act = ''] = callable.split('.');
	return scope === 'automation'
		? `Run ${handle_words(act)}`
		: `${humanise(act || scope)} ${act ? handle_words(scope) : ''}`.trim();
};
/** A read's keys with their options. */
export const readsOf = (a: Args): readonly (readonly [string, unknown])[] =>
	Object.entries(obj(a['request']));
/** A draft JSON pointer path without its leading slash. */
const draftPath = (path: string) => path.replace(/^\//, '');
const VIEWS: { readonly [tool: string]: (a: Args) => StepView } = {
	// an inference's draft read names a path (`{ path, fields }`); the agent's record read is a layer map, keyed by its models
	read: (a) =>
		typeof a['path'] === 'string'
			? { icon: 'lucide:file-search', verb: 'Read the draft', target: draftPath(a['path']) }
			: {
					icon: 'lucide:database',
					verb: readsOf(a).some(([, layer]) => obj(layer)['aggregate'] !== undefined)
						? 'Counted'
						: 'Read',
					target: readsOf(a)
						.map(([key]) => key)
						.filter((key) => !key.includes('.'))
						.map((key) => key.replace(/^\$/, '').replace(/_/g, ' '))
						.join(', ')
				},
	// an inference's answer, built on its draft
	find: (a) => ({ icon: 'lucide:text-search', verb: 'Searched the draft', target: str(a['text']) }),
	edit: (a) => {
		const paths = Arr.isArray(a['ops']) ? a['ops'].map((op: unknown) => str(obj(op)['path'])) : [];
		return {
			icon: 'lucide:pencil',
			verb: 'Edited the draft',
			target: paths.length === 1 ? draftPath(paths[0] ?? '') : `${paths.length} changes`
		};
	},
	diff: (a) => ({
		icon: 'lucide:git-compare',
		verb: 'Checked the changes',
		target: draftPath(str(a['path']))
	}),
	submit: () => ({ icon: 'lucide:send', verb: 'Submitted the answer', target: '' }),
	act: (a) => ({
		icon: 'lucide:square-pen',
		verb: Object.keys(obj(a['acts'])).map(callableWords).join(', ') || 'Write records',
		target: ''
	}),
	run: (a) => ({ icon: 'lucide:play', verb: 'Run', target: handle_words(str(a['automation'])) }),
	decide: (a) => ({ icon: 'lucide:check', verb: humanise(str(a['decision'])), target: 'approval' }),
	invite: () => ({ icon: 'lucide:user-plus', verb: 'Invite members', target: '' }),
	update_plan: () => ({ icon: 'lucide:notebook-pen', verb: 'Wrote the plan', target: '' }),
	skill: (a) => ({
		icon: 'lucide:book-open',
		verb: 'Read skill',
		target: humanise(str(a['name']))
	}),
	history: (a) => ({
		icon: 'lucide:history',
		verb: 'Searched past messages',
		target: str(a['query'])
	}),
	read_messages: () => ({ icon: 'lucide:messages-square', verb: 'Read messages', target: '' }),
	read_file: (a) =>
		Arr.isArray(a['crops'])
			? {
					icon: 'lucide:zoom-in',
					verb: 'Zoomed into a page',
					target: `${a['crops'].length} regions`
				}
			: a['image'] !== undefined || a['page'] !== undefined
				? { icon: 'lucide:image', verb: 'Viewed an image', target: '' }
				: { icon: 'lucide:file-text', verb: 'Read file', target: str(a['text']) },
	read_output: () => ({ icon: 'lucide:file-output', verb: 'Read the full result', target: '' }),
	geocode: (a) => ({
		icon: 'lucide:map-pin',
		verb: 'Looked up a place',
		target: str(a['query']) || str(a['address'])
	}),
	workspace_grep: (a) => ({
		icon: 'lucide:folder-search',
		verb: 'Searched the source',
		target: [str(a['pattern']), str(a['path'])].filter((part) => part !== '').join(' in ')
	}),
	workspace_glob: (a) => ({
		icon: 'lucide:folder-search',
		verb: 'Found source files',
		target: [str(a['pattern']), str(a['path'])].filter((part) => part !== '').join(' in ')
	}),
	workspace_list_dir: (a) => ({
		icon: 'lucide:folder-tree',
		verb: 'Listed the source',
		target: str(a['path'])
	}),
	workspace_read: (a) => ({
		icon: 'lucide:file-code',
		verb: 'Read source',
		target: `${str(a['path'])}${lineRange(a['offset'], a['limit'])}`
	}),
	task: (a) =>
		a['action'] === 'read'
			? { icon: 'lucide:bot', verb: 'Checked a subagent', target: '' }
			: a['action'] === 'stop'
				? { icon: 'lucide:circle-stop', verb: 'Stopped a subagent', target: '' }
				: {
						icon: a['task_id'] === undefined ? 'lucide:bot' : 'lucide:send',
						verb: a['task_id'] === undefined ? 'Started a subagent' : 'Sent a message to a subagent',
						target: str(a['description'])
					},
	wait: () => ({ icon: 'lucide:hourglass', verb: 'Waited for background work', target: '' }),
	document: (a) => ({
		icon: 'lucide:file-plus',
		verb: 'Made a document',
		target: str(a['name']),
		code: { text: str(a['markdown']), language: 'plaintext' }
	}),
	page: (a) => ({
		icon:
			typeof a['path'] === 'string'
				? 'lucide:arrow-up-right'
				: typeof a['tour'] === 'string'
					? 'lucide:compass'
					: 'lucide:mouse-pointer-click',
		verb:
			typeof a['path'] === 'string'
				? 'Opened a page'
				: typeof a['tour'] === 'string'
					? 'Started a walkthrough'
					: typeof a['highlight'] === 'string'
						? 'Pointed at'
						: 'Used your page',
		target:
			str(a['path']) ||
			str(a['tour']) ||
			str(a['click']) ||
			str(a['highlight']) ||
			str(obj(a['type'])['label']) ||
			str(a['preview'])
	}),
	describe_workspace: (a) => ({
		icon: 'lucide:map',
		verb: 'Looked up the workspace',
		target: Arr.isArray(a['names']) ? a['names'].map(str).join(', ') : ''
	}),
	browser: (a) => ({
		icon: 'lucide:globe',
		verb: typeof a['download'] === 'string' ? 'Downloaded' : 'Used the browser',
		target:
			str(a['url']) ||
			str(a['download']) ||
			str(obj(a['workspace'])['path']) ||
			(Arr.isArray(a['steps']) ? `${a['steps'].length} steps` : '') ||
			str(a['find']),
		...(typeof a['evaluate'] === 'string'
			? { code: { text: a['evaluate'], language: 'javascript' as const } }
			: {})
	}),
	download: (a) => ({ icon: 'lucide:download', verb: 'Downloaded', target: str(a['url']) }),
	run_js: (a) =>
		typeof a['file'] === 'string'
			? { icon: 'lucide:code', verb: 'Ran a script', target: a['file'] }
			: {
					icon: 'lucide:code',
					verb: 'Ran a script',
					target: '',
					code: { text: str(a['code']), language: 'javascript' }
				}
};
const WHERE_OPS: { readonly [op: string]: string } = {
	eq: '=',
	ne: '≠',
	lt: '<',
	lte: '≤',
	gt: '>',
	gte: '≥',
	in: 'in',
	like: '~'
};
const operand = (v: unknown): string =>
	Arr.isArray(v)
		? v.map(operand).join(', ')
		: typeof v === 'string'
			? v
			: typeof obj(v)['var'] === 'string'
				? str(obj(v)['var'])
				: JSON.stringify(v);
/** One where's conditions in words: `status = pending`, `any of (…)`, a relation's `lines some (…)`. */
const whereChips = (where: unknown): string[] =>
	Object.entries(obj(where)).flatMap(([key, value]) => {
		if (key === 'and') return Arr.isArray(value) ? value.flatMap(whereChips) : [];
		if (key === 'or')
			return Arr.isArray(value) ? [`any of (${value.flatMap(whereChips).join(', ')})`] : [];
		if (key === 'not') return [`not (${whereChips(value).join(', ')})`];
		if (key === '$search') return [`"${operand(value)}"`];
		return Object.entries(obj(value)).map(([op, given]) =>
			op === 'is_null'
				? `${key} ${given === true ? 'is empty' : 'is set'}`
				: Object.hasOwn(WHERE_OPS, op)
					? `${key} ${WHERE_OPS[op]} ${operand(given)}`
					: `${key} ${op} (${whereChips(given).join(', ') || operand(given)})`
		);
	});
/** A read key's options as a person reads them: its filters, order, search, grouping and bounds, one chip each. */
export function readChips(layer: unknown): string[] {
	const o = obj(layer),
		aggregate = obj(o['aggregate']);
	return [
		...whereChips(o['where']),
		...(typeof o['search'] === 'string' ? [`"${o['search']}"`] : []),
		...[o['order_by']]
			.flat()
			.flatMap((by) =>
				typeof by === 'string'
					? [`↑ ${by}`]
					: Object.entries(obj(by)).map(([f, dir]) => `${dir === 'desc' ? '↓' : '↑'} ${f}`)
			),
		...(o['aggregate'] === undefined
			? []
			: [
					Object.keys(aggregate)
						.filter((k) => k !== 'by')
						.join(', ') + (aggregate['by'] === undefined ? '' : ` by ${operand(aggregate['by'])}`)
				]),
		...(Arr.isArray(o['fields']) ? [`${o['fields'].length} fields`] : []),
		...(typeof o['limit'] === 'number' ? [`limit ${o['limit']}`] : [])
	].filter((chip) => chip !== '');
}

/** One linear step on the compacted Code Mode execution rail (consecutive identical looped calls collapsed). */
export type TraceRailItem = {
	readonly key: string;
	readonly seq: number;
	readonly icon: string;
	readonly verb: string;
	readonly target: string;
	readonly tool: string;
	readonly count: number;
	readonly ok: boolean;
	readonly failedCount: number;
	readonly ms: number;
	readonly summary: string;
	readonly entries: readonly ScriptTraceEntry[];
};

const ROW_COUNT_PART = /^([A-Za-z0-9_$-]+):\s*(\d+)(?:\s+of\s+\d+)?\s+rows?$/;

function summarizeCollapsedRun(entries: readonly ScriptTraceEntry[], failedCount: number): string {
	if (entries.length === 1) return entries[0]?.summary ?? '';
	if (failedCount > 0) {
		return failedCount === entries.length
			? `${failedCount} failed`
			: `${entries.length - failedCount} ok, ${failedCount} failed`;
	}
	// Aggregate row counts across looped reads (e.g. 12× "contacts: 4 rows" → "contacts: 48 rows")
	const totals = new Map<string, number>();
	let matchedAll = true;
	for (const entry of entries) {
		const raw = entry.summary?.trim() ?? '';
		if (raw === '') {
			matchedAll = false;
			break;
		}
		for (const part of raw.split(',')) {
			const m = ROW_COUNT_PART.exec(part.trim());
			if (m === null) {
				matchedAll = false;
				break;
			}
			const model = m[1];
			const countStr = m[2];
			if (model === undefined || countStr === undefined) {
				matchedAll = false;
				break;
			}
			const n = Number(countStr);
			totals.set(model, (totals.get(model) ?? 0) + n);
		}
		if (!matchedAll) break;
	}
	if (matchedAll && totals.size > 0) {
		return [...totals]
			.slice(0, 3)
			.map(([model, n]) => `${model}: ${n} row${n === 1 ? '' : 's'}`)
			.join(', ');
	}
	return `${entries.length} calls`;
}

/**
 * Compacts host-recorded `trace[]` entries into a linear execution rail, run-length collapsing
 * consecutive identical `(tool, verb, target)` entries (such as paginated or per-row read loops).
 */
export function collapseScriptTrace(trace: readonly ScriptTraceEntry[]): readonly TraceRailItem[] {
	const groups: {
		seq: number;
		icon: string;
		verb: string;
		target: string;
		tool: string;
		ms: number;
		failedCount: number;
		entries: ScriptTraceEntry[];
	}[] = [];

	for (const entry of trace) {
		const inner = stepView(entry.tool, stepArgs(entry.args));
		const prev = groups[groups.length - 1];
		if (
			prev !== undefined &&
			prev.tool === entry.tool &&
			prev.verb === inner.verb &&
			prev.target === inner.target
		) {
			prev.ms += entry.ms;
			if (!entry.ok) prev.failedCount += 1;
			prev.entries.push(entry);
		} else {
			groups.push({
				seq: entry.seq,
				icon: inner.icon,
				verb: inner.verb,
				target: inner.target,
				tool: entry.tool,
				ms: entry.ms,
				failedCount: entry.ok ? 0 : 1,
				entries: [entry]
			});
		}
	}

	return groups.map((g, index) => ({
		key: `${g.seq}-${index}`,
		seq: g.seq,
		icon: g.icon,
		verb: g.verb,
		target: g.target,
		tool: g.tool,
		count: g.entries.length,
		ok: g.failedCount === 0,
		failedCount: g.failedCount,
		ms: g.ms,
		summary: summarizeCollapsedRun(g.entries, g.failedCount),
		entries: g.entries
	}));
}

/** Human-readable permission scope label for confirmation tooltips (e.g. `act:activities.create` → `Create activities`). */
export function scopeWords(scope: string | undefined): string {
	if (scope === undefined || scope.trim() === '') return '';
	if (scope.startsWith('act:')) {
		return scope
			.slice(4)
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s !== '')
			.map(callableWords)
			.join(', ');
	}
	if (scope.startsWith('run:')) return `Run ${handle_words(scope.slice(4))}`;
	if (scope.startsWith('decide:')) return `${humanise(scope.slice(7))} approval`;
	if (scope === 'http:send') return 'Send HTTP requests';
	if (scope === 'page') return 'Page actions';
	if (scope === 'invite') return 'Invite members';
	if (scope.startsWith('mcp:')) return `${humanise(scope.slice(4))} tools`;
	if (scope.startsWith('tool:')) return handle_words(scope.slice(5));
	return handle_words(scope);
}

/** One node in the lossless cycle-aware UI flow: either a single/repeated step or an interleaved multi-step cycle. */
export type TraceFlowNode =
	| ({ readonly kind: 'step' } & TraceRailItem)
	| {
			readonly kind: 'cycle';
			readonly key: string;
			readonly count: number;
			readonly steps: readonly {
				readonly icon: string;
				readonly verb: string;
				readonly target: string;
				readonly tool: string;
			}[];
			readonly ok: boolean;
			readonly failedCount: number;
			readonly ms: number;
			readonly iterations: readonly (readonly ScriptTraceEntry[])[];
	  };

const entrySig = (entry: ScriptTraceEntry): string => {
	const inner = stepView(entry.tool, stepArgs(entry.args));
	return `${entry.tool}\u0000${inner.verb}\u0000${inner.target}`;
};

/**
 * Lossless cycle-aware trace compressor (matching Lean-proved `compressFlow`):
 * collapses both single-tool loops (`A,A,A`) and interleaved multi-tool loops (`A,B,A,B,A,B`
 * or `A,B,C,A,B,C`) while preserving exact linear order, total call count, duration, and errors.
 */
export function compressTraceFlow(trace: readonly ScriptTraceEntry[]): readonly TraceFlowNode[] {
	const out: TraceFlowNode[] = [];
	const sigs = trace.map(entrySig);
	let i = 0;

	while (i < trace.length) {
		// 1. Check single-step run-length (k = 1)
		let runEnd = i + 1;
		while (runEnd < trace.length && sigs[runEnd] === sigs[i]) runEnd++;
		if (runEnd - i >= 2) {
			const slice = trace.slice(i, runEnd);
			const [item] = collapseScriptTrace(slice);
			if (item !== undefined) {
				out.push({ kind: 'step', ...item, key: `step-${i}` });
			}
			i = runEnd;
			continue;
		}

		// 2. Check multi-step interleaved cycles (k = 2 or 3)
		let matchedCycle = false;
		for (const k of [2, 3] as const) {
			if (i + 2 * k > trace.length) continue;
			const pattern = sigs.slice(i, i + k);
			// Ensure pattern isn't trivial (already handled by k=1)
			if (new Set(pattern).size === 1) continue;
			const iterations: ScriptTraceEntry[][] = [];
			let pos = i;
			while (pos + k <= trace.length) {
				let same = true;
				for (let j = 0; j < k; j++) {
					if (sigs[pos + j] !== pattern[j]) {
						same = false;
						break;
					}
				}
				if (!same) break;
				iterations.push(trace.slice(pos, pos + k));
				pos += k;
			}
			if (iterations.length >= 2) {
				const firstIter = iterations[0];
				if (firstIter === undefined) continue;
				const steps = firstIter.map((entry) => {
					const inner = stepView(entry.tool, stepArgs(entry.args));
					return { icon: inner.icon, verb: inner.verb, target: inner.target, tool: entry.tool };
				});
				let ms = 0;
				let failedCount = 0;
				for (const iter of iterations) {
					for (const e of iter) {
						ms += e.ms;
						if (!e.ok) failedCount += 1;
					}
				}
				out.push({
					kind: 'cycle',
					key: `cycle-${i}-${k}`,
					count: iterations.length,
					steps,
					ok: failedCount === 0,
					failedCount,
					ms,
					iterations
				});
				i = pos;
				matchedCycle = true;
				break;
			}
		}
		if (matchedCycle) continue;

		// 3. Single standalone crossing
		const single = trace[i];
		const [item] = single === undefined ? [] : collapseScriptTrace([single]);
		if (item !== undefined) {
			out.push({ kind: 'step', ...item, key: `step-${i}` });
		}
		i += 1;
	}

	return out;
}

/** Synthesizes a unified action step heading strictly from host-recorded inner SDK/HTTP crossings. */
function runJsTraceView(code: string, trace?: readonly ScriptTraceEntry[]): StepView {
	const codeMeta = code === '' ? {} : { code: { text: code, language: 'javascript' as const } };
	// Single consolidated action icon so composed multi-tool scripts never pick a misleading inner icon
	const icon = 'lucide:zap';
	if (trace === undefined || trace.length === 0) {
		return { icon, verb: 'Ran action', target: '', ...codeMeta };
	}
	const flow = compressTraceFlow(trace);
	const targets: string[] = [];
	const pushTarget = (label: string) => {
		const clean = label.trim();
		if (clean !== '' && !targets.includes(clean)) targets.push(clean);
	};
	for (const node of flow) {
		if (node.kind === 'step') {
			if (node.target !== '') pushTarget(node.target);
			else if (node.verb !== '') pushTarget(node.verb);
		} else {
			for (const s of node.steps) {
				if (s.target !== '') pushTarget(s.target);
				else if (s.verb !== '') pushTarget(s.verb);
			}
		}
	}
	const stepCount = flow.length;
	const totalCalls = trace.length;
	const countNote =
		totalCalls > stepCount
			? ` (${stepCount} step${stepCount === 1 ? '' : 's'}, ×${totalCalls})`
			: stepCount > 1
				? ` (${stepCount} steps)`
				: '';
	const joinedTargets =
		targets.slice(0, 3).join(', ') + (targets.length > 3 ? ` +${targets.length - 3}` : '');

	return {
		icon,
		verb: 'Ran action',
		target:
			joinedTargets !== ''
				? `${joinedTargets}${countNote}`
				: `${totalCalls} call${totalCalls === 1 ? '' : 's'}`,
		...codeMeta
	};
}

/** A tool step's view, with its arguments decoded once: a native tool's own, else the host's declared one (`HostTool.view`). */
export function stepView(
	name: string,
	args: unknown,
	view?: ToolView,
	trace?: readonly ScriptTraceEntry[]
): StepView {
	const a = obj(args);
	if (name === 'run_js' && typeof a['file'] !== 'string') {
		return runJsTraceView(str(a['code']), trace);
	}
	const known = VIEWS[name];
	if (known !== undefined) return known(a);
	if (view !== undefined) return { icon: view.icon, verb: view.verb, target: view.target };
	return { icon: 'lucide:wrench', verb: humanise(name), target: toolTarget(a) };
}

const parsed = (text: string | undefined): unknown =>
	Option.getOrNull(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text ?? ''));
/** A clipped input retains its first act's name for the activity line. */
export const stepArgs = (text: string | undefined): unknown => {
	const complete = parsed(text);
	if (complete !== null) return complete;
	const first = /"acts"\s*:\s*\{\s*("(?:[^"\\]|\\.)*")\s*:/.exec(text ?? '')?.[1];
	const callable = parsed(first);
	return {
		...Object.fromEntries(
		[...(text ?? '').matchAll(/"(\w+)":"((?:[^"\\]|\\.)*)"/g)].reverse().map((m) => [m[1], m[2]])
	),
		...(typeof callable === 'string' ? { acts: { [callable]: null } } : {})
	};
};
/**
 * What a check that ran found: its type errors and whether its tests failed. A check's findings are its answer, never a
 * failed step; null for any other step, and for a check that could not run (no `types` or `tests` in its answer).
 */
export function checkOf(
	tool: AgentRow['tool']
): { readonly typeErrors: number; readonly testsFailed: boolean } | null {
	if (tool?.behavior.diagnostics !== true) return null;
	const answer = obj(parsed(tool.result));
	if (answer['types'] === undefined && answer['tests'] === undefined) return null;
	const total = obj(answer['types'])['total'];
	return {
		typeErrors: typeof total === 'number' ? total : 0,
		testsFailed: obj(answer['tests'])['state'] === 'failed'
	};
}
/** Why a failed step failed: its error, else its result as it came (a clipped one does not parse); '' for any other step. */
export function failureOf(tool: AgentRow['tool']): string {
	if (tool?.failed !== true || checkOf(tool) !== null) return '';
	const error = obj(parsed(tool.result))['error'];
	return typeof error === 'string' ? error : (tool.result ?? '');
}
/** What each terminal failed step did, in words (`stepView`'s verb): retried steps that succeeded later in the same group stay quiet. */
export const failedVerbs = (steps: readonly AgentRow[]): string[] => {
	const succeededLater = new Set<string>();
	const verbs: string[] = [];
	for (let i = steps.length - 1; i >= 0; i--) {
		const tool = steps[i]?.tool;
		if (tool === undefined) continue;
		if (!tool.failed && tool.running !== true) {
			succeededLater.add(tool.name);
		} else if (tool.failed && checkOf(tool) === null && !succeededLater.has(tool.name)) {
			verbs.push(stepView(tool.name, stepArgs(tool.args), tool.view, tool.trace).verb);
		}
	}
	return verbs.reverse();
};

/** What a running step is doing, in the person's words (`HostTool.view`'s `doing`): the group's line while it runs. */
/** A running group's folded line: the running call's own words, else its latest step's, so it says what it is doing. */
export const doingOf = (steps: readonly AgentRow[], t: (key: string) => string): string => {
	const running = steps.findLast((s) => s.tool?.running === true)?.tool?.view?.doing;
	if (running !== undefined) return t(running);
	const last = steps.findLast((s) => s.tool !== undefined)?.tool;
	if (last === undefined) return t('Working…');
	const v = stepView(last.name, stepArgs(last.args), last.view, last.trace);
	return [t(v.verb), v.target].filter((part) => part !== '').join(' ');
};

/** What a Studio result shows in one line, in a person's words: "Draft · Rename title · 390×844 · 23:05" (never an id). */
export function captionOf(
	about: { readonly [k: string]: string } | undefined,
	zone?: string
): string {
	if (about === undefined) return '';
	const commit = about['commit'],
		at = about['capturedAt'];
	const time =
		at === undefined || Number.isNaN(Date.parse(at))
			? undefined
			: new Date(at).toLocaleTimeString(undefined, {
					hour: '2-digit',
					minute: '2-digit',
					hourCycle: 'h23',
					...(zone === undefined ? {} : { timeZone: zone })
				});
	return [
		about['environment']?.toLowerCase() === 'live' ? 'Live' : 'Preview',
		about['message'] ?? commit?.slice(0, 7),
		about['viewport'],
		time
	]
		.filter((x) => x !== undefined && x !== '')
		.join(' · ');
}

/**
 * What the previewer may show (one at a time), oldest first: each preview a host built or captured (a `preview` or `view` role's
 * step), and each one the agent chose with `page { preview }` on one of those previews' origins — the agent picks among
 * built previews, never an arbitrary page.
 */
export function previewsOf(
	rows: readonly AgentRow[]
): { url: string; key: string; about?: { readonly [k: string]: string } }[] {
	const built = new Set<string>();
	return rows.flatMap((r) => {
		const tool = r.tool,
			url =
				tool?.preview ??
				(tool?.studio === 'view' && tool.about?.['commit'] !== undefined
					? tool.about['url']
					: undefined);
		if (tool === undefined || tool.failed || url === undefined || !URL.canParse(url)) return [];
		// the bundle: its release when the step names one, else the step itself (a rebuild at the same address)
		const origin = new URL(url).origin,
			shown = {
				url,
				key: tool.about?.['release'] ?? r.id,
				...(tool.about === undefined ? {} : { about: tool.about })
			};
		if (tool.studio === 'preview' || tool.studio === 'view') {
			built.add(origin);
			return [shown];
		}
		return tool.name === 'page' && built.has(origin) ? [shown] : [];
	});
}

/** A merged change no longer has a preview environment; show the published workspace instead. */
export function currentPreview(
	preview: ReturnType<typeof previewsOf>[number],
	studio: Pick<StudioView, 'change_sets' | 'environments' | 'releases'>
): ReturnType<typeof previewsOf>[number] {
	const commit = preview.about?.['commit'];
	const change = studio.change_sets?.find(
		(one) => commit !== undefined && (one.head === commit || one.preview?.commit === commit)
	);
	if (change?.state !== 'merged') return preview;
	const live = studio.environments?.find((one) => one.name === 'live');
	if (live?.url == null || live.release === '') return preview;
	const release = studio.releases.find((one) => one.current);
	return {
		url: live.url,
		key: live.release,
		about: {
			environment: 'live',
			...(release === undefined ? {} : { commit: release.commit, message: release.message })
		}
	};
}
