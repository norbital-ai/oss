// Direct-import formal verification of production `voice-tasks.kernel.ts`: how each tool call of a call is answered.
// A model that hears of a task by the answer to its tool call alone gives two, the second while the first runs or once it
// is done, to another session or to the same. They reply and are read, the one sooner than the other; the person pauses,
// tasks are stopped, tool calls wait too long, and the call ends whenever it likes.
// Proves:
// 1. Every tool call waits, or was answered once.
// 2. The reply of every task is the answer to its call, in the order they are seen to end, unless the call had waited too
//    long and was told that it still runs.
// 3. A task that is stopped, or whose session is given another, answers its call as stopped.
// 4. In a pause no call is told that its task still runs, and a reply waits until it is over.
import {
	NO_TASKS,
	stepDesk,
	type Desk,
	type TaskEvent,
	type TaskTodo
} from './voice-tasks.kernel.ts';

type Id = 'a' | 'b';
type Answer = 'reply' | 'still' | 'stopped' | 'given';
const TASKS = 2;

let desk: Desk = NO_TASKS;
/** The task whose reply each session shows last; 0 for none. */
let replied: Readonly<Record<Id, number>> = { a: 0, b: 0 };
let pause: 'none' | 'on' = 'none';
/** How each tool call was answered, in order, and how those of tasks that ended should have been. */
let answers: readonly string[] = [];
let due: readonly string[] = [];
let over = false;
let wrong: 'nothing' | 'spent' = 'nothing';

const answer = (call: string, as: Answer) => {
	answers = [...answers, `${call} ${as}`];
};
const does = (todo: TaskTodo) => {
	switch (todo.do) {
		case 'answer_given':
			return answer(todo.call, 'given');
		case 'answer_stopped':
			return answer(todo.call, 'stopped');
		case 'answer_still':
			if (pause === 'on') wrong = 'spent';
			return answer(todo.call, 'still');
		case 'answer':
			if ((todo.when === 'later') !== (pause === 'on')) wrong = 'spent';
			return answer(todo.call, 'reply');
	}
};
const take = (event: TaskEvent) => {
	const next = stepDesk(desk, event, null);
	desk = next.desk;
	next.todo.forEach(does);
};
const taskOf = (id: Id) => desk.tasks.find((task) => task.id === id);
const isAnswered = (nth: number) => answers.some((one) => one.startsWith(`c${nth} `));
/** The call of a task that ends by `as` is owed that answer, if it still waits. */
const owes = (nth: number | undefined, as: Answer) => {
	if (nth !== undefined && !isAnswered(nth)) due = [...due, `c${nth} ${as}`];
};

export function give(id: Id) {
	if (over || desk.given === TASKS) return;
	owes(taskOf(id)?.nth, 'stopped');
	take({ kind: 'given', id, call: `c${desk.given + 1}`, mode: 'duplex', running: true });
}
export function sessionReplies(id: Id) {
	const task = taskOf(id);
	if (task !== undefined) replied = { ...replied, [id]: task.nth };
}
export function sessionIsRead(id: Id) {
	const task = taskOf(id);
	if (task === undefined) return;
	const isDone = replied[id] === task.nth;
	if (isDone) owes(task.nth, 'reply');
	take({
		kind: 'shown',
		id,
		by: task.nth,
		snap: isDone
			? { state: 'replied', summary: '', row_id: `r${task.nth}` }
			: { state: 'working', summary: '', row_id: null },
		note: 'never',
		answer: pause === 'on' ? 'later' : 'now'
	});
}
export function waitsTooLong(id: Id) {
	const hold = taskOf(id)?.hold;
	if (typeof hold === 'string')
		take({ kind: 'hold_over', call: hold, answer: pause === 'on' ? 'later' : 'now' });
}
export function stop(id: Id) {
	owes(taskOf(id)?.nth, 'stopped');
	take({ kind: 'stopped', id });
}
export function pauseOrResume() {
	pause = pause === 'on' ? 'none' : 'on';
}
export function callEnds() {
	over = true;
	take({ kind: 'forget' });
}

export function everyToolCallWaitsOrWasAnsweredOnce() {
	return Array.from({ length: desk.given }, (_, at) => `c${at + 1}`).every((call) => {
		const times = answers.filter((one) => one.startsWith(`${call} `)).length;
		const waits = desk.tasks.some(({ hold }) => hold === call);
		return waits ? times === 0 : times === 1 || (over && times === 0);
	});
}
/** In order; and no call is answered otherwise, but one that waited too long. */
export function aTaskThatEndsAnswersItsCall() {
	return answers.filter((one) => !one.endsWith(' still')).join() === due.join();
}
export function noAnswerIsSpentInAPause() {
	return wrong === 'nothing';
}
