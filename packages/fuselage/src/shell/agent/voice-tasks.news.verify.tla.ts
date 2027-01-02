// Direct-import formal verification of production `voice-tasks.kernel.ts`: what a session says, and how it is told.
// A model that takes notes gives a session one task, and then another. The session asks to confirm, asks a question,
// replies or is stopped; the screen shows it or a read does, the same thing again and again, and a read that was asked for
// the first task answers during the second. `told` is every row the person was told of.
// Proves:
// 1. What a session says is told once, whoever shows it first, and as soon as it is shown.
// 2. Work that goes on is never told, nor a stop of a task that was not seen to run.
// 3. What a read for the task before brings is not taken for news of this one.
import {
	NO_TASKS,
	stepDesk,
	type Desk,
	type NorbiusSnapshot,
	type TaskEvent,
	type TaskTodo
} from './voice-tasks.kernel.ts';

type Says = 'working' | 'confirm' | 'question' | 'reply' | 'stop';

let desk: Desk = NO_TASKS;
let says: Says = 'working';
let screen: 'a' | null = null;
let reading: readonly number[] = [];
let told: readonly string[] = [];
let wrong: 'nothing' | 'twice' | 'kept back' | 'no news' = 'nothing';

const row = (nth: number): string => `${nth} ${says}`;
const snapOf = (nth: number): NorbiusSnapshot => {
	const at = { summary: '', row_id: row(nth) };
	switch (says) {
		case 'confirm':
			return { state: 'needs_confirmation', action: '', ...at };
		case 'question':
			return { state: 'needs_answer', ...at };
		case 'reply':
			return { state: 'replied', ...at };
		case 'stop':
			return { state: 'stopped', ...at };
		case 'working':
			return { state: 'working', ...at };
	}
};
const does = (todo: TaskTodo) => {
	if (todo.do === 'read') reading = [...reading, todo.nth].sort();
	if (todo.do !== 'note') return;
	const one = todo.news.row_id ?? 'stopped';
	if (told.includes(one)) wrong = 'twice';
	told = [...told, one].sort();
};
const take = (event: TaskEvent) => {
	const next = stepDesk(desk, event, screen);
	desk = next.desk;
	next.todo.forEach(does);
};
/** Its session is shown, for the task that is on or for the one before. */
const shows = (by: number | 'screen') => {
	const task = desk.tasks[0];
	if (task === undefined) return;
	const mine = by === 'screen' || by === task.nth;
	const before = told.length;
	const due =
		mine &&
		says !== 'working' &&
		!told.includes(row(task.nth)) &&
		(says !== 'stop' || (task.seen === 'running' && task.told === null));
	take({
		kind: 'shown',
		id: 'a',
		by,
		snap: snapOf(mine ? task.nth : 1),
		note: 'now',
		answer: 'now'
	});
	if (told.length > before && !due) wrong = 'no news';
	if (told.length === before && due) wrong = 'kept back';
};

export function give() {
	if (desk.given === 2) return;
	says = 'working';
	take({
		kind: 'given',
		id: 'a',
		call: 'c',
		mode: 'async',
		running: false
	});
}
/** A session goes on from what it asked, and ends with its reply or a stop. */
export function goesOn(to: 'confirm' | 'question' | 'reply' | 'stop') {
	if (desk.given === 0 || says === 'reply' || says === 'stop' || says === to) return;
	if (says === 'question' && to !== 'reply') return;
	says = to;
}
export function list() {
	take({ kind: 'listed', id: 'a', running: says === 'working', age: 2_000 });
	if (screen === 'a') shows('screen');
}
export function readAnswers(nth: 1 | 2) {
	if (!reading.includes(nth)) return;
	reading = reading.filter((one) => one !== nth);
	shows(nth);
}
export function look(at: 'a' | null) {
	if (at === screen) return;
	screen = at;
	take({ kind: 'screen' });
}

export function whatASessionSaysIsToldOnce() {
	return wrong !== 'twice';
}
export function newsIsToldAsSoonAsItIsShown() {
	return wrong !== 'kept back';
}
export function nothingElseIsToldAsNews() {
	return wrong !== 'no news';
}
/** The desk knows what it told of its task, and nothing that it did not. */
export function aTaskRemembersWhatItTold() {
	return desk.tasks.every(
		({ asked, told: last }) =>
			(asked === null || told.includes(asked)) && (last === null || told.includes(last))
	);
}
