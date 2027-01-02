// The conversation's own controls: a tour, a completion notice, the plan, sub-agents, a question and a wait.
import { Effect, Option, PubSub } from 'effect';
import type { AgentQuestionItem } from '../../../protocol/schema.ts';
import { type RunView, RunViewRow, run_view, runPending } from '../../runs/rows.ts';
import { given } from '../json.ts';
import { internal } from './consent.ts';
import { runsSql } from './conversation.sql.ts';
import {
	askTool,
	notifyMeTool,
	taskTool,
	updatePlanTool,
	waitTool,
	walkthroughTool
} from './definitions.ts';
import { err, type Handling, type InputOf, ok } from './helpers.ts';
import { jobFailed, JOBS } from './jobs.ts';
import type { AddTool, ToolContext } from './types.ts';

export function bindWalkthrough(x: ToolContext, add: AddTool): void {
	const { authority: a, conv } = x;
	add(walkthroughTool, function* (i) {
		if (
			!x.inApp ||
			x.child ||
			conv.owner === null ||
			conv.integration !== null ||
			conv.envoy !== null ||
			conv.run != null ||
			!internal(a)
		)
			return err('Walkthroughs are only available in an active in-app workspace tab.');
		if (a.preview !== undefined)
			return err('Walkthroughs are unavailable while previewing another role.');
		// no goal is the overview, which the shell plans from the member's reachable targets with no model
		return ok({ walkthrough: true, goal: i.goal?.trim() ?? '' });
	});
}

export function bindNotifyMe(x: ToolContext, add: AddTool, member: string): void {
	add(notifyMeTool, function* () {
		const { channels } = yield* x.notify(member);
		return ok({
			// the channels switched on for them in Settings → Notifications; this tool turns none on
			notifies: ['in the app', ...channels],
			// what the person receives, so the model does not promise attachments
			carries:
				'your last reply as text and a link back to this conversation; files stay here, not attached'
		});
	});
}

/** The conversation's plan as it stands, and the way to keep the next one. */
type Planning = Pick<ToolContext, 'setPlan'> & {
	readonly conv: Pick<ToolContext['conv'], 'plan'>;
};
function* updatePlan(
	x: Planning,
	{ body, patch, expected_revision }: InputOf<typeof updatePlanTool>
): Handling {
	const { plan } = x.conv,
		revision = plan?.revision ?? 0;
	const save = (text: string) =>
		Effect.as(x.setPlan(text), ok({ saved: true, revision: revision + 1 }));
	if (expected_revision !== undefined && expected_revision !== revision)
		return err(`The plan is at revision ${revision}; read it again before editing.`);
	if (body !== undefined) return yield* save(body);
	if (patch === undefined || plan === null)
		return err('Give body, or a patch against an existing plan.');
	const count = plan.body.split(patch.old).length - 1;
	if (count === 0) return err('That passage is not in the plan.');
	if (count > 1) return err('That passage occurs more than once; quote more of it.');
	return yield* save(plan.body.replace(patch.old, () => patch.new));
}

export function bindUpdatePlan(x: Planning, add: AddTool): void {
	add(updatePlanTool, (i) => updatePlan(x, i));
}

/** How a task's answer reads: one just started, or one that was already working when the prompt reached it. */
const TASK_REPLY = {
	started: {
		summary: 'Background task started',
		state: 'The task is working in the background.',
		tell: 'what you launched'
	},
	running: {
		summary: 'Background task already running',
		state:
			'The task is already working in the background.\nThe task is still working in the background.',
		tell: 'it is still running'
	}
} as const;

const taskReply = (
	id: string,
	{ summary, state, tell }: (typeof TASK_REPLY)[keyof typeof TASK_REPLY]
) =>
	[
		`<task id="${id}" state="running">`,
		`<summary>${summary}</summary>`,
		'<task_result>',
		`${state} You will be notified automatically when it finishes.`,
		"DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
		`Work on non-overlapping tasks, or briefly tell the user ${tell} and end your response.`,
		'</task_result>',
		'</task>'
	].join('\n');

