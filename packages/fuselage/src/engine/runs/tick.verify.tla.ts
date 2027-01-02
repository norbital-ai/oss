// Direct-import formal verification of production `tick.kernel.ts`: no due work is ever forgotten.
// One queue and the host's one wake over it. Two runs of an automation that runs one at a time wait from the start, a
// third of another automation is queued at any point and again once it ended, the clock passes its due time, and any
// claim's statement may fail. The claim is modelled as PostgreSQL runs it: in one step it takes the due runs with room and
// says what is due next. A run that ended asks for a pass a step later, and anything may happen between two steps.
// Proves:
// 1. Once a tick closed, the host holds a wake no later than the earliest waiting run is due, and what the tick told it is
//    when a waiting run is due.
// 2. Passes never overlap, and a request that was taken is answered by a pass that began after it.
// 3. A request to an open tick is taken, one to a closed tick is left with the host, and a tick closes only over nothing.
// That a run which comes due while others still run is asked for is `tick.due.verify.tla.ts`'s.
import {
	ask,
	CLOSED,
	closes,
	nextWake,
	OPENED,
	passBegins,
	passEnds,
	passFailed,
	runEnded,
	type Pass,
	type Tick
} from './tick.kernel.ts';

type When = 1 | 2;
type Name = 'first' | 'second' | 'other';
/** `ended`: its end is written, and it has not asked for a pass yet. */
type State = 'none' | 'waiting' | 'running' | 'ended';
const NAMES: readonly Name[] = ['first', 'second', 'other'];
/** When the lease of a run that is running ends, far past the clock. */
const LEASE_END = 9;

let clock: When = 1;
let tick: Tick = CLOSED;
/** Where the pass under way is: asked for, reading, or holding its claim's answer. */
let pass: 'none' | 'asked' | 'reading' | Pass = 'none';
let runs: Readonly<Record<Name, State>> = { first: 'waiting', second: 'waiting', other: 'none' };
let otherDue: When = 1;
/** The wake the host holds. */
let host: number | null = 1;
/** Someone was told yes, and no pass began since. */
let owed = false;
let broken:
	| 'nothing'
	| 'passes overlap'
	| 'refused while open'
	| 'taken while closed'
	| 'closed over work'
	| 'woken for nothing' = 'nothing';

const dueOf = (name: Name): When => (name === 'other' ? otherDue : 1);
/** The first two are one automation's, which runs one at a time; there is room again once an end is written. */
const room = (name: Name): boolean =>
	name === 'other' || (runs.first !== 'running' && runs.second !== 'running');
const set = (name: Name, state: State) => {
	runs = { ...runs, [name]: state };
};
/** What the database says is due next: the earliest waiting run with room, or the end of a lease. */
const queued = (): number | null => {
	const due = NAMES.flatMap((name) =>
		runs[name] === 'waiting' && room(name)
			? [dueOf(name)]
			: runs[name] === 'running'
				? [LEASE_END]
				: []
	);
	return due.length === 0 ? null : Math.min(...due);
};
const sooner = (at: number | null) => {
	if (at !== null) host = host === null ? at : Math.min(host, at);
};
const request = (): boolean => {
	const open = tick.tag === 'open';
	const asked = ask(tick, false);
	tick = asked.tick;
	if (asked.answer === 'refused') {
		if (open) broken = 'refused while open';
		return false;
	}
	if (!open) broken = 'taken while closed';
	owed = true;
	if (asked.answer === 'begins') {
		if (pass !== 'none') broken = 'passes overlap';
		pass = 'asked';
	}
	return true;
};

/** The host's wake is due: a tick opens, and its first pass is to begin. What is asked until then is asked of that one. */
export function wake() {
	if (tick.tag === 'open' || host === null || host > clock) return;
	host = null;
	tick = OPENED;
	pass = 'asked';
}
/** What the host holds came due while a wake runs: the host tells it, and keeps what it refuses. */
export function pulse() {
	if (host !== null && host <= clock && request()) host = null;
}
export function read() {
	if (pass !== 'asked') return;
	tick = passBegins(tick);
	pass = 'reading';
	owed = false;
}
export function claim() {
	if (pass !== 'reading') return;
	let taken = 0;
	for (const name of NAMES) {
		if (runs[name] !== 'waiting' || dueOf(name) > clock || !room(name)) continue;
		set(name, 'running');
		taken += 1;
	}
	const next = queued();
	pass = { runs: taken, next: next === null ? null : String(next), more: false, timersFull: false };
}
export function fail() {
	if (pass !== 'reading') return;
	tick = passFailed(tick);
	pass = 'none';
	owed = false;
}
export function end() {
	if (typeof pass === 'string') return;
	const ended = passEnds(tick, pass);
	tick = ended.tick;
	pass = ended.again ? 'asked' : 'none';
}
export function runEnds(name: Name) {
	if (runs[name] !== 'running') return;
	tick = runEnded(tick);
	set(name, 'ended');
}
export function runAsks(name: Name) {
	if (runs[name] !== 'ended') return;
	set(name, 'none');
	request();
}
/** Somebody queues a run, and tells the host when it is due. */
export function queue(due: When) {
	if (runs.other !== 'none' || due < clock) return;
	set('other', 'waiting');
	otherDue = due;
	sooner(due);
}
export function timePasses() {
	clock = 2;
}
/** The tick would close: it does over nothing, and tells the host what is due next. */
export function close() {
	if (tick.tag === 'closed') return;
	const left =
		NAMES.filter((name) => runs[name] === 'running' || runs[name] === 'ended').length +
		(pass === 'none' ? 0 : 1);
	tick = closes(tick, left);
	if (tick.tag !== 'closed') return;
	const due = tick.next === undefined ? queued() : tick.next === null ? null : Number(tick.next);
	const at = nextWake([], due);
	if (left > 0) broken = 'closed over work';
	else if (at !== null && !NAMES.some((name) => runs[name] === 'waiting' && dueOf(name) === at))
		broken = 'woken for nothing';
	sooner(at);
	tick = CLOSED;
}

export function theHostWakesNoLaterThanTheEarliestRunIsDue() {
	return (
		tick.tag === 'open' ||
		NAMES.every((name) => runs[name] !== 'waiting' || (host !== null && host <= dueOf(name)))
	);
}
export function aTickDoesOnlyWhatItMay() {
	return broken === 'nothing';
}
/** What the kernel says of the pass under way is what runs. */
export function aPassIsUnderWayWhereTheTickSaysSo() {
	return (tick.tag === 'open' && tick.pass !== 'none') === (pass !== 'none');
}
export function aRequestTakenIsAnsweredByALaterPass() {
	return pass !== 'none' || !owed;
}
