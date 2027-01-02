// Direct-import formal verification of production `throttle.kernel.ts`.
// Three messages arrive in one in-app conversation at any moment: before a decision reads, while System 1 is asked,
// during a hold, as the hold's run comes due, while a turn runs. Each arrival asks for a decision, and so does the run
// that covers them; one decides at a time (`keyedSerial`). Meanwhile a decision fails, a turn ends, the person presses for
// an answer now or stops the conversation, the clock steps back, and the process dies.
// Proves, over every interleaving:
// 1. While its process lives a burst is held once: no message waits through two holds, and none that arrives makes a
//    hold longer.
// 2. No message is stranded: while one waits, a run is queued or at work, or an arrival is about to decide.
// 3. Nothing is held for its writer that a running turn could hear, and only a burst with nothing waiting is over.
// Each statement is modelled as it is written: a post queues a run unless one is queued, a hold replaces it, an admission
// takes all that wait and deletes it, and the end of a burst deletes it only while nothing waits. A decision reads the run
// that ends a hold from its claim until it is over, whoever decides first, and every other one while it is queued.
import { burstAction, burstStands, holdable, HOLD_DUE_MS } from './throttle.kernel.ts';

/** How long a queued hold still has: its full time, or within the slack of its end. */
type Left = 'long' | 'none';
type Run = { readonly held: boolean; readonly left: Left };
type Work = {
	readonly by: 'the run' | 'an arrival';
	/** What its read found to do: clear up, answer, or ask System 1. */
	readonly found: 'over' | 'answer' | 'ask';
};
type Message = 'waits' | 'held once' | 'answered' | 'cancelled';

let messages: readonly Message[] = [];
let run: Run | null = null;
/** The run at work, and whether it decided: it reads as at work until it is over. */
let claimed: Run | null = null;
let decided = false;
/** Arrivals whose decision is still to begin: one stands for all, for the next reads what every one of them wrote. */
let asked = false;
let work: Work | null = null;
let status: 'idle' | 'running' | 'stopped' = 'idle';
let heldTwice = false;
let heldWrongly = false;
let clearedWrongly = false;

const waits = (message: Message): boolean => message === 'waits' || message === 'held once';
const pending = () => messages.filter(waits).length;
const turnTo = (to: Message) => {
	messages = messages.map((message) => (waits(message) ? to : message));
};
const answer = () => {
	run = null;
	turnTo('answered');
};
/** The decision at work is done with, and so is the run it was for. */
const done = (by: Work['by']) => {
	work = null;
	if (by === 'the run') decided = true;
};

export function arrives() {
	if (messages.length === 3) return;
	messages = [...messages, 'waits'];
	if (status === 'stopped') status = 'idle';
	run ??= { held: false, left: 'long' };
	asked = true;
}

export function runIsClaimed() {
	if (run === null || claimed !== null) return;
	claimed = run;
	run = null;
}

export function runIsOver() {
	if (!decided) return;
	claimed = null;
	decided = false;
}

const NOW = 1_000_000;
/** The burst's run as a decision reads it. */
const read = () => {
	if (claimed?.held === true) return { held: true, due: null };
	if (run === null) return null;
	return { held: run.held, due: NOW + (run.left === 'long' ? 1_000 : HOLD_DUE_MS) };
};
const decides = (by: Work['by']) => {
	const ran = by === 'the run' && claimed?.held === true,
		found = read();
	const stands = burstStands(
		{ stopped: status === 'stopped', pending: pending(), run: found },
		NOW
	);
	if (stands === 'Held') {
		if (run?.held !== true) heldWrongly = true;
		return done(by);
	}
	if (stands === 'Over') {
		if (pending() > 0) clearedWrongly = true;
		work = { by, found: 'over' };
		return;
	}
	const may = holdable({
		held: ran || found?.held === true,
		running: status === 'running',
		files: false
	});
	if (may && status === 'running') heldWrongly = true;
	work = { by, found: may ? 'ask' : 'answer' };
	if (may) run ??= { held: false, left: 'long' };
};
export function arrivalDecides() {
	if (!asked || work !== null) return;
	asked = false;
	decides('an arrival');
}
export function runDecides() {
	if (claimed !== null && !decided && work === null) decides('the run');
}

/** The decision's commit: more may have arrived since it read. */
export function commits(partial: boolean) {
	if (work === null) return;
	const { by, found } = work;
	if (found === 'over') {
		if (pending() === 0) run = null;
	} else if (found === 'answer' || burstAction(partial) === 'respond') {
		if (pending() > 0) status = 'running';
		answer();
	} else {
		if (messages.includes('held once')) heldTwice = true;
		turnTo('held once');
		run = { held: true, left: 'long' };
	}
	done(by);
}
/** An arrival's leaves its messages to the run; the run's own answers them. */
export function decisionFails() {
	if (work === null) return;
	const { by } = work;
	if (by === 'the run') {
		if (pending() > 0) status = 'running';
		answer();
	}
	done(by);
}

/** A hold nears its end; or the clock steps back, and it seems long again. */
export function timePasses(left: Left) {
	if (run !== null) run = { ...run, left };
}

export function turnEnds() {
	if (status === 'running') status = 'idle';
}

/** The person wants an answer now, whatever is being decided. */
export function personPresses() {
	if (pending() > 0) status = 'running';
	answer();
}
export function personStops() {
	status = 'stopped';
	turnTo('cancelled');
}

/** What it had claimed is queued again for the next one, which may read it before the hold that followed it. */
export function processDies() {
	run = decided ? (run ?? claimed) : (claimed ?? run);
	claimed = null;
	decided = false;
	asked = false;
	work = null;
	messages = messages.map((message) => (message === 'held once' ? 'waits' : message));
}

export function aBurstIsHeldOnce() {
	return !heldTwice && !heldWrongly;
}

export function noMessageIsStranded() {
	return pending() === 0 || run !== null || (claimed !== null && !decided) || asked;
}

export function aBurstIsOverOnceNothingWaits() {
	return !clearedWrongly;
}
