// Direct-import formal verification of production `jobs.kernel.ts` on the board itself.
// Three jobs of one turn end in any order, and are collected by a waiter, taken by a step or left to the turn's close.
// Proves:
// 1. A step, and the close, take exactly the lines that wait, in the order their jobs ended, each once.
// 2. A waiter collects its own job, with the line of no other; a second one finds it gone.
// 3. A job still running stays on the board, and a line that comes after the close goes to the conversation.
import { closed, collected, lineGoes, takeLines, type Board } from './jobs.kernel.ts';

type Name = 'a' | 'b' | 'c';
const NAMES: readonly Name[] = ['a', 'b', 'c'];
type Event = { readonly does: 'ends' | 'is collected' | 'step' | 'closes'; readonly job: Name };

let history: readonly Event[] = [];
/** By the rules: the lines that wait, the jobs on the board, and who was told last, and of what. */
let lines: readonly Name[] = [];
let all: readonly Name[] = NAMES;
let over: readonly Name[] = [];
let open = true;
let answer = '';

const happens = (does: Event['does'], job: Name) => {
	history = [...history, { does, job }];
};
export function ends(job: Name) {
	if (history.length === 5 || over.includes(job)) return;
	happens('ends', job);
	over = [...over, job];
	answer = open ? 'board' : 'conversation';
	if (open) lines = [...lines, job];
}
/** A waiter waits for the job's result. */
export function isCollected(job: Name) {
	if (history.length === 5 || !open || !over.includes(job)) return;
	happens('is collected', job);
	answer = all.includes(job) ? `job ${job}` : 'gone';
	all = all.filter((one) => one !== job);
	lines = lines.filter((one) => one !== job);
}
const take = () => {
	answer = lines.map((one) => `line ${one}`).join();
	all = all.filter((one) => !lines.includes(one));
	lines = [];
};
export function stepTakes() {
	if (history.length === 5 || !open) return;
	happens('step', 'a');
	take();
}
export function turnCloses() {
	if (history.length === 5 || !open) return;
	happens('closes', 'a');
	open = false;
	take();
}

const lived = () => {
	const board: Board<string, string> = {
		state: 'open',
		all: new Map(NAMES.map((name) => [name, `job ${name}`])),
		lines: new Map()
	};
	let last = '';
	for (const { does, job } of history) {
		if (does === 'ends') last = lineGoes(board, job, `line ${job}`);
		else if (does === 'is collected') last = collected(board, job) ?? 'gone';
		else last = (does === 'step' ? takeLines(board) : closed(board)).join();
	}
	return { board, last };
};

export function everybodyIsToldWhatTheRulesSay() {
	return lived().last === answer;
}
export function theBoardHoldsWhatIsLeft() {
	const { board } = lived();
	return (
		board.state === (open ? 'open' : 'closed') &&
		[...board.all.keys()].join() === all.join() &&
		[...board.lines.keys()].join() === lines.join()
	);
}
