// Direct-import formal verification of production `lanes.kernel.ts`: who runs, who waits, and who is told.
// The statements are counted here beside the kernel, one by one, as `tenant-db.ts` runs them: every end and every
// cancelled wait is followed by a drain. The limits are written out: two background statements while nobody waits for a
// page, one while somebody does.
// Proves:
// 1. An interactive statement always runs at once, and each start, end and cancel moves its own count by one.
// 2. A background statement is let in while there is room and nobody waits before it; of two that ask for the last
//    place, one runs and one waits.
// 3. Every place that comes free goes to a waiter at once, and as many are told as are let in.
import {
	backgroundLaneLimit,
	cancelBackgroundWaiter,
	createDbLaneState,
	drainBackgroundWaiters,
	enterInteractiveLane,
	leaveBackgroundLane,
	leaveInteractiveLane,
	requestBackgroundLane,
	type DbLaneState
} from './lanes.kernel.ts';

const lanes = (
	activeInteractive: number,
	activeBackground: number,
	waitingBackground: number
): DbLaneState => ({ activeInteractive, activeBackground, waitingBackground });
const same = (a: DbLaneState, b: DbLaneState): boolean =>
	a.activeInteractive === b.activeInteractive &&
	a.activeBackground === b.activeBackground &&
	a.waitingBackground === b.waitingBackground;

let state = createDbLaneState();
/** Counted by hand: statements of a person at work, background ones at work, and background ones waiting. */
let people = 0;
let running = 0;
let waiting = 0;
/** What the last event told its caller, and what it should have: `in`, `wait`, or how many waiters were let in. */
let told: 'nothing' | 'in' | 'wait' | 0 | 1 | 2 | 'more' = 'nothing';
let due: 'nothing' | 'in' | 'wait' | 0 | 1 | 2 = 'nothing';

const room = (): number => (people > 0 ? 1 : 2);

/** The drain that follows an end or a cancel, in the kernel and by hand. */
const drain = (next: DbLaneState) => {
	const drained = drainBackgroundWaiters(next);
	state = drained.state;
	told =
		drained.granted === 0 || drained.granted === 1 || drained.granted === 2
			? drained.granted
			: 'more';
	due = 0;
	while (waiting > 0 && running < room()) {
		waiting -= 1;
		running += 1;
		due = due === 0 ? 1 : 2;
	}
};

export function personStarts() {
	if (people === 2) return;
	state = enterInteractiveLane(state);
	people += 1;
	told = 'nothing';
	due = 'nothing';
}

export function personEnds() {
	if (people === 0) return;
	people -= 1;
	drain(leaveInteractiveLane(state));
}

export function backgroundAsks() {
	if (waiting === 3) return;
	const asked = requestBackgroundLane(state);
	state = asked.state;
	told = asked.granted ? 'in' : 'wait';
	if (waiting === 0 && running < room()) {
		running += 1;
		due = 'in';
	} else {
		waiting += 1;
		due = 'wait';
	}
}

export function backgroundEnds() {
	if (running === 0) return;
	running -= 1;
	drain(leaveBackgroundLane(state));
}

export function waiterGivesUp() {
	if (waiting === 0) return;
	waiting -= 1;
	drain(cancelBackgroundWaiter(state));
}

export function everyStatementIsCountedOnce() {
	return same(state, lanes(people, running, waiting));
}

export function everyCallerIsToldWhatHappened() {
	return told === due;
}

export function roomIsTwoUntilAPersonWaitsAndThenOne() {
	return (
		backgroundLaneLimit(state) === (people > 0 ? 1 : 2) &&
		backgroundLaneLimit(state, 5, 3) === (people > 0 ? 3 : 5)
	);
}

/** Nobody waits while there is room, and nothing stands still: whoever waits waits for a statement at work. */
export function aWaiterWaitsOnlyForAFullLane() {
	return waiting === 0 || running >= room();
}

/** Between an end and its drain: a newcomer does not overtake, and a drain lets in no more than fit. */
export function aFreePlaceBelongsToWhoeverWaitsFirst() {
	const newcomer = requestBackgroundLane(lanes(people, 0, 1));
	const idle = drainBackgroundWaiters(lanes(0, 0, 3));
	const busy = drainBackgroundWaiters(lanes(1, 0, 3));
	const full = drainBackgroundWaiters(lanes(1, 2, 3));
	return (
		!newcomer.granted &&
		same(newcomer.state, lanes(people, 0, 2)) &&
		idle.granted === 2 &&
		same(idle.state, lanes(0, 2, 1)) &&
		busy.granted === 1 &&
		same(busy.state, lanes(1, 1, 2)) &&
		full.granted === 0 &&
		same(full.state, lanes(1, 2, 3))
	);
}
