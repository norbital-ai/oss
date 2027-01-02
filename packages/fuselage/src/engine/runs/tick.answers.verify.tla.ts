// Direct-import formal verification of production `tick.kernel.ts`: each of its answers, from every state a tick can be in.
// The expected answers are the rules themselves, written out.
// Proves:
// 1. What each step leaves a tick at, and that a closed one is moved by none of them but the next wake.
// 2. A pass is followed by another where it left due runs for want of space, where the timers it queued filled their page,
//    or where somebody asked meanwhile, and only there. One that took nothing though some were left is not repeated.
// 3. A parked generation takes no request, and its wake comes back in five seconds.
// 4. The next wake is the earliest of everything due, and none where nothing is.
// 5. The alarm rings as what was left comes due; for what was due already, a second after the pass that left it.
import {
	alarmAt,
	ask,
	CLOSED,
	closes,
	heldBack,
	LEFT_DUE_MS,
	nextWake,
	OPENED,
	PARKED_WAKE_MS,
	passBegins,
	passEnds,
	passFailed,
	runEnded,
	type Tick
} from './tick.kernel.ts';

type Pass = 'none' | 'owed' | 'reading';
type Next = '1' | null | undefined;
type Dues = 'none' | 'late' | 'both';
type Queued = 'none' | 'now' | 'between' | 'last';

/** Which tick the answers are read of. */
let at: Pass | 'closed' = 'closed';
let next: Next = undefined;
/** What its pass found. */
let took: 0 | 1 | 2 = 0;
let left: 'none' | 'runs' | 'timers' = 'none';
/** When runs of the tick are due again, and the queue's next. */
let dues: Dues = 'none';
let queued: Queued = 'none';

export function stands(as: Pass | 'closed') {
	at = as;
}
export function says(due: 'one' | 'nothing' | 'unknown') {
	next = due === 'one' ? '1' : due === 'nothing' ? null : undefined;
}
export function finds(runs: 0 | 1 | 2, leaves: 'none' | 'runs' | 'timers') {
	took = runs;
	left = leaves;
}
export function isDue(again: Dues, inTheQueue: Queued) {
	dues = again;
	queued = inTheQueue;
}

const tick = (): Tick =>
	at === 'closed' ? { tag: 'closed', next } : { tag: 'open', pass: at, next };
const isOpen = (answer: Tick, pass: Pass, due: Tick['next']): boolean =>
	answer.tag === 'open' && answer.pass === pass && answer.next === due;
const isClosed = (answer: Tick, due: Next): boolean =>
	answer.tag === 'closed' && answer.next === due;

export function aTickOpensOwingItsFirstPass() {
	return at !== 'closed' || (isOpen(OPENED, 'owed', undefined) && isClosed(CLOSED, undefined));
}

export function aRequestIsTakenByAnOpenTickAlone() {
	const asked = ask(tick(), false);
	if (at === 'closed') return asked.answer === 'refused' && isClosed(asked.tick, next);
	return asked.answer === (at === 'none' ? 'begins' : 'joined') && isOpen(asked.tick, 'owed', next);
}
export function aParkedGenerationTakesNoRequest() {
	const asked = ask(tick(), true);
	return (
		asked.answer === 'refused' &&
		(at === 'closed' ? isClosed(asked.tick, next) : isOpen(asked.tick, at, next))
	);
}

export function eachStepLeavesWhatItSays() {
	const [begun, failed, ended] = [passBegins(tick()), passFailed(tick()), runEnded(tick())];
	if (at === 'closed') return [begun, failed, ended].every((answer) => isClosed(answer, next));
	return (
		isOpen(begun, 'reading', undefined) &&
		isOpen(failed, 'none', next) &&
		isOpen(ended, at, undefined)
	);
}

/** A pass that took nothing says what is due next; one that took a run leaves that to the run's end. */
export function aPassIsFollowedWhereWorkWasLeft() {
	for (const due of ['2', null, undefined]) {
		const ended = passEnds(tick(), {
			runs: took,
			next: due,
			more: left === 'runs',
			timersFull: left === 'timers'
		});
		if (at === 'closed') {
			if (ended.again || !isClosed(ended.tick, next)) return false;
			continue;
		}
		const again = at === 'owed' || left === 'timers' || (left === 'runs' && took > 0);
		if (ended.again !== again) return false;
		if (!isOpen(ended.tick, again ? at : 'none', took === 0 ? due : undefined)) return false;
	}
	return true;
}

export function aTickClosesOnceNothingItStartedIsLeft() {
	if (!isClosed(closes(tick(), 0), next)) return false;
	const open = at;
	return open === 'closed' || ([1, 2] as const).every((n) => isOpen(closes(tick(), n), open, next));
}

const DUES: Readonly<Record<Dues, readonly number[]>> = {
	none: [],
	late: [3_000],
	both: [3_000, 2_000]
};
const QUEUED: Readonly<Record<Queued, number | null>> = {
	none: null,
	now: 0,
	between: 2_500,
	last: 4_000
};
const EARLIEST: Readonly<Record<Dues, Readonly<Record<Queued, number | null>>>> = {
	none: { none: null, now: 0, between: 2_500, last: 4_000 },
	late: { none: 3_000, now: 0, between: 2_500, last: 3_000 },
	both: { none: 2_000, now: 0, between: 2_000, last: 2_000 }
};
export function theNextWakeIsTheEarliestOfAllThatIsDue() {
	return nextWake(DUES[dues], QUEUED[queued]) === EARLIEST[dues][queued];
}

export function theAlarmRingsAsWhatWasLeftComesDue() {
	const now = took * 1_000;
	return (
		LEFT_DUE_MS === 1_000 &&
		alarmAt(null, now) === null &&
		alarmAt(now + 1, now) === now + 1 &&
		alarmAt(now, now) === now + 1_000 &&
		alarmAt(now - 1, now) === now + 1_000
	);
}
export function aParkedWakeComesBackInFiveSeconds() {
	const now = took * 1_000;
	return (
		PARKED_WAKE_MS === 5_000 && heldBack(true, now) === now + 5_000 && heldBack(false, now) === null
	);
}
