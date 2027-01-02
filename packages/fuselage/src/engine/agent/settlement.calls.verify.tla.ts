// Direct-import formal verification of production `settlement.kernel.ts`, its answers one by one.
// A transcript of two replies that made calls of the same ids, as some models number theirs, with any of the rows that
// answer them; and the one thing that is open in a transcript beside whatever a later pass would settle.
// Proves:
// 1. Exactly the calls of the replies a model is shown that have no row are answered, each for its own reply and turn,
//    in the order the replies made them; what a person, the system or an old prompt wrote calls nothing.
// 2. What is open is settled in one order: open rows, cards without a call, cards, approved cards, then calls.
import { nextPass, unanswered, type Pass } from './settlement.kernel.ts';

type Row = Parameters<typeof nextPass>[0][number];

type Open = 'reply' | 'call' | 'bare card' | 'card' | 'approved' | 'nothing';

/** Which of the four calls a row answers: two replies, two calls each. */
const NONE: readonly boolean[] = [false, false, false, false];
let answered = NONE;
let shows: 'both' | 'the second' = 'both';
let open: Open = 'nothing';
let closed = false;
let running = false;

export function rowAnswers(call: 0 | 1 | 2 | 3) {
	if (open !== 'nothing') return;
	answered = answered.map((has, at) => has || at === call);
}
/** A reply before a checkpoint is not shown: what it left unanswered is asked of nobody. */
export function checkpoint() {
	shows = 'the second';
}

const CALLS = [
	{ id: 'call_0', name: 'read', assistant: 'first', turn: 'turn 1' },
	{ id: 'call_1', name: 'save', assistant: 'first', turn: 'turn 1' },
	{ id: 'call_0', name: 'look', assistant: 'second', turn: null },
	{ id: 'call_1', name: 'read', assistant: 'second', turn: null }
];
const made = (assistant: string) =>
	CALLS.flatMap((call) => (call.assistant === assistant ? [{ id: call.id, name: call.name }] : []));
const row = { state: null, meta: null, turn: null };
const FIRST: Row = {
	...row,
	id: 'first',
	role: 'assistant',
	content: { toolCalls: made('first') },
	turn: 'turn 1'
};
const SECOND: Row = {
	...row,
	id: 'second',
	role: 'assistant',
	content: { toolCalls: made('second') }
};
/** None of these calls anything, whatever it holds. */
const OTHERS: readonly Row[] = [
	{ ...row, id: 'asked', role: 'user', content: { toolCalls: made('first') } },
	{ ...row, id: 'noted', role: 'system', content: {} },
	{ ...row, id: 'prompt', role: 'user', content: 'a bare prompt' },
	{ ...row, id: 'bare', role: 'assistant', content: 'a bare answer' },
	{ ...row, id: 'empty', role: 'assistant', content: null },
	{ ...row, id: 'plain', role: 'assistant', content: {} },
	{ ...row, id: 'came in', role: null, content: null }
];
const answers = (): readonly Row[] =>
	CALLS.flatMap(({ id, assistant }, at) =>
		answered[at] === true
			? [{ ...row, id: `answer ${at}`, role: 'tool' as const, content: { id, assistant } }]
			: []
	);
const written = ({ id, name, assistant, turn }: (typeof CALLS)[number]) =>
	`${assistant}/${id}/${name}/${turn ?? 'no turn'}`;

export function exactlyTheCallsWithoutARowAreAnswered() {
	const shown = shows === 'both' ? [FIRST, ...OTHERS, SECOND] : [...OTHERS, SECOND];
	const due = CALLS.filter(
		({ assistant }, at) => answered[at] === false && (shows === 'both' || assistant === 'second')
	);
	const open = unanswered([FIRST, ...OTHERS, SECOND, ...answers()], shown);
	return open.map(written).join() === due.map(written).join();
}

const card = (state: string, tag: string | null): Row => ({
	...row,
	id: state,
	role: 'tool',
	content: { id: 'x', assistant: 'first' },
	state,
	meta: tag === null ? null : { tag }
});
/** In the order they are settled, each with what its pass is while nothing was closed yet and no call runs here. */
const OPEN: readonly (readonly [open: Open, row: Row, pass: Pass])[] = [
	['reply', { ...FIRST, state: 'streaming' }, 'close'],
	['call', card('running', null), 'close'],
	['bare card', card('approved', 'output'), 'corrupt'],
	['card', card('confirm', 'confirm'), 'decline'],
	['approved', card('approved', 'confirm'), 'warn'],
	['nothing', card('consumed', null), 'answer']
];
export function isOpen(as: Open, closedBefore: boolean, runsHere: boolean) {
	answered = NONE;
	shows = 'both';
	open = as;
	closed = closedBefore;
	running = runsHere;
}

/** Beside everything that is settled after it, in any order of the rows. */
export function whatIsOpenIsSettledInOrder() {
	const from = OPEN.findIndex(([as]) => as === open);
	const pass = OPEN[from]?.[2];
	const due = pass === 'close' && closed ? 'stuck' : pass === 'warn' && running ? 'wait' : pass;
	const rows = OPEN.slice(from).map(([, one]) => one);
	return (
		nextPass(rows, { closed, running }) === due &&
		nextPass(rows.toReversed(), { closed, running }) === due
	);
}
