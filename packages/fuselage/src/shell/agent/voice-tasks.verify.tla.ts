// Direct-import formal verification of production `voice-tasks.kernel.ts`: the timers of a call's tasks.
// A model that is told of a task by the answer to its tool call alone gives two, to two sessions or to one twice. They
// run and reply, one of the sessions is on the screen or neither is; tasks are stopped, tool calls wait too long, and the
// call ends whenever it likes. `holds`, `reads` and `reading` are what the page holds, as `voice.svelte.ts` does what it
// is told. What a session says is `voice-tasks.news.verify.tla.ts`, and how each tool call is answered
// `voice-tasks.calls.verify.tla.ts`.
// Proves:
// 1. A tool call's timer runs for as long as the call waits, and is cleared or runs out once.
// 2. The sessions off the screen are read every so often for exactly as long as one of them owes news.
// 3. A session is read once at a time.
// 4. A call that ends leaves no timer and no task, and nothing that comes late starts one.
import {
	NO_TASKS,
	stepDesk,
	type Desk,
	type TaskEvent,
	type TaskTodo
} from './voice-tasks.kernel.ts';

type Id = 'a' | 'b';

let desk: Desk = NO_TASKS;
let replied: Readonly<Record<Id, 'no' | 'yes'>> = { a: 'no', b: 'no' };
let screen: 'a' | null = null;
/** The tool calls whose timer runs, the timer that reads, and the tasks whose read was not answered yet. */
let holds: readonly string[] = [];
let reads: 'none' | 'running' = 'none';
let reading: readonly number[] = [];
let over = false;
let wrong: 'nothing' | 'twice' | 'stray' = 'nothing';

const does = (todo: TaskTodo) => {
	switch (todo.do) {
		case 'start_hold':
			if (holds.includes(todo.call)) wrong = 'twice';
			holds = [...holds, todo.call].sort();
			return;
		case 'clear_hold':
			if (!holds.includes(todo.call)) wrong = 'stray';
			holds = holds.filter((call) => call !== todo.call);
			return;
		case 'start_reads':
			if (reads === 'running') wrong = 'twice';
			reads = 'running';
			return;
		case 'stop_reads':
			if (reads === 'none') wrong = 'stray';
			reads = 'none';
			return;
		case 'read':
			if (reading.includes(todo.nth)) wrong = 'twice';
			reading = [...reading, todo.nth].sort();
	}
};
const take = (event: TaskEvent) => {
	const next = stepDesk(desk, event, screen);
	desk = next.desk;
	next.todo.forEach(does);
};

export function give(id: Id) {
	if (over || desk.given === 2) return;
	replied = { ...replied, [id]: 'no' };
	take({
		kind: 'given',
		id,
		call: desk.given === 0 ? 'c1' : 'c2',
		mode: 'duplex',
		running: true
	});
}
export function sessionReplies(id: Id) {
	if (desk.tasks.some((task) => task.id === id)) replied = { ...replied, [id]: 'yes' };
}
export function readsAreDue() {
	if (reads === 'running') take({ kind: 'read_due' });
}
export function readAnswers(nth: 1 | 2) {
	if (!reading.includes(nth)) return;
	reading = reading.filter((one) => one !== nth);
	const id = desk.tasks.find((task) => task.nth === nth)?.id === 'b' ? 'b' : 'a';
	take({
		kind: 'shown',
		id,
		by: nth,
		snap:
			replied[id] === 'yes'
				? { state: 'replied', summary: '', row_id: `r${nth}` }
				: { state: 'working', summary: '', row_id: null },
		note: 'never',
		answer: 'now'
	});
}
export function holdRunsOut(call: 'c1' | 'c2') {
	if (!holds.includes(call)) return;
	holds = holds.filter((one) => one !== call);
	take({ kind: 'hold_over', call, answer: 'now' });
}
export function stop(id: Id) {
	take({ kind: 'stopped', id });
}
export function look(at: 'a' | null) {
	if (at === screen) return;
	screen = at;
	take({ kind: 'screen' });
}
export function callEnds() {
	over = true;
	take({ kind: 'forget' });
}

export function aToolCallWaitsForAsLongAsItsTimerRuns() {
	const waiting = desk.tasks.flatMap(({ hold }) => (hold === null ? [] : [hold]));
	return wrong === 'nothing' && waiting.sort().join() === holds.join();
}

export function sessionsAreReadForAsLongAsOneOwesNews() {
	const owes = desk.tasks.some((task) => task.id !== screen && task.told === null);
	return (reads === 'running') === owes && desk.polls === owes;
}

export function aSessionIsReadOnceAtATime() {
	return desk.tasks.every((task) => (task.read === 'reading') === reading.includes(task.nth));
}

export function aCallThatEndsLeavesNothing() {
	return !over || (desk.tasks.length === 0 && holds.length === 0 && reads === 'none');
}
