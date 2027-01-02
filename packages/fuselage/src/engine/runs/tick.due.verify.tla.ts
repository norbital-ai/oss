// Direct-import formal verification of production `tick.kernel.ts`: a run that comes due while others still run.
// A long run is going, and behind it waits another of its automation, which runs one at a time. Two more, each of its own
// automation, come due a second and two seconds later; somebody's statement may hold the first of them at any moment, and
// a claim passes over a row that is held. Runs end at any point or never, and time passes at any point. What is due is
// announced to nobody: it was queued before the tick opened. The claim is modelled as PostgreSQL runs it, in one step.
// Proves:
// 1. While a tick is open and no pass is under way, something asks for the next pass by the time each run with room is
//    due; for one that a pass found held, by a second after that pass.
// 2. That is the tick's own alarm: the host is told nothing while the tick is open.
// 3. A run with no room is no reason to ask, and neither is a moment that the last pass already looked at.
import {
	alarmAt,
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

type Time = 0 | 1_000 | 2_000 | 3_000;
type Name = 'long' | 'behind' | 'soon' | 'later';
const NAMES: readonly Name[] = ['long', 'behind', 'soon', 'later'];
const DUE: Readonly<Record<Name, Time>> = { long: 0, behind: 0, soon: 1_000, later: 2_000 };
/** When the lease of a run that is running ends, far past the clock. */
const LEASE_END = 9_000;

let clock: Time = 0;
let tick: Tick = CLOSED;
let pass: 'none' | 'asked' | 'reading' = 'none';
/** When the last pass began, and whether it found `soon` held. */
let began: Time = 0;
let foundHeld = false;
let runs: Readonly<Record<Name, 'waiting' | 'running' | 'done'>> = {
	long: 'waiting',
	behind: 'waiting',
	soon: 'waiting',
	later: 'waiting'
};
let held = false;
let alarm: number | null = null;
/** The wake the host holds, which the tick used up as it opened. */
let host: number | null = 0;
let toldWhileOpen = false;

const room = (name: Name): boolean =>
	name === 'long' || name === 'behind'
		? runs.long !== 'running' && runs.behind !== 'running'
		: true;
const waits = (name: Name): boolean => runs[name] === 'waiting' && room(name);
const set = (name: Name, state: 'running' | 'done') => {
	runs = { ...runs, [name]: state };
};
const queued = (): number | null => {
	const due = NAMES.flatMap((name) =>
		runs[name] === 'running' ? [LEASE_END] : waits(name) ? [DUE[name]] : []
	);
	return due.length === 0 ? null : Math.min(...due);
};
const request = () => {
	const asked = ask(tick, false);
	tick = asked.tick;
	if (asked.answer === 'begins') pass = 'asked';
};

export function wake() {
	if (tick.tag === 'open' || host === null || host > clock) return;
	host = null;
	tick = OPENED;
	pass = 'asked';
}
export function read() {
	if (pass !== 'asked') return;
	tick = passBegins(tick);
	pass = 'reading';
	began = clock;
}
/** The claim answers, perhaps long after the pass began: it takes what is due by then. */
export function claim() {
	if (pass !== 'reading') return;
	let taken = 0;
	foundHeld = held && runs.soon === 'waiting' && DUE.soon <= clock;
	for (const name of NAMES) {
		if (!waits(name) || DUE[name] > clock || (name === 'soon' && held)) continue;
		set(name, 'running');
		taken += 1;
	}
	const next = queued();
	alarm = alarmAt(next, began);
	const ended = passEnds(tick, {
		runs: taken,
		next: next === null ? null : String(next),
		more: false,
		timersFull: false
	});
	tick = ended.tick;
	pass = ended.again ? 'asked' : 'none';
}
export function alarmRings() {
	if (alarm === null || alarm > clock || tick.tag === 'closed') return;
	alarm = null;
	request();
}
export function ends(name: Name) {
	if (runs[name] !== 'running') return;
	tick = runEnded(tick);
	set(name, 'done');
	request();
}
export function somebodyHolds(it: boolean) {
	if (runs.soon === 'waiting') held = it;
}
export function timePasses() {
	clock = clock === 0 ? 1_000 : clock === 1_000 ? 2_000 : 3_000;
}
export function close() {
	if (tick.tag === 'closed') return;
	const left = NAMES.filter((name) => runs[name] === 'running').length + (pass === 'none' ? 0 : 1);
	tick = closes(tick, left);
	if (left > 0) {
		if (host !== null) toldWhileOpen = true;
		return;
	}
	host = nextWake(
		[],
		tick.next === undefined ? queued() : tick.next === null ? null : Number(tick.next)
	);
	alarm = null;
	tick = CLOSED;
}

export function aRunThatComesDueIsAskedForWhateverElseRuns() {
	if (tick.tag === 'closed' || pass !== 'none') return true;
	return NAMES.every((name) => {
		if (!waits(name)) return true;
		const by = name === 'soon' && foundHeld ? Math.max(began + 1_000, DUE.soon) : DUE[name];
		return alarm !== null && alarm <= by;
	});
}
export function theHostIsToldOnlyAsTheTickCloses() {
	return !toldWhileOpen && (tick.tag === 'closed' || host === null);
}
export function theAlarmIsForWorkTheTickCanTake() {
	if (alarm === null || pass !== 'none') return true;
	const at = alarm;
	return at > began && (at === LEASE_END || NAMES.some((name) => waits(name) && DUE[name] <= at));
}
