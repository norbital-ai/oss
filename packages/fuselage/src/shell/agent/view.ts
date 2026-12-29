// The agent panel's pure projections of its transcript rows: the conversation's mark, the context view, the model-change
// dividers and the work it left running. Each is a function of the rows alone, so a reload shows the same thing.
import type { AgentConversation, AgentRow } from '../../protocol/wire.ts';

/** One mark per state: waiting on a person is not failing, and a finished or stopped turn is not idle. */
export type Orb = 'ready' | 'working' | 'waiting' | 'failed' | 'done' | 'stopped';
/** Every mark's name (a `t()` key). */
export const ORB_LABEL: { readonly [o in Orb]: string } = {
	ready: 'Ready',
	working: 'Working…',
	waiting: 'Waiting for you',
	failed: 'Failed',
	done: 'Done',
	stopped: 'Stopped'
};
/** The dot beside the words of something still happening. */
export const LIVE_DOT =
	'size-1.5 shrink-0 rounded-full bg-brand animate-pulse motion-reduce:animate-none';
const continues = (row: AgentRow) =>
	row.role === 'user' &&
	row.report === undefined &&
	row.tag !== 'ambient' &&
	row.state !== 'cancelled' &&
	row.state !== 'scheduled';
/** The question still waiting: a later input continues the conversation even when it came from the ordinary composer. */
export function waiting_question(rows: readonly AgentRow[]): AgentRow | undefined {
	const input = rows.reduce(
		(seq, row) => (continues(row) ? Math.max(seq, row.seq) : seq),
		-Infinity
	);
	return rows.findLast(
		(row) => row.question !== undefined && row.answered !== true && row.seq >= input
	);
}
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
 * planning revision stays in full view until its plan runs.
 */
export function contextView(
	rows: readonly AgentRow[],
	plan: AgentConversation['plan'] | undefined
): { outside: ReadonlySet<string>; superseded: ReadonlySet<string> } {
	const latest = rows.findLast((r) => r.compact !== undefined);
	const planAt = plan?.status === 'draft' ? undefined : plan?.checkpoint;
	const superseded = new Set(
		rows.flatMap((r) => (r.supersedes === undefined ? [] : [r.supersedes]))
	);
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
	return { outside, superseded };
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
			return c.length === 2 &&
				section !== undefined &&
				body !== undefined &&
				!/^[-:\s]+$/.test(section)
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
): 'running' | 'stopped' | 'failed' | 'asking' | 'waiting' | 'done' {
	if (status === 'stopped') return 'stopped';
	if (rows.some((r) => r.state === 'confirm')) return 'waiting';
	const last = rows.findLast((r) => r.role === 'assistant');
	if (
		rows.some((r) => r.state === 'streaming' || r.state === 'running') ||
		last === undefined ||
		(last.tag !== 'reply' && last.tag !== 'failed' && last.tag !== 'cut')
	)
		return 'running';
	if (last.tag === 'cut') return 'stopped';
	if (last.tag === 'failed') return 'failed';
	return exchangeOf(rows).at(-1)?.asked === true ? 'asking' : 'done';
}
/** A sub-agent's rows after its task: each reply it settled on (a question when it stopped to ask) and the delegating agent's messages. */
export const exchangeOf = (rows: readonly AgentRow[]): readonly AgentRow[] =>
	rows
		.slice(rows.findIndex((r) => r.role === 'user') + 1)
		.filter(
			(r) =>
				!!r.text &&
				(r.role === 'user' || (r.role === 'assistant' && (r.tag === 'reply' || r.tag === 'failed')))
		);

/** The sub-agents whose latest report says a call of theirs waits for the person. */
export function held_agents(rows: readonly AgentRow[]): readonly string[] {
	const latest = new Map(
		rows.flatMap(({ report }) =>
			report === undefined ? [] : [[report.conversation, report.held === true] as const]
		)
	);
	return [...latest].flatMap(([id, held]) => (held ? [id] : []));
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

/** An automation run's state in the session rail: queued counts as running, a skipped run as done. */
export const runState = (status: string): 'running' | 'done' | 'failed' | 'stopped' =>
	status === 'queued' || status === 'running'
		? 'running'
		: status === 'failed' || status === 'stopped'
			? status
			: 'done';