/** What a task may be, and the way to start and follow one. */
type Delegating = Pick<ToolContext, 'envoys' | 'subagent'>;
const GENERAL = 'general';
/** The agent a task names, by an envoy's name or its id; or why it names none. */
const agentOf = (
	{ envoys }: Delegating,
	asked: string
): { readonly agent: string } | { readonly error: string } => {
	if (asked === GENERAL) return { agent: GENERAL };
	const [one, other] = envoys.filter(({ id, name }) => id === asked || name === asked);
	if (one === undefined)
		return {
			error: `No agent '${asked}'. subagent_type is one of: ${[GENERAL, ...envoys.map(({ name }) => name)].join(', ')}.`
		};
	return other === undefined
		? { agent: one.id }
		: { error: `Two envoys are named '${asked}': give the id of one, ${one.id} or ${other.id}.` };
};

type TaskInput = InputOf<typeof taskTool>;
function* startTask(
	x: Delegating,
	{ description, prompt, subagent_type = GENERAL }: Extract<TaskInput, { readonly action: 'start' }>
): Handling {
	if (prompt.trim() === '') return err("task action 'start' requires prompt.");
	const named = agentOf(x, subagent_type);
	if ('error' in named) return err(named.error);
	const started = yield* x.subagent.start({
		description: description ?? prompt.slice(0, 60),
		prompt,
		agent: named.agent
	});
	if ('error' in started) return err(started.error);
	return ok(taskReply(started.id, TASK_REPLY.started));
}

export function bindTask(x: Delegating, add: AddTool): void {
	add(taskTool, function* (i) {
		if (i.action === 'start') return yield* startTask(x, i);
		const { action, prompt, task_id: task } = i;
		if (!task?.trim())
			return action === 'read'
				? ok({ tasks: yield* x.subagent.list() })
				: err(`task action '${action}' requires task_id.`);
		if (action !== 'tell') return ok(yield* x.subagent[action](task));
		if (!prompt?.trim()) return err("task action 'tell' requires prompt.");
		const told = yield* x.subagent.tell(task, prompt);
		if ('error' in told) return err(told.error);
		return ok(taskReply(task, TASK_REPLY[told.running ? 'running' : 'started']));
	});
}

type Prompt = {
	readonly prompt: string;
	readonly options?: readonly string[];
	readonly multiple?: boolean;
};
/** A question as the person answers it, or what is wrong with it. */
const itemOf = ({ prompt: asked, options, multiple }: Prompt): AgentQuestionItem | string => {
	const prompt = asked.trim();
	if (!prompt) return 'Ask a question.';
	const [first, ...rest] = new Set(options?.map((value) => value.trim()).filter(Boolean));
	if (first !== undefined)
		return { prompt, kind: multiple ? 'multiple' : 'single', options: [first, ...rest] };
	return multiple || options?.length
		? 'Supply at least one non-empty choice or omit options for free text.'
		: { prompt, kind: 'text' };
};

function* ask(x: ToolContext, i: InputOf<typeof askTool>): Handling {
	const intro = (i.question ?? '').trim(),
		{ questions = [] } = i;
	if (questions.length > 0 && (i.options !== undefined || i.multiple !== undefined))
		return err('Put choices on each question, not on the introduction.');
	const prompts: readonly Prompt[] = questions.length > 0 ? questions : [{ ...i, prompt: intro }],
		asked = prompts.map(itemOf),
		wrong = asked.find((item) => typeof item === 'string');
	if (wrong !== undefined) return err(wrong);
	const [first, ...rest] = asked.filter((item) => typeof item !== 'string');
	if (first === undefined) return err('Ask a question.');
	if (!x.ask({ question: intro || first.prompt, items: [first, ...rest] }))
		return err('One question is already waiting in this step.');
	return ok({ asked: true, to: x.child ? 'the delegating agent' : 'the person' });
}

