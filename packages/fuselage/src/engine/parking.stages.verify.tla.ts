// Direct-import formal verification of production `parking.kernel.ts`: a generation's planned close, gate by gate.
// A queued run, an automation a page called and an agent's turn come and go at any point, the close is asked at any point
// with an automation time that passes at any point, and the host closes the generation at any point after it asked, its
// own patience being up or the close answered. The stages are walked as `HostApi.park` does: a stage's gates shut
// together, and the next begins once all are shut or the stage's time is up. Each piece of work asks its gate and passes it
// in one step.
// Proves:
// 1. Until the close is asked all work comes in. Then runs and calls are held out at once, while turns work on.
// 2. Turns are held at their next step once the automations ended or their time is up, and never before.
// 3. The close is answered as soon as it can be: when no turn is in a step, and no automation is at work unless its time
//    was up.
// 4. Work that began ends or is handed to the next generation, whenever the host closes this one; none is both.
import { enter, leave, OPEN, park, parkStages, type Gate, type Worker } from './parking.kernel.ts';

const WORKERS: readonly Worker[] = ['runs', 'calls', 'turns'];
const STAGES = parkStages(90_000);

let gates: Readonly<Record<Worker, Gate>> = { runs: OPEN, calls: OPEN, turns: OPEN };
let work: Readonly<Record<Worker, 'away' | 'inside' | 'handed back'>> = {
	runs: 'away',
	calls: 'away',
	turns: 'away'
};
/** How far the close is: not asked, in a stage, answered, or done. */
let at: 'served' | 0 | 1 | 'answered' | 'closed' = 'served';
let timeWasUp = false;
let cameLate = false;

const shut = (worker: Worker): boolean => gates[worker].tag === 'shut';
/** Stages are walked on from `stage` for as long as nothing in them is left. */
const walk = (stage: 0 | 1 | 2) => {
	const now = STAGES[stage];
	if (now === undefined || stage === 2) {
		at = 'answered';
		return;
	}
	at = stage;
	for (const worker of now.park) gates = { ...gates, [worker]: park(gates[worker]) };
	if (now.park.every(shut)) walk(stage === 0 ? 1 : 2);
};
const goOn = () => {
	if (at !== 0 && at !== 1) return;
	if (STAGES[at]?.park.every(shut) === true) walk(at === 0 ? 1 : 2);
};

export function come(worker: Worker) {
	if (at === 'closed' || work[worker] !== 'away' || gates[worker].tag !== 'open') return;
	if (worker === 'turns' ? at === 1 || at === 'answered' : at !== 'served') cameLate = true;
	gates = { ...gates, [worker]: enter(gates[worker], worker) };
	work = { ...work, [worker]: 'inside' };
}
export function end(worker: Worker) {
	if (work[worker] !== 'inside') return;
	gates = { ...gates, [worker]: leave(gates[worker], worker) };
	work = { ...work, [worker]: 'away' };
	goOn();
}
export function ask() {
	if (at === 'served') walk(0);
}
/** The time of the stage under way is up, where it has one. */
export function timeIsUp() {
	if ((at !== 0 && at !== 1) || STAGES[at]?.withinMs === null) return;
	timeWasUp = true;
	walk(at === 0 ? 1 : 2);
}
/** The host closes it: each piece of work still inside is cut, and the next generation takes it up. */
export function close() {
	if (at === 'served' || at === 'closed') return;
	at = 'closed';
	for (const worker of WORKERS)
		if (work[worker] === 'inside') {
			gates = { ...gates, [worker]: leave(gates[worker], worker) };
			work = { ...work, [worker]: 'handed back' };
		}
}

export function allWorkComesInUntilTheCloseIsAsked() {
	return at !== 'served' || WORKERS.every((worker) => gates[worker].tag === 'open');
}
export function automationsEndWhileTurnsWorkOn() {
	return (
		at !== 0 ||
		(gates.turns.tag === 'open' &&
			gates.runs.tag !== 'open' &&
			gates.calls.tag !== 'open' &&
			(work.runs === 'inside' || work.calls === 'inside') &&
			!timeWasUp)
	);
}
export function turnsAreHeldOnceTheAutomationsEnded() {
	return (
		at !== 1 ||
		(gates.turns.tag === 'closing' &&
			work.turns === 'inside' &&
			(timeWasUp || (work.runs !== 'inside' && work.calls !== 'inside')))
	);
}
export function theCloseIsAnsweredOverNoTurnInAStep() {
	return (
		at !== 'answered' ||
		(work.turns !== 'inside' && (timeWasUp || (work.runs !== 'inside' && work.calls !== 'inside')))
	);
}
export function nothingStartsOnceItsGateIsShutting() {
	return !cameLate;
}
export function aClosedGenerationHoldsNoWork() {
	return at !== 'closed' || WORKERS.every((worker) => work[worker] !== 'inside');
}
/** The automations' time is the one the host gave, none of it where the host gave none; turns have no time of their own. */
export function theAutomationsGetTheTimeTheHostGave() {
	const given = at === 'served' ? 90_000 : 0;
	const [first, second, ...more] = parkStages(given);
	return (
		first !== undefined &&
		second !== undefined &&
		more.length === 0 &&
		first.withinMs === given &&
		first.park.join() === 'runs,calls' &&
		second.withinMs === null &&
		second.park.join() === 'turns'
	);
}
