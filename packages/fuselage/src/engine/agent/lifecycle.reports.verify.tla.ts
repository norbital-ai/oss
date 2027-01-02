// Direct-import formal verification of production `lifecycle.kernel.ts` on the turns whose end another hears of.
// One conversation: a sub-agent's, a system agent's task, or a person's. Its turns end with an answer, a question, a
// failure, a card that waits for the person, or nothing said; or stop midway, for another process to go on from. Somebody
// stops it while it runs, which cuts its turn and is then told, or once the turn settled, before that turn's own end is
// told or after: each is heard at any moment.
// Proves, over every interleaving:
// 1. Each end that leaves the conversation is heard once by its parent or its starter, and a stop once as a stop. A turn
//    that had settled is heard as it ended, though a stop came before its word; its card, which that stop declined, is the
//    stop itself.
// 2. The end of a turn that was stopped, or that another goes on from, is heard by nobody; a person's conversation has
//    nobody to hear it.
// 3. What is heard is how the turn ended, in the words of `TaskEnd`.
// Assumed: one statement takes a conversation out of `running`, the turn's or the stop's, and nobody writes to one while
// an end of it is told.
import { asks, hearsOf, stateOf, type Left } from './lifecycle.kernel.ts';

type Ending = 'an answer' | 'a question' | 'a failure' | 'a card' | 'nothing';
type Kind = 'a sub-agent' | 'a task' | 'a sub-agent task' | 'a person';
/** How each ending reads to whoever hears it. */
const SAYS = {
	'an answer': 'completed',
	'a question': 'question',
	'a failure': 'error',
	'a card': 'confirm',
	nothing: 'error'
} as const satisfies Record<Ending, string>;
const REPLIES = {
	'an answer': { meta: { tag: 'reply' } },
	'a question': { meta: { tag: 'reply', asked: true } },
	'a failure': { meta: { tag: 'failed' } },
	'a card': null,
	nothing: null
} as const;
const HEARS = {
	'a sub-agent': 'Parent p',
	'a task': 'Starter',
	'a sub-agent task': 'Parent p',
	'a person': 'Nobody'
} as const satisfies Record<Kind, string>;

let kind: 'none' | Kind = 'none';
let status: 'idle' | 'running' | 'stopped' = 'idle';
let turn: 'none' | 'works' = 'none';
/** Ends on their way to be told: a turn's own (`cut`: it was stopped, or went with its process), and a stop's. */
let own: 'none' | 'cut' | Ending = 'none';
let stop: 'none' | 'on its way' = 'none';
/** What the last end that left the conversation should read as, and what was heard of it. */
let due: 'none' | 'cancelled' | (typeof SAYS)[Ending] = 'none';
let heard: readonly string[] = [];
let heardAstray = false;

const hears = (said: Ending | 'cut', left: Left) => {
	const hearer = hearsOf(
		{
			parent: kind === 'a sub-agent' || kind === 'a sub-agent task' ? 'p' : null,
			task: kind === 'a task' || kind === 'a sub-agent task',
			status
		},
		left
	);
	if (hearer._tag === 'Nobody') return;
	const who = hearer._tag === 'Parent' ? `Parent ${hearer.parent}` : hearer._tag;
	if (kind === 'none' || who !== HEARS[kind]) heardAstray = true;
	const stopped = status === 'stopped';
	heard = [
		...heard,
		stateOf(said === 'cut' ? null : REPLIES[said], said === 'a card' && !stopped, stopped)
	];
};

export function isOf(as: Kind) {
	if (kind === 'none') kind = as;
}
/** Somebody writes to it, which reopens a stopped one. */
export function turnBegins() {
	if (kind === 'none' || turn !== 'none' || own !== 'none' || stop !== 'none') return;
	turn = 'works';
	status = 'running';
	due = 'none';
	heard = [];
}
export function turnEnds(as: Ending) {
	if (turn === 'none') return;
	turn = 'none';
	status = 'idle';
	own = as;
	due = SAYS[as];
}
/** It broke before it could settle, or its process closes: the conversation reads `running` until another goes on. */
export function turnIsCutOff() {
	if (turn === 'none') return;
	turn = 'none';
	own = 'cut';
}
/** A stop declines a card that waits. One that finds the conversation settled has no end of its own to tell. */
export function isStopped() {
	if (kind === 'none' || status === 'stopped') return;
	if (status === 'running') {
		if (turn === 'works') own = 'cut';
		turn = 'none';
		stop = 'on its way';
		due = 'cancelled';
	} else if (own === 'a card' || own === 'nothing') due = 'cancelled';
	status = 'stopped';
}

export function turnsOwnEndIsTold() {
	if (own === 'none') return;
	hears(own, own === 'cut' ? 'cut' : 'settled');
	own = 'none';
}
export function stopIsTold() {
	if (stop === 'none') return;
	stop = 'none';
	hears('cut', 'stopped');
}

export function eachEndIsHeardOnceAsItWas() {
	const told = own === 'none' && stop === 'none' && turn === 'none';
	const expected = kind === 'a person' || due === 'none' ? [] : [due];
	return (
		!heardAstray &&
		heard.length <= expected.length &&
		heard.every((said) => said === expected[0]) &&
		(!told || heard.length === expected.length)
	);
}

/** A question is a reply that asks; a failure that carries one asks nobody. */
export function onlyAReplyAsks() {
	const words = own === 'none' || own === 'cut' ? null : REPLIES[own];
	return (
		asks(words) === (own === 'a question') &&
		!asks({ meta: { tag: 'failed', asked: true } }) &&
		!asks({ meta: null })
	);
}
