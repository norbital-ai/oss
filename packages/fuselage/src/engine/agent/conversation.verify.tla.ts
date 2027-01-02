// Direct-import formal verification of production `conversation.kernel.ts`.
// One conversation and two inputs, each asked for by one that leaves it to a running turn (`drain`) or one that waits
// for its end (`kick`). They land at any moment: before a turn claims, while it works, as it ends, after it let go and
// before its process forgot it. A turn answers or is cut; the run behind the conversation comes due at any moment; the
// person stops it; and its process dies or closes, its turn perhaps still writing when the next one works.
// Proves, over every interleaving:
// 1. A conversation never runs two turns at once, and only the turn that holds its row moves it.
// 2. No input is stranded, whenever the process ends: while it waits, a turn that takes input runs, somebody is about to
//    look, or a run stands. Only a turn that failed before it took any leaves input waiting, and has said so.
// 3. Input left to a turn that runs is taken by it or by one that starts as it ends, and does not wait for the run.
// 4. A turn that answered left nothing waiting, and a look starts a turn exactly when something waits.
// 5. The run behind a conversation goes with its last turn, so nothing starts for one with nothing waiting.
// Each statement is modelled as it is written: a message is queued with its run unless one is queued, a claim queues one
// the same way, and a stop cancels what waits and deletes the run.
import {
	asked,
	ended,
	MOVES,
	runGoes,
	starts,
	type Asker,
	type Move,
	type Status
} from './conversation.kernel.ts';

type Holder = 'nobody' | 'the turn' | 'an earlier turn';
type Input = {
	/** `told`: it still waits, and a turn that failed before it took any has said so; `done`: taken, or cancelled. */
	readonly state: 'waits' | 'told' | 'done';
	/** How its sender is still to ask for it; `left`: to a turn that ran, and none started since. */
	readonly asks: Asker | 'left' | 'done';
};

let row: { readonly status: Status; readonly held: Holder } = { status: 'idle', held: 'nobody' };
/** Whether the turn that holds the row took input. */
let took = false;
/** The run behind it; `again`: one that was at work as its process ended, and is queued again (`leases.kernel.ts`). */
let run: 'none' | 'queued' | 'again' = 'none';
/** A due run is at work: it started the turn. */
let attempt = false;
let inputs: readonly Input[] = [];
/** The turn this process runs; `gone`: it let go of its row, and its process still counts it. */
let turn: 'none' | 'claims' | 'works' | 'gone' = 'none';
/** Somebody left input to it since it started. */
let rung = false;
/** Somebody waits for its end, and somebody is about to look whether input waits: one look stands for all of them. */
let followed = false;
let looks = false;
let twoAtOnce = false;
let followedAnother = false;
let lookedWrongly = false;
let answeredEarly = false;

const queued = ({ state }: Input): boolean => state === 'waits' || state === 'told';
const waiting = () => inputs.some(queued);
const turnTo = (state: Input['state']) => {
	inputs = inputs.map((input) => (queued(input) ? { ...input, state } : input));
};
const takes = ({ from, by, unless }: Move, who: Holder): boolean => {
	if (by === 'holder' && row.held !== who) return false;
	if (unless === 'waiting' && waiting()) return false;
	if (from === undefined) return true;
	return 'is' in from ? row.status === from.is : row.status !== from.but;
};
const make = (move: Move, who: Holder): boolean => {
	if (!takes(move, who)) return false;
	row = { status: move.to ?? row.status, held: move.leaves === 'held' ? who : 'nobody' };
	return true;
};
/** A statement that writes input, or claims, queues a run unless one is queued. */
const standBehind = () => {
	if (run === 'none') run = 'queued';
};
/** A request for the turn: what becomes of its asker. */
const request = (by: Asker): Input['asks'] => {
	const next = asked(by, turn === 'none' ? undefined : turn);
	switch (next._tag) {
		case 'Start':
			if (turn !== 'none') twoAtOnce = true;
			turn = 'claims';
			rung = false;
			inputs = inputs.map((input) => (input.asks === 'left' ? { ...input, asks: 'done' } : input));
			return 'done';
		case 'Ring':
			rung = true;
			return 'left';
		case 'Follow':
			if (next.turn !== turn) followedAnother = true;
			followed = true;
			return 'done';
		case 'Look':
			looks = true;
			return 'done';
	}
};
/** The process forgets its turn: whoever followed it looks, and perhaps whoever started it. */
const forget = () => {
	turn = 'none';
	if (followed || ended(rung) === 'look') looks = true;
	followed = false;
	rung = false;
	attempt = false;
};
const answer = (who: Holder): boolean => {
	if (!make(MOVES.answer, who)) return false;
	if (waiting()) answeredEarly = true;
	run = 'none';
	return true;
};
/** A card goes up, a limit is reached, or it fails: it takes nothing more, whatever landed, and lets go. */
const cut = (who: Holder) => {
	if (!make(MOVES.cut, who)) return;
	if (runGoes(waiting(), took)) run = 'none';
	if (!took) turnTo('told');
};

