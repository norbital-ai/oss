// The tasks a live voice call gave Norbius, followed until the person was told (`voice.svelte.ts`): which tool call waits
// for its answer, when a session off the screen is read, what of it is news, and how that reaches the person.
import type { VoiceModelMode } from './voice.kernel.ts';

/** How long a tool call waits for its task before the model is told that it still runs. */
export const HOLD_MS = 25_000;
/** How often the sessions off the screen are read while one of them owes news. */
export const READ_MS = 3_000;
/** How old a task never seen running is before its session is read: it may have run between two looks. */
export const UNSEEN_MS = 1_500;

/** What the session of a task shows. */
export type NorbiusSnapshot =
	| { readonly state: 'idle'; readonly summary: string; readonly row_id: string | null }
	| { readonly state: 'working'; readonly summary: string; readonly row_id: string | null }
	| { readonly state: 'replied'; readonly summary: string; readonly row_id: string }
	| {
			readonly state: 'needs_confirmation';
			readonly summary: string;
			readonly action: string;
			readonly row_id: string;
	  }
	| { readonly state: 'needs_answer'; readonly summary: string; readonly row_id: string }
	| { readonly state: 'stopped'; readonly summary: string; readonly row_id: string | null };

export type Task = {
	/** The session it runs in. */
	readonly id: string;
	/** Which task this is: one given to the same session again is another. */
	readonly nth: number;
	/** The tool call that waits for its answer. */
	readonly hold: string | null;
	/** The rows told of already: what it asked to confirm, and its question, reply or stop. */
	readonly asked: string | null;
	readonly told: string | null;
	readonly seen: 'sent' | 'running';
	readonly read: 'none' | 'reading';
};
export type Desk = {
	readonly tasks: readonly Task[];
	/** The tasks given so far. */
	readonly given: number;
	/** Whether the sessions off the screen are read every `READ_MS`. */
	readonly polls: boolean;
};
/** What a session shows that the person is told. */
export type News = Exclude<NorbiusSnapshot, { readonly state: 'idle' | 'working' }>;
export const NO_TASKS: Desk = { tasks: [], given: 0, polls: false };

export type TaskEvent =
	| {
			readonly kind: 'given';
			readonly id: string;
			readonly call: string;
			readonly mode: VoiceModelMode;
			readonly running: boolean;
	  }
	| { readonly kind: 'stopped'; readonly id: string }
	| { readonly kind: 'hold_over'; readonly call: string; readonly answer: 'now' | 'later' }
	/** The list of sessions shows its session, `age` after it was given. */
	| {
			readonly kind: 'listed';
			readonly id: string;
			readonly running: boolean;
			readonly age: number;
	  }
	| { readonly kind: 'read_due' }
	/** Its session was read, on the screen or (`by`) for the task that asked. */
	| {
			readonly kind: 'shown';
			readonly id: string;
			readonly by: number | 'screen';
			readonly snap: NorbiusSnapshot;
			/** When a note may bring its news, and when the answer to a tool call that waits. */
			readonly note: 'now' | 'later' | 'never';
			readonly answer: 'now' | 'later';
	  }
	/** Another session is on the screen, or none. */
	| { readonly kind: 'screen' }
	| { readonly kind: 'forget' };

export type TaskTodo =
	| { readonly do: 'start_hold' | 'clear_hold'; readonly call: string }
	| {
			readonly do: 'answer_given' | 'answer_still' | 'answer_stopped';
			readonly call: string;
			readonly id: string;
	  }
	| { readonly do: 'start_reads' | 'stop_reads' }
	| { readonly do: 'read'; readonly id: string; readonly nth: number }
	| { readonly do: 'show'; readonly id: string; readonly snap: NorbiusSnapshot }
	| { readonly do: 'chime'; readonly as: 'input' | 'complete' }
	| {
			readonly do: 'answer';
			readonly when: 'now' | 'later';
			readonly call: string;
			readonly id: string;
			readonly news: News;
	  }
	| {
			readonly do: 'note';
			readonly when: 'now' | 'later';
			readonly id: string;
			readonly news: News;
	  };

export type DeskStep = { readonly desk: Desk; readonly todo: readonly TaskTodo[] };

/** The task once `snap` was told, and the news in it; `null` where it holds none. */
const newsIn = (
	task: Task,
	snap: NorbiusSnapshot
): { readonly task: Task; readonly news: News } | null => {
	switch (snap.state) {
		case 'needs_confirmation':
			return snap.row_id === task.asked
				? null
				: { task: { ...task, asked: snap.row_id }, news: snap };
		case 'needs_answer':
		case 'replied':
			return snap.row_id === task.told
				? null
				: { task: { ...task, told: snap.row_id }, news: snap };
		case 'stopped':
			return task.seen === 'running' && task.told === null
				? { task: { ...task, told: snap.row_id ?? 'stopped' }, news: snap }
				: null;
		case 'idle':
		case 'working':
			return null;
	}
};

