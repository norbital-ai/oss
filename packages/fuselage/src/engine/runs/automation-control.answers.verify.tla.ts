// Direct-import formal verification of production `automation-control.kernel.ts`: every answer it gives, written out.
// Proves:
// 1. An automation that runs by itself may be switched, whether or not it says so; one that pages call and one nobody
//    declared may not, each for its own reason.
// 2. Turned off, the host is told what is left due, or that nothing is, where a run was stopped or a timer dropped; whoever
//    waits for a run is told only where one was stopped.
// 3. Turned on, the host is told what is due, and nothing where nothing is.
import { afterOff, afterOn, refusesSwitch } from './automation-control.kernel.ts';

let declared: 'job' | 'unsaid' | 'call' | 'none' = 'none';
let stopped: 0 | 1 | 2 = 0;
let dropped: 0 | 1 | 2 = 0;
let next: '2027-01-02T09:00:00.000Z' | null = null;

export function declares(as: 'job' | 'unsaid' | 'call' | 'none') {
	declared = as;
}
export function stops(runs: 0 | 1 | 2, timers: 0 | 1 | 2) {
	stopped = runs;
	dropped = timers;
}
export function leaves(due: 'something' | 'nothing') {
	next = due === 'something' ? '2027-01-02T09:00:00.000Z' : null;
}

export function onlyWhatRunsByItselfIsSwitched() {
	switch (declared) {
		case 'job':
			return refusesSwitch({ mode: 'job' }) === null;
		case 'unsaid':
			return refusesSwitch({}) === null;
		case 'call':
			return refusesSwitch({ mode: 'call' }) === 'called';
		case 'none':
			return refusesSwitch(undefined) === 'undeclared';
	}
}
export function turnedOffTellsWhatIsLeft() {
	const { ends, wake } = afterOff({ stopped, droppedTimers: dropped, next });
	return (
		ends === (stopped === 1 || stopped === 2) &&
		(stopped === 0 && dropped === 0
			? wake.tag === 'nothing'
			: wake.tag === 'settle' && wake.due === next)
	);
}
export function turnedOnTellsWhatIsDue() {
	const wake = afterOn(next);
	return next === null ? wake.tag === 'nothing' : wake.tag === 'at' && wake.due === next;
}
