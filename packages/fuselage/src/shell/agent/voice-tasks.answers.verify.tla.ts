// Direct-import formal verification of production `voice-tasks.kernel.ts`: what each event does to the tasks of a call,
// answer by answer. Each case is the tasks a call follows and the session on the screen, what happens, where that leaves
// them and all that is done about it, in order, written here by hand. A case without `todo` does nothing.
import {
	HOLD_MS,
	NO_TASKS,
	READ_MS,
	stepDesk,
	UNSEEN_MS,
	type Desk,
	type NorbiusSnapshot,
	type Task,
	type TaskEvent,
	type TaskTodo
} from './voice-tasks.kernel.ts';

type Case = {
	readonly desk: Desk;
	/** The session on the screen. */
	readonly screen?: string;
	readonly event: TaskEvent;
	readonly to: Desk;
	readonly todo?: readonly TaskTodo[];
};

const A: Task = {
	id: 'a',
	nth: 1,
	hold: null,
	asked: null,
	told: null,
	seen: 'sent',
	read: 'none'
};
const B: Task = { ...A, id: 'b', nth: 2 };
const HELD: Task = { ...A, hold: 'c1' };
const RAN: Task = { ...A, seen: 'running' };
const READING: Task = { ...A, read: 'reading' };
const TOLD: Task = { ...A, told: 'r1' };
/** Tasks of which one, off the screen, owes news: it is read for. */
const owing = (...tasks: readonly Task[]): Desk => ({ tasks, given: tasks.length, polls: true });
/** Tasks that owe none, or that the screen shows. */
const settled = (...tasks: readonly Task[]): Desk => ({ tasks, given: tasks.length, polls: false });

const WORKING: NorbiusSnapshot = { state: 'working', summary: 'reads', row_id: 'r0' };
const NOTHING: NorbiusSnapshot = { state: 'idle', summary: 'idle', row_id: 'r0' };
const REPLY = { state: 'replied', summary: '12 sales', row_id: 'r1' } as const;
const SECOND = { state: 'replied', summary: '14 sales', row_id: 'r2' } as const;
const CONFIRM = {
	state: 'needs_confirmation',
	summary: 'save',
	action: 'save',
	row_id: 'r1'
} as const;
const QUESTION = { state: 'needs_answer', summary: 'which?', row_id: 'r1' } as const;
const STOPPED = { state: 'stopped', summary: 'stopped', row_id: null } as const;

const given = (change: Partial<Extract<TaskEvent, { kind: 'given' }>>): TaskEvent => ({
	kind: 'given',
	id: 'a',
	call: 'c1',
	mode: 'async',
	running: false,
	...change
});
const listed = (running: boolean, age: number): TaskEvent => ({
	kind: 'listed',
	id: 'a',
	running,
	age
});
const shown = (
	by: number | 'screen',
	snap: NorbiusSnapshot,
	note: 'now' | 'later' | 'never' = 'now',
	answer: 'now' | 'later' = 'now'
): TaskEvent => ({ kind: 'shown', id: 'a', by, snap, note, answer });
const show = (snap: NorbiusSnapshot): TaskTodo => ({ do: 'show', id: 'a', snap });
const reads = (id: string, nth: number): TaskTodo => ({ do: 'read', id, nth });
const START: TaskTodo = { do: 'start_reads' };
const STOP: TaskTodo = { do: 'stop_reads' };
const DONE: TaskTodo = { do: 'chime', as: 'complete' };
const ASKS: TaskTodo = { do: 'chime', as: 'input' };