const put = (desk: Desk, task: Task): Desk => ({
	...desk,
	tasks: desk.tasks.map((one) => (one.nth === task.nth ? task : one))
});
const clearHold = (task: Task | undefined): readonly TaskTodo[] =>
	task === undefined || task.hold === null ? [] : [{ do: 'clear_hold', call: task.hold }];
/** The task is stopped, or another takes its place: a tool call that waits for it waits no more, and hears so. */
const stop = (task: Task | undefined): readonly TaskTodo[] =>
	task === undefined || task.hold === null
		? []
		: [...clearHold(task), { do: 'answer_stopped', call: task.hold, id: task.id }];

/** Whether its session, off the screen, still has to be read: nothing of it was told that ends it, and nobody reads it. */
const owes = (task: Task, screen: string | null): boolean =>
	task.id !== screen && task.told === null && task.read === 'none';
const read = (desk: Desk, tasks: readonly Task[]): DeskStep => ({
	desk: tasks.reduce((now, task) => put(now, { ...task, read: 'reading' }), desk),
	todo: tasks.map(({ id, nth }) => ({ do: 'read', id, nth }))
});

const moved = (desk: Desk, event: TaskEvent, screen: string | null): DeskStep => {
	const stays: DeskStep = { desk, todo: [] };
	switch (event.kind) {
		case 'given': {
			const before = desk.tasks.find(({ id }) => id === event.id);
			const nth = desk.given + 1;
			// a duplex model is told by the answer to its call alone: it waits for the task
			const holds = event.mode === 'duplex';
			const task: Task = {
				id: event.id,
				nth,
				hold: holds ? event.call : null,
				asked: null,
				told: null,
				seen: event.running ? 'running' : 'sent',
				read: 'none'
			};
			return {
				desk: {
					...desk,
					given: nth,
					tasks:
						before === undefined
							? [...desk.tasks, task]
							: desk.tasks.map((one) => (one === before ? task : one))
				},
				todo: [
					...stop(before),
					holds
						? { do: 'start_hold', call: event.call }
						: { do: 'answer_given', call: event.call, id: event.id }
				]
			};
		}
		case 'stopped':
			return {
				desk: { ...desk, tasks: desk.tasks.filter(({ id }) => id !== event.id) },
				todo: stop(desk.tasks.find(({ id }) => id === event.id))
			};
		case 'hold_over': {
			const task = desk.tasks.find(({ hold }) => hold === event.call);
			if (task === undefined) return stays;
			// in a pause nobody hears that it still runs, and the answer would be spent: it waits on for the result
			if (event.answer === 'later') return { desk, todo: [{ do: 'start_hold', call: event.call }] };
			return {
				desk: put(desk, { ...task, hold: null }),
				todo: [{ do: 'answer_still', call: event.call, id: task.id }]
			};
		}
		case 'listed': {
			const task = desk.tasks.find(({ id }) => id === event.id);
			if (task === undefined) return stays;
			const seen: Task = event.running ? { ...task, seen: 'running' } : task;
			const ended =
				!event.running && (seen.seen === 'running' || event.age > UNSEEN_MS) && owes(seen, screen);
			return ended ? read(desk, [seen]) : { desk: put(desk, seen), todo: [] };
		}
		case 'read_due':
			return read(
				desk,
				desk.tasks.filter((task) => owes(task, screen))
			);
		case 'shown': {
			const task = desk.tasks.find(({ id, nth }) =>
				event.by === 'screen' ? id === event.id : nth === event.by
			);
			if (task === undefined) return stays;
			const { snap } = event;
			const seen: Task =
				event.by === 'screen'
					? task
					: {
							...task,
							read: 'none',
							seen: snap.state === 'working' ? 'running' : task.seen
						};
			const show: TaskTodo = { do: 'show', id: task.id, snap };
			const found = newsIn(seen, snap);
			if (found === null) return { desk: put(desk, seen), todo: [show] };
			const { news } = found;
			return {
				desk: put(desk, { ...found.task, hold: null }),
				todo: [
					show,
					...(news.state === 'stopped'
						? []
						: [{ do: 'chime', as: news.state === 'replied' ? 'complete' : 'input' } as const]),
					...clearHold(seen),
					...(seen.hold !== null
						? [{ do: 'answer', when: event.answer, call: seen.hold, id: task.id, news } as const]
						: event.note === 'never'
							? []
							: [{ do: 'note', when: event.note, id: task.id, news } as const])
				]
			};
		}
		case 'screen':
			return stays;
		case 'forget':
			return { desk: { ...desk, tasks: [] }, todo: desk.tasks.flatMap(clearHold) };
	}
};

/** Takes `event` in, with the session on the `screen`, and reads the others for as long as one of them owes news. */
export const stepDesk = (desk: Desk, event: TaskEvent, screen: string | null): DeskStep => {
	const next = moved(desk, event, screen);
	const polls = next.desk.tasks.some((task) => task.id !== screen && task.told === null);
	return polls === next.desk.polls
		? next
		: {
				desk: { ...next.desk, polls },
				todo: [...next.todo, { do: polls ? 'start_reads' : 'stop_reads' }]
			};
};
