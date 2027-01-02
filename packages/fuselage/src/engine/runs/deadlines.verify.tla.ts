// Direct-import formal verification of production `deadlines.kernel.ts`: the one wake the host holds for a workspace while
// work is removed from its queue.
// Two people each remove one piece of work (a save that clears a deadline, a call that takes back a schedule, an
// automation switched off), and a third queues another, due before, between or after them. A removal is three steps: its
// statement, which reads what it leaves due; the host told that this is all; the queue read again. Queueing is two: its
// statement, and the host told of it. A wake of the host may be under way: what is settled meanwhile is its answer, which
// the queue's own closes over, and what is announced meanwhile is added to it as it ends. Any two steps may have another
// between them. A removal is not cut between telling the host and reading again (`settleWake`), and what a process leaves
// behind is settled by the next boot, which is not modelled.
// Proves:
// 1. Once everyone is done, the host wakes no later than the earliest work left is due, and is never without a wake while
//    any is left, whether or not the queue could be read again.
// 2. A removal nothing else crossed leaves the host holding exactly what is due, and nothing where nothing is.
// 3. The host is not told again of what it was just told.
import { afterSettled } from './deadlines.kernel.ts';

type Work = 'early' | 'late';
/** When work is due, and the moment nobody waits for. */
const DUE: Readonly<Record<Work, string>> = { early: '2', late: '4' };
const NOW = '0';
type Removal = {
	readonly step: 'queued' | 'removed' | 'settled' | 'over';
	/** What its statement left due, which the host is told is all. */
	readonly left: string | null;
};

let early: Removal = { step: 'queued', left: null };
let late: Removal = { step: 'queued', left: null };
let other: { readonly due: string; readonly told: boolean } | null = null;
let held: string | null = '2';
/** The host's wake under way: what the queue read as it closes, and the answer the host was last given. */
let wake: {
	readonly step: 'runs' | 'read' | 'answered';
	readonly read: string | null;
	readonly answer: string | null;
} | null = null;
/** Something else went on while work was removed, or the queue could not be read again. */
let crossed = false;
let repeated = false;

const earliest = (...of: readonly (string | null)[]): string | null =>
	of.reduce((a, b) => (a === null ? b : b === null || a < b ? a : b), null);
const due = (without?: Work): string | null =>
	earliest(
		early.step === 'queued' && without !== 'early' ? DUE.early : null,
		late.step === 'queued' && without !== 'late' ? DUE.late : null,
		other?.due ?? null
	);
const removal = (work: Work): Removal => (work === 'early' ? early : late);
const becomes = (work: Work, next: Removal) => {
	if (work === 'early') early = next;
	else late = next;
};
const underWay = ({ step }: Removal): boolean => step === 'removed' || step === 'settled';
const busy = (): boolean =>
	underWay(early) || underWay(late) || other?.told === false || wake !== null;
/** The host hears that something is due no later than `at`. */
const announce = (at: string) => {
	held = earliest(held, at);
};
/** The host hears that `next` is all that is due. */
const settle = (next: string | null) => {
	if (wake === null) held = next;
	else wake = { ...wake, answer: next };
};

export function isRemoved(work: Work) {
	if (removal(work).step !== 'queued') return;
	if (busy()) crossed = true;
	becomes(work, { step: 'removed', left: due(work) });
}
export function theHostIsToldWhatIsLeft(work: Work) {
	const { step, left } = removal(work);
	if (step !== 'removed') return;
	settle(left);
	becomes(work, { step: 'settled', left });
}
export function theQueueIsReadAgain(work: Work, as: 'read' | 'unread') {
	const { step, left } = removal(work);
	if (step !== 'settled') return;
	if (as === 'unread') crossed = true;
	const missed = afterSettled(left, as === 'read' ? due() : NOW);
	if (missed !== null) announce(missed);
	if (missed !== null && missed === left) repeated = true;
	becomes(work, { step: 'over', left });
}
export function anotherIsQueued(at: '1' | '3' | '5') {
	if (other !== null) return;
	if (busy()) crossed = true;
	other = { due: at, told: false };
}
export function theHostIsToldOfIt() {
	if (other === null || other.told) return;
	other = { ...other, told: true };
	announce(other.due);
}
export function theHostWakes() {
	if (held === null || wake !== null) return;
	if (busy()) crossed = true;
	held = null;
	wake = { step: 'runs', read: null, answer: null };
}
export function theQueueIsReadAsTheWakeCloses() {
	if (wake?.step !== 'runs') return;
	wake = { ...wake, step: 'read', read: due() };
}
export function theWakeAnswers() {
	if (wake?.step !== 'read') return;
	wake = { ...wake, step: 'answered', answer: wake.read };
}
export function theWakeEnds() {
	if (wake?.step !== 'answered') return;
	held = earliest(held, wake.answer);
	wake = null;
}

export function theHostNeverWakesTooLate() {
	const next = due();
	return busy() || next === null || (held !== null && held <= next);
}
export function theHostHoldsWhatIsDueAfterARemovalAlone() {
	return busy() || crossed || held === due();
}
export function theHostIsNotToldTwice() {
	return !repeated;
}