export function bindAsk(x: ToolContext, add: AddTool): void {
	add(askTool, (i) => ask(x, i));
}

/** A wait that ended with its work still going: its end comes back by itself, so waiting again only spends steps. */
const STILL_RUNNING =
	'Still running. Its end reaches this conversation by itself, after this turn too: end the turn rather than wait again.';

const settledOf = (views: readonly RunView[]) => views.find(({ status }) => !runPending(status));

/** Waits for the first of the caller's runs `ids` to end, when no job of the turn follows them. */
const waitForRuns = Effect.fnUntraced(function* (
	x: ToolContext,
	ids: readonly string[],
	ms: number
) {
	const { db, runEnds } = x.engine;
	const ended = runEnds === undefined ? undefined : yield* PubSub.subscribe(runEnds);
	const read = Effect.map(db.rows(RunViewRow, runsSql(ids)), (rows) =>
		rows.map((row) => run_view(x.authority, row)).filter((view) => view !== null)
	);
	const views = yield* read,
		settled = settledOf(views);
	if (views.length === 0) return err(`No job or automation run ${ids.join(', ')}.`);
	if (settled !== undefined) return ok({ settled });
	const visible = new Set(views.map((view) => view.id));
	const end =
		ended === undefined
			? Effect.never
			: PubSub.take(ended).pipe(
					Effect.repeat({ until: (some) => some.some((id) => visible.has(id)) })
				);
	const heard = Option.isSome(yield* Effect.timeoutOption(end, ms)),
		running = heard ? yield* read : views,
		found = settledOf(running);
	return found === undefined
		? ok({ settled: null, running, note: STILL_RUNNING })
		: ok({ settled: found });
}, Effect.scoped);

/** Waits for a sub-agent's report, when no job of the turn runs. */
const waitForReport = Effect.fnUntraced(function* ({ subagent }: ToolContext, ms: number) {
	if ((yield* subagent.running()) === 0)
		return ok({
			settled: null,
			pending: [],
			waited: 0,
			note: 'Nothing of this turn is running. To wait for an automation, pass its run id (a write answers the runs it started).'
		});
	return (yield* subagent.report(ms))
		? ok({ report: 'arrived', note: 'A sub-agent report arrived: it is your next message.' })
		: ok({ report: null, running: yield* subagent.running() });
});

const waitForJobs = Effect.fnUntraced(function* (
	{ jobs }: ToolContext,
	ids: readonly string[],
	ms: number
) {
	const settled = yield* jobs.wait(ids, ms),
		pending = jobs.pending();
	const note = settled === null && pending.length > 0 ? STILL_RUNNING : undefined,
		error = settled === null ? undefined : jobFailed(settled.result);
	return ok({ settled, pending, ...given({ note, error }) });
});

const waitFor = Effect.fnUntraced(function* (x: ToolContext, ids: readonly string[], ms: number) {
	const { jobs, subagent } = x,
		[first] = ids;
	if (first !== undefined && ids.every((id) => !jobs.has(id)))
		return yield* (yield* subagent.owns(first)) ? waitForReport(x, ms) : waitForRuns(x, ids, ms);
	if (ids.length === 0 && jobs.pending().length === 0) return yield* waitForReport(x, ms);
	return yield* waitForJobs(x, ids, ms);
});

export function bindWait(x: ToolContext, add: AddTool): void {
	add(waitTool, function* ({ jobs = [], seconds = Infinity }) {
		const heard = Effect.map(x.heard, () =>
			ok({
				settled: null,
				pending: x.jobs.pending(),
				note: 'New input arrived: it is your next message. What you waited for keeps running.'
			})
		);
		const ms = Math.min(Math.max(1000, seconds * 1000), JOBS.waitMs);
		return yield* Effect.raceFirst(heard, waitFor(x, jobs, ms));
	});
}