const CASES = {
	// a task is given
	'the first task of a call': {
		desk: NO_TASKS,
		event: given({}),
		to: owing(A),
		todo: [{ do: 'answer_given', call: 'c1', id: 'a' }, START]
	},
	'a task in the session on the screen': {
		desk: NO_TASKS,
		screen: 'a',
		event: given({ running: true }),
		to: settled(RAN),
		todo: [{ do: 'answer_given', call: 'c1', id: 'a' }]
	},
	'the first task, to a model told by answers alone': {
		desk: NO_TASKS,
		event: given({ mode: 'duplex' }),
		to: owing(HELD),
		todo: [{ do: 'start_hold', call: 'c1' }, START]
	},
	'a second task, to such a model': {
		desk: owing(HELD),
		event: given({ id: 'b', call: 'c2', mode: 'duplex' }),
		to: owing(HELD, { ...B, hold: 'c2' }),
		todo: [{ do: 'start_hold', call: 'c2' }]
	},
	'a task after one that was told of, to such a model': {
		desk: settled(TOLD),
		event: given({ id: 'b', call: 'c2', mode: 'duplex' }),
		to: owing(TOLD, { ...B, hold: 'c2' }),
		todo: [{ do: 'start_hold', call: 'c2' }, START]
	},
	'a task given to the same session takes the place of the one before': {
		desk: owing({ ...HELD, asked: 'r0', read: 'reading' }, B),
		event: given({ call: 'c3', mode: 'duplex' }),
		to: { ...owing({ ...HELD, nth: 3, hold: 'c3' }, B), given: 3 },
		todo: [
			{ do: 'clear_hold', call: 'c1' },
			{ do: 'answer_stopped', call: 'c1', id: 'a' },
			{ do: 'start_hold', call: 'c3' }
		]
	},
	'a session that was told of owes news again': {
		desk: settled(TOLD),
		event: given({ call: 'c2' }),
		to: { ...owing({ ...A, nth: 2 }), given: 2 },
		todo: [{ do: 'answer_given', call: 'c2', id: 'a' }, START]
	},
	// it is stopped, or its call waited too long
	'the only task is stopped': {
		desk: owing(HELD),
		event: { kind: 'stopped', id: 'a' },
		to: { ...NO_TASKS, given: 1 },
		todo: [{ do: 'clear_hold', call: 'c1' }, { do: 'answer_stopped', call: 'c1', id: 'a' }, STOP]
	},
	'one of two is stopped': {
		desk: owing(A, B),
		event: { kind: 'stopped', id: 'a' },
		to: { ...owing(B), given: 2 }
	},
	'a session that runs no task of the call is stopped': {
		desk: owing(A),
		event: { kind: 'stopped', id: 'b' },
		to: owing(A)
	},
	'a tool call waited long enough': {
		desk: owing(HELD),
		event: { kind: 'hold_over', call: 'c1', answer: 'now' },
		to: owing(A),
		todo: [{ do: 'answer_still', call: 'c1', id: 'a' }]
	},
	'a tool call waited long enough, in a pause': {
		desk: owing(HELD),
		event: { kind: 'hold_over', call: 'c1', answer: 'later' },
		to: owing(HELD),
		todo: [{ do: 'start_hold', call: 'c1' }]
	},
	'a tool call that waits no more': {
		desk: owing(A),
		event: { kind: 'hold_over', call: 'c1', answer: 'later' },
		to: owing(A)
	},
	// the list shows its session
	'it runs': { desk: owing(A), event: listed(true, 9_000), to: owing(RAN) },
	'it ran and runs no more': {
		desk: owing(RAN),
		event: listed(false, 0),
		to: owing({ ...RAN, read: 'reading' }),
		todo: [reads('a', 1)]
	},
	'it was never seen to run, and is young': {
		desk: owing(A),
		event: listed(false, 1_500),
		to: owing(A)
	},
	'it was never seen to run, and is old enough to have': {
		desk: owing(A),
		event: listed(false, 1_501),
		to: owing(READING),
		todo: [reads('a', 1)]
	},
	'it is being read': { desk: owing(READING), event: listed(false, 9_000), to: owing(READING) },
	'it was told of': { desk: settled(TOLD), event: listed(false, 9_000), to: settled(TOLD) },
	'the screen shows it': {
		desk: settled(RAN),
		screen: 'a',
		event: listed(false, 9_000),
		to: settled(RAN)
	},
	'the screen shows it running': {
		desk: settled(A),
		screen: 'a',
		event: listed(true, 9_000),
		to: settled(RAN)
	},
	'a session that runs no task of the call': {
		desk: owing(B),
		event: listed(true, 9_000),
		to: owing(B)
	},
	// the sessions off the screen are read
	'two owe news': {
		desk: owing(A, B),
		event: { kind: 'read_due' },
		to: owing(READING, { ...B, read: 'reading' }),
		todo: [reads('a', 1), reads('b', 2)]
	},
	'one is on the screen, one is being read, one was told of': {
		desk: owing(A, { ...B, read: 'reading' }, { ...TOLD, id: 'c', nth: 3 }),
		screen: 'a',
		event: { kind: 'read_due' },
		to: owing(A, { ...B, read: 'reading' }, { ...TOLD, id: 'c', nth: 3 })
	},
	// what its session shows
	'it works': {
		desk: owing(READING, B),
		event: shown(1, WORKING),
		to: owing(RAN, B),
		todo: [show(WORKING)]
	},
	'nothing yet': {
		desk: owing(READING),
		event: shown(1, NOTHING),
		to: owing(A),
		todo: [show(NOTHING)]
	},
	'it replied, and nobody speaks': {
		desk: owing(READING),
		event: shown(1, REPLY),
		to: settled(TOLD),
		todo: [show(REPLY), DONE, { do: 'note', when: 'now', id: 'a', news: REPLY }, STOP]
	},
	'it replied while someone speaks': {
		desk: owing(READING, B),
		event: shown(1, REPLY, 'later'),
		to: owing(TOLD, B),
		todo: [show(REPLY), DONE, { do: 'note', when: 'later', id: 'a', news: REPLY }]
	},
	'it replied after its tool call was answered': {
		desk: owing(READING),
		event: shown(1, REPLY, 'never'),
		to: settled(TOLD),
		todo: [show(REPLY), DONE, STOP]
	},
	'it replied to a tool call that waits': {
		desk: owing({ ...HELD, read: 'reading' }),
		event: shown(1, REPLY, 'never'),
		to: settled(TOLD),
		todo: [
			show(REPLY),
			DONE,
			{ do: 'clear_hold', call: 'c1' },
			{ do: 'answer', when: 'now', call: 'c1', id: 'a', news: REPLY },
			STOP
		]
	},
	'it asks to confirm in a pause, and its tool call waits': {
		desk: owing({ ...HELD, read: 'reading' }),
		event: shown(1, CONFIRM, 'never', 'later'),
		to: owing({ ...A, asked: 'r1' }),
		todo: [
			show(CONFIRM),
			ASKS,
			{ do: 'clear_hold', call: 'c1' },
			{ do: 'answer', when: 'later', call: 'c1', id: 'a', news: CONFIRM }
		]
	},
	'the screen shows its reply': {
		desk: settled(A),
		screen: 'a',
		event: shown('screen', REPLY),
		to: settled(TOLD),
		todo: [show(REPLY), DONE, { do: 'note', when: 'now', id: 'a', news: REPLY }]
	},
	'the screen shows it work': {
		desk: settled(A),
		screen: 'a',
		event: shown('screen', WORKING),
		to: settled(A),
		todo: [show(WORKING)]
	},
	'the screen shows a reply it told': {
		desk: settled(TOLD),
		screen: 'a',
		event: shown('screen', REPLY),
		to: settled(TOLD),
		todo: [show(REPLY)]
	},
	'the screen shows a second reply': {
		desk: settled(TOLD),
		screen: 'a',
		event: shown('screen', SECOND),
		to: settled({ ...TOLD, told: 'r2' }),
		todo: [show(SECOND), DONE, { do: 'note', when: 'now', id: 'a', news: SECOND }]
	},
	'it asks to confirm': {
		desk: owing(READING),
		event: shown(1, CONFIRM),
		to: owing({ ...A, asked: 'r1' }),
		todo: [show(CONFIRM), ASKS, { do: 'note', when: 'now', id: 'a', news: CONFIRM }]
	},
	'it still asks to confirm': {
		desk: owing({ ...READING, asked: 'r1' }),
		event: shown(1, CONFIRM),
		to: owing({ ...A, asked: 'r1' }),
		todo: [show(CONFIRM)]
	},
	'it asks a question': {
		desk: owing(READING),
		event: shown(1, QUESTION),
		to: settled(TOLD),
		todo: [show(QUESTION), ASKS, { do: 'note', when: 'now', id: 'a', news: QUESTION }, STOP]
	},
	'it still asks its question': {
		desk: settled(TOLD),
		screen: 'a',
		event: shown('screen', QUESTION),
		to: settled(TOLD),
		todo: [show(QUESTION)]
	},
	'it was stopped': {
		desk: owing({ ...RAN, read: 'reading' }),
		event: shown(1, STOPPED),
		to: settled({ ...RAN, told: 'stopped' }),
		todo: [show(STOPPED), { do: 'note', when: 'now', id: 'a', news: STOPPED }, STOP]
	},
	'it was stopped before, and this task never ran': {
		desk: owing(READING),
		event: shown(1, STOPPED),
		to: owing(A),
		todo: [show(STOPPED)]
	},
	'it was stopped after its reply was told': {
		desk: settled({ ...RAN, told: 'r1' }),
		screen: 'a',
		event: shown('screen', STOPPED),
		to: settled({ ...RAN, told: 'r1' }),
		todo: [show(STOPPED)]
	},
	'a read for the task before': {
		desk: owing({ ...A, nth: 2 }),
		event: shown(1, REPLY),
		to: owing({ ...A, nth: 2 })
	},
	'the screen shows a session without a task': {
		desk: owing(B),
		screen: 'a',
		event: shown('screen', REPLY),
		to: owing(B)
	},
	// another session comes to the screen, or the call ends
	'its session comes to the screen': {
		desk: owing(A),
		screen: 'a',
		event: { kind: 'screen' },
		to: settled(A),
		todo: [STOP]
	},
	'its session leaves the screen': {
		desk: settled(A),
		event: { kind: 'screen' },
		to: owing(A),
		todo: [START]
	},
	'the call ends': {
		desk: owing(HELD, B),
		event: { kind: 'forget' },
		to: { ...NO_TASKS, given: 2 },
		todo: [{ do: 'clear_hold', call: 'c1' }, STOP]
	},
	'the call ends without a task': { desk: NO_TASKS, event: { kind: 'forget' }, to: NO_TASKS }
} satisfies Readonly<Record<string, Case>>;

