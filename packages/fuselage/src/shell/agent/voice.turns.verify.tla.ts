// Direct-import formal verification of production `voice.kernel.ts`: what a person who holds to talk says, and what of it
// the host takes in.
// They hold, speak, let go and hold again as fast as they like, or pause in the middle of it; the line is as slow as it
// likes. `way` is what is on its way to the host, which takes it in whatever order it comes, as requests do.
// Proves:
// 1. A turn they let go of reaches the host whole and in its order, and ends behind its last sound, however slow the line.
// 2. Letting go ends the turn at once where nothing is on its way.
// 3. One request is on its way at a time, and nothing waits while none is.
// 4. A turn they gave up by a pause is forgotten, and no other.
import {
	NOTHING_SAID,
	sends,
	stepCall,
	stepOutbox,
	type Call,
	type CallEvent,
	type Outbox,
	type OutboxEvent,
	type Request
} from './voice.kernel.ts';

/** A turn by its pieces of sound, each a number. */
type Turn = { readonly said: readonly number[]; readonly end: 'goes on' | 'let go' | 'given up' };

let call: Call = {
	kind: 'live',
	nth: 1,
	model: 'google/gemini-4-live',
	turn_mode: 'manual',
	session: 's',
	mode: 'async',
	ready: true,
	turn: 'listening',
	mic: 'muted',
	pauses: 0,
	greeting: 'none'
};
let outbox: Outbox = NOTHING_SAID;
let way: readonly Request[] = [];
let turns: readonly Turn[] = [];
let pieces = 0;
/** What the host took in: the turns that ended, and the sound of one that did not. */
let ended: readonly (readonly number[])[] = [];
let open: readonly number[] = [];
let wrong: 'nothing' | 'kept waiting' = 'nothing';

const say = (event: OutboxEvent) => {
	const next = stepOutbox(outbox, event);
	outbox = next.outbox;
	if (next.send !== null) way = [...way, next.send];
};
const take = (event: CallEvent) => {
	const next = stepCall(call, event);
	call = next.call;
	for (const todo of next.todo) {
		if (todo.do === 'end_turn') say({ kind: 'commit' });
		if (todo.do === 'clear_input') say({ kind: 'clear_input' });
	}
};
const endsAs = (end: 'let go' | 'given up') => {
	turns = turns.map((turn) => (turn.end === 'goes on' ? { ...turn, end } : turn));
};

export function hold() {
	if (turns.length === 2 || (call.kind === 'live' && call.mic === 'held')) return;
	turns = [...turns, { said: [], end: 'goes on' }];
	take({ kind: 'hold' });
}
export function speak() {
	if (pieces === 4 || !sends(call)) return;
	pieces += 1;
	turns = turns.map((turn) =>
		turn.end === 'goes on' ? { ...turn, said: [...turn.said, pieces] } : turn
	);
	say({ kind: 'audio', pcm: Uint8Array.of(pieces), mic: call.mic });
}
export function letGo() {
	if (call.kind !== 'live' || call.mic !== 'held') return;
	const isQuiet = way.length === 0;
	endsAs('let go');
	take({ kind: 'release' });
	if (isQuiet && way[0]?.kind !== 'commit') wrong = 'kept waiting';
}
export function pause() {
	if (call.kind !== 'live' || call.pauses > 0) return;
	endsAs('given up');
	take({ kind: 'pause' });
}
export function hostTakes(which: 0 | 1) {
	const request = way[which];
	if (request === undefined) return;
	way = way.filter((_, at) => at !== which);
	if (request.kind === 'audio') open = [...open, ...request.pcm.map((pcm) => pcm[0] ?? 0)];
	if (request.kind === 'commit') ended = [...ended, open];
	if (request.kind !== 'audio') open = [];
	say({ kind: 'sent' });
}

const isSame = (one: readonly number[], other: readonly number[] = []) =>
	one.length === other.length && one.every((piece, at) => piece === other[at]);
const letGoOf = () => turns.filter(({ end }) => end === 'let go');

export function aTurnTheyLetGoOfReachesTheHostWhole() {
	const whole = letGoOf();
	return ended.length <= whole.length && ended.every((heard, at) => isSame(heard, whole[at]?.said));
}
export function lettingGoEndsTheTurnAtOnceWhereNothingIsOnItsWay() {
	return wrong === 'nothing';
}
export function oneRequestIsOnItsWayAtATime() {
	return (
		way.length === (outbox.sending === 'a request' ? 1 : 0) &&
		(outbox.waiting.length === 0 || way.length === 1)
	);
}
/** Once the line is quiet the host has every turn they let go of, and of the last no more than they still hold. */
export function theHostIsToldEverythingAndForgetsWhatWasGivenUp() {
	if (way.length > 0) return true;
	return (
		ended.length === letGoOf().length &&
		isSame(open, turns.find(({ end }) => end === 'goes on')?.said)
	);
}