export function lands(by: Asker) {
	if (inputs.length === 2) return;
	inputs = [...inputs, { state: 'waits', asks: by }];
	if (row.status === 'stopped') row = { ...row, status: 'idle' };
	standBehind();
}

export function senderAsks(at: 0 | 1) {
	const by = inputs[at]?.asks;
	if (by !== 'drain' && by !== 'kick') return;
	const asks = request(by);
	inputs = inputs.map((input, n) => (n === at ? { ...input, asks } : input));
}

export function somebodyLooks() {
	if (!looks) return;
	looks = false;
	const some = waiting();
	if (starts(some) !== some) lookedWrongly = true;
	if (starts(some)) request('drain');
}

/** The run behind the conversation is due; while a turn runs here, it steps aside and another stands in its place. */
export function runIsDue() {
	if (run === 'none') return;
	attempt = turn === 'none';
	run = attempt ? 'none' : 'queued';
	request('drain');
}

export function turnClaims() {
	if (turn !== 'claims') return;
	if (!make(MOVES.claim, 'the turn')) return forget();
	turn = 'works';
	took = false;
	standBehind();
	turnTo('waits');
}

/** It takes the oldest: those of another sender are its next step's. */
export function turnHears() {
	if (turn !== 'works' || !waiting()) return;
	took = true;
	const at = inputs.findIndex(queued);
	inputs = inputs.map((input, n) => (n === at ? { ...input, state: 'done' } : input));
}

export function turnAnswers() {
	if (turn === 'works' && answer('the turn')) turn = 'gone';
}

export function turnIsCut() {
	if (turn !== 'works') return;
	cut('the turn');
	turn = 'gone';
}

export function turnIsForgotten() {
	if (turn === 'gone') forget();
}

export function personStops() {
	if (row.status === 'stopped' || (turn === 'none' && !waiting())) return;
	make(MOVES.stop, 'nobody');
	run = 'none';
	turnTo('done');
	if (turn !== 'none') forget();
}

/** The next process starts with the rows alone. One that closed in order let go of its turn; a dead one did not. */
export function processEnds(as: 'dies' | 'closes') {
	if (as === 'closes') make(MOVES.release, 'the turn');
	if (row.held === 'the turn') row = { ...row, held: 'an earlier turn' };
	if (attempt && run === 'none') run = 'again';
	attempt = false;
	turn = 'none';
	rung = false;
	followed = false;
	looks = false;
	inputs = inputs.map((input) => ({ ...input, asks: 'done' }));
}

/** The turn of a process that hung writes late. */
export function earlierTurnWrites(as: 'answer' | 'cut') {
	if (as === 'answer') answer('an earlier turn');
	else cut('an earlier turn');
}

export function aConversationRunsOneTurnAtOnce() {
	return (
		!twoAtOnce &&
		!followedAnother &&
		(turn === 'works') === (row.held === 'the turn') &&
		(row.held === 'nobody' || row.status === 'running')
	);
}

export function onlyItsHolderMovesAConversation() {
	const others: readonly Holder[] = ['nobody', 'the turn', 'an earlier turn'];
	return [MOVES.release, MOVES.answer, MOVES.cut].every((move) =>
		others.every((who) => who === row.held || !takes(move, who))
	);
}

/** A turn that takes input runs, or somebody is about to look for it. */
const somebodyActs = () =>
	turn === 'claims' ||
	turn === 'works' ||
	followed ||
	looks ||
	(rung && ended(rung) === 'look') ||
	inputs.some(({ asks }) => asks === 'drain' || asks === 'kick');
export function noInputIsStranded() {
	return run !== 'none' || somebodyActs() || !inputs.some(({ state }) => state === 'waits');
}

export function inputLeftToATurnIsTakenByItOrTheNext() {
	return somebodyActs() || !inputs.some((input) => queued(input) && input.asks === 'left');
}

export function aTurnAnswersOnceNothingWaits() {
	return !answeredEarly && !lookedWrongly;
}

/** (one queued `again` for a turn that had ended starts one that finds nothing to take, and ends) */
export function theRunGoesWithTheLastTurn() {
	return run !== 'queued' || waiting() || turn !== 'none' || row.status === 'running';
}
