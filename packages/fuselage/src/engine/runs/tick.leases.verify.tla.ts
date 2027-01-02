// Direct-import formal verification of production `tick.kernel.ts` beside `leases.kernel.ts`: a run whose holder stopped
// renewing it is taken again, and one that is still held is not.
// A host hung while it held one run, and another engine serves the queue: its tick takes a run of its own, which renews
// its lease at each beat, twice in a row at most without success. The claim is modelled as PostgreSQL runs it: it hands a
// run whose lease ran out back to the queue, due now, and takes it only from the next statement on.
// Proves:
// 1. Whenever no tick is open the host holds a wake no later than the hung host's lease ends, or than its run is due.
// 2. That run starts again once, and never before its lease ran out.
// 3. The run this engine holds is not taken from it, however long it runs.
import { HEARTBEAT_MS, leaseCut, RUN_LEASE_MS } from './leases.kernel.ts';
import {
	ask,
	CLOSED,
	closes,
	nextWake,
	OPENED,
	passBegins,
	passEnds,
	runEnded,
	type Tick
} from './tick.kernel.ts';

type Beat = 0 | 1 | 2 | 3 | 4 | 5;
const LAST = 5;
type Run = {
	readonly state: 'queued' | 'running' | 'done';
	/** When its holder last renewed it, or when it is due, in beats. */
	readonly at: Beat;
};

let clock: Beat = 0;
let hung: Run = { state: 'running', at: 0 };
let own: Run = { state: 'queued', at: 0 };
/** The engine whose tick is open holds the run the hung host lost. */
let retaken = false;
let missed = 0;
let tick: Tick = CLOSED;
let host: number | null = 0;
let tookTooSoon = false;
let starts = 0;

const ms = (beats: number): number => beats * HEARTBEAT_MS;
const ranOut = (run: Run): boolean => run.state === 'running' && ms(run.at) <= leaseCut(ms(clock));
const wakes = (run: Run): number =>
	run.state === 'queued'
		? ms(run.at)
		: run.state === 'running'
			? ms(run.at) + RUN_LEASE_MS
			: Infinity;
const due = (): number | null => nextWake([], Math.min(wakes(hung), wakes(own)));

/** One pass, from its beginning to its end: what runs meanwhile is the other specs' matter. */
const pass = () => {
	tick = passBegins(tick);
	let took = 0;
	const claimed = (run: Run): boolean => run.state === 'queued' && run.at <= clock;
	const [takesHung, takesOwn] = [claimed(hung), claimed(own)];
	if (ranOut(hung)) {
		if (clock - hung.at < 3) tookTooSoon = true;
		hung = { state: 'queued', at: clock };
		retaken = false;
	}
	if (ranOut(own)) tookTooSoon = true;
	if (takesHung) {
		hung = { state: 'running', at: clock };
		retaken = true;
		starts += 1;
		took += 1;
	}
	if (takesOwn) {
		own = { state: 'running', at: clock };
		took += 1;
	}
	const next = due();
	tick = passEnds(tick, {
		runs: took,
		next: next === null ? null : String(next),
		more: false,
		timersFull: false
	}).tick;
};

const request = () => {
	const asked = ask(tick, false);
	tick = asked.tick;
	if (asked.answer === 'begins') pass();
};

export function wake() {
	if (tick.tag === 'open' || host === null || host > ms(clock)) return;
	host = null;
	tick = OPENED;
	pass();
}
/** Work announced meanwhile asks the open tick for a pass. */
export function pulse() {
	if (tick.tag === 'open') request();
}
/** Ten minutes pass: each run this engine holds renews its lease, or fails to. */
export function beat(renews: boolean) {
	if (clock === LAST || (!renews && missed === 2)) return;
	// the host's timer wakes the engine before the next beat does
	if (tick.tag === 'closed' && host !== null && host <= ms(clock)) return;
	clock = clock === 0 ? 1 : clock === 1 ? 2 : clock === 2 ? 3 : clock === 3 ? 4 : 5;
	missed = renews ? 0 : missed + 1;
	if (!renews) return;
	if (own.state === 'running') own = { state: 'running', at: clock };
	if (retaken && hung.state === 'running') hung = { state: 'running', at: clock };
}
export function ends(which: 'own' | 'retaken') {
	if (which === 'own' ? own.state !== 'running' : !retaken || hung.state !== 'running') return;
	tick = runEnded(tick);
	if (which === 'own') own = { state: 'done', at: 0 };
	else hung = { state: 'done', at: 0 };
	request();
}
export function close() {
	if (tick.tag === 'closed') return;
	const held = [own.state === 'running', retaken && hung.state === 'running'].filter(
		Boolean
	).length;
	tick = closes(tick, held);
	if (tick.tag === 'open') return;
	host = nextWake(
		[],
		tick.next === undefined ? due() : tick.next === null ? null : Number(tick.next)
	);
	tick = CLOSED;
}

export function theLostRunIsWokenFor() {
	return tick.tag === 'open' || hung.state === 'done' || (host !== null && host <= wakes(hung));
}
export function aRunIsTakenFromNoOneWhoHoldsIt() {
	return !tookTooSoon;
}
export function theLostRunStartsAgainOnce() {
	return starts <= 1 && (starts === 1) === (retaken || hung.state === 'done');
}
/** An idle engine is asleep: it is woken at the end of a lease or for a run that is due, and for nothing else. */
export function aQueueWithNothingLeftSleeps() {
	return tick.tag === 'open' || (host === null) === (hung.state === 'done' && own.state === 'done');
}