const FIRST = 'the first task of a call';
let at: keyof typeof CASES = FIRST;
export function look(next: keyof typeof CASES) {
	if (at === FIRST) at = next;
}

const isSame = (a: unknown, b: unknown): boolean => {
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b;
	const [one, other] = [Object.entries(a), new Map(Object.entries(b))];
	return (
		one.length === other.size &&
		one.every(([key, value]) => other.has(key) && isSame(value, other.get(key)))
	);
};

export function theTasksAreWhereTheyShouldBe() {
	const { desk, event, screen, to }: Case = CASES[at];
	return isSame(stepDesk(desk, event, screen ?? null).desk, to);
}

export function thisIsDoneAboutThemAndNothingElse() {
	const { desk, event, screen, todo = [] }: Case = CASES[at];
	return isSame(stepDesk(desk, event, screen ?? null).todo, todo);
}

/** A call follows no task as it starts; one waits 25 s for its answer, and the sessions are read every 3 s. */
export function aCallStartsWithoutTasks() {
	const { desk }: Case = CASES[at];
	return (
		desk.given >= NO_TASKS.given &&
		NO_TASKS.given === 0 &&
		NO_TASKS.tasks.length === 0 &&
		!NO_TASKS.polls &&
		HOLD_MS === 25_000 &&
		READ_MS === 3_000 &&
		UNSEEN_MS === 1_500
	);
}
