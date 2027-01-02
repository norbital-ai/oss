// Direct-import formal verification of production `automation-control.kernel.ts`: an automation switched off and on while
// runs wait, and the one wake the host holds over them.
// The switched automation has a run that is queued at any point and a record whose deadline arms a timer; another
// automation's run waits before, between or after them, or not at all. Each statement is modelled as PostgreSQL runs it:
// turning off stops the waiting run, drops the timer and says what is due of the rest; turning on arms the timer and says
// what is due of all. The host is told a step later and, after a switch off, what is due is read again a step after that;
// any other work may be queued in between, and announces itself as it is. A process that stops before the host is told
// leaves a switch off untold; what one that stops at any other step leaves is told by the next generation as it boots
// (`store.ts`), which is not modelled.
// Proves:
// 1. An automation that is off has no run waiting and no timer, and one turned on again has its timer.
// 2. The host never wakes later than the earliest work is due, and holds exactly that unless it was not told: whenever
//    other work was queued, no switch erases its wake.
// 3. Whoever waits for a stopped run hears that it ended, and nobody is told of a switch that stopped nothing.
import { afterOff, afterOn, type WakeWord } from './automation-control.kernel.ts';
import { afterSettled } from './deadlines.kernel.ts';

type Due = '1' | '2' | '3' | '4' | '5';
/** When the switched automation's run and its timer are due. */
const RUN: Due = '2';
const TIMER: Due = '4';

let off = false;
let run: 'none' | 'waiting' | 'stopped' = 'none';
/** A record of the workspace has a deadline that the automation acts on. */
let record = false;
let timer = false;
let other: Due | null = null;
let host: string | null = null;
/** What the host is still to be told. */
let word: WakeWord | null = null;
/** What the host was last told is all that is due, until the queue is read again. */
let settledAs: { readonly due: string | null } | null = null;
/** An agent waits for the run, and was told that it ended. */
let told = false;
let untold = false;
let toldForNothing = false;

const earliest = (...of: readonly (string | null)[]): string | null =>
	of.reduce((a, b) => (a === null ? b : b === null || a < b ? a : b), null);
const due = (): string | null =>
	earliest(run === 'waiting' ? RUN : null, timer ? TIMER : null, other);
const sooner = (at: string) => {
	host = earliest(host, at);
};
/** A switch is under way: the next one waits for it. */
const switching = (): boolean => word !== null || settledAs !== null;

export function queue() {
	if (off || run === 'waiting' || switching()) return;
	run = 'waiting';
	told = false;
	sooner(RUN);
}
export function aDeadlineIsSet() {
	if (record || switching()) return;
	record = true;
	if (off) return;
	timer = true;
	sooner(TIMER);
}
export function anotherWaits(at: '1' | '3' | '5') {
	if (other !== null) return;
	other = at;
	sooner(at);
}
export function turnOff() {
	if (switching()) return;
	const stopped = run === 'waiting' ? 1 : 0;
	const droppedTimers = timer ? 1 : 0;
	off = true;
	if (run === 'waiting') run = 'stopped';
	timer = false;
	const answer = afterOff({ stopped, droppedTimers, next: other });
	if (answer.ends) {
		told = true;
		if (stopped === 0) toldForNothing = true;
	}
	if (answer.wake.tag !== 'nothing' && stopped + droppedTimers === 0) toldForNothing = true;
	word = answer.wake;
}
export function turnOn() {
	if (switching()) return;
	off = false;
	timer = record;
	word = afterOn(due());
}
export function theHostIsTold() {
	if (word === null) return;
	if (word.tag === 'settle') {
		host = word.due;
		settledAs = { due: word.due };
	} else if (word.tag === 'at') sooner(word.due);
	word = null;
}
export function theQueueIsReadAgain() {
	if (settledAs === null) return;
	const missed = afterSettled(settledAs.due, due());
	if (missed !== null) sooner(missed);
	settledAs = null;
}
/** The process stops first: the host keeps the wake it holds, and finds out what is due when that one comes. */
export function theProcessStops() {
	if (word === null || word.tag !== 'settle') return;
	word = null;
	untold = true;
}
export function theHostWakes() {
	if (host === null || switching()) return;
	host = due();
	untold = false;
}

export function anAutomationThatIsOffHasNothingWaiting() {
	return !off || (run !== 'waiting' && !timer);
}
export function oneTurnedOnAgainHasItsTimer() {
	return off || timer === record;
}
export function theHostNeverWakesTooLate() {
	const next = due();
	return switching() || next === null || (host !== null && host <= next);
}
export function theHostHoldsExactlyWhatIsDueNext() {
	return switching() || untold || host === due();
}
export function whoeverWaitsForAStoppedRunIsTold() {
	return (run === 'stopped') === told && !toldForNothing;
}
