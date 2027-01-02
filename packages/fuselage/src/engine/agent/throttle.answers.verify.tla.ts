// Direct-import formal verification of production `throttle.kernel.ts`, its answers one by one.
// Each burst is held against the answer written here, and against that of the twin for channels
// (`conversations/triage.kernel.ts`): in a live chat the two hold, wait and answer alike.
// Proves:
// 1. A burst is over once nothing is pending or its conversation stopped, whatever run is queued.
// 2. Its hold still runs until 25 ms before it is due, whoever asks, and no longer once its run was claimed, whatever the
//    clock says; the run of a fresh burst holds nothing.
// 3. A due burst may be held exactly when it was not, no turn runs and it carries no file.
// 4. One that may be held waits exactly while its writer still writes.
import {
	burstAction as channelAction,
	holdable as channelHoldable
} from '../conversations/triage.kernel.ts';
import { burstAction, burstStands, holdable, HOLD_DUE_MS } from './throttle.kernel.ts';

const NOW = 1_767_225_600_000;
type Due =
	'long past' | 'past' | 'now' | 'within the slack' | 'just after it' | 'in 3 s' | 'an hour away';
/** When the queued run is due, and whether a hold that ends then still runs. The clock stepped back in the last. */
const DUES: Readonly<Record<Due, readonly [ms: number, runs: boolean]>> = {
	'long past': [-3_600_000, false],
	past: [-1, false],
	now: [0, false],
	'within the slack': [25, false],
	'just after it': [26, true],
	'in 3 s': [3_000, true],
	'an hour away': [3_600_000, true]
};

let stopped = false;
let pending: 0 | 1 | 2 = 0;
let run: 'none' | 'fresh' | 'held' | 'held and claimed' = 'none';
let due: Due = 'now';
export function stands(
	of: 0 | 1 | 2,
	by: 'none' | 'fresh' | 'held' | 'held and claimed',
	at: Due,
	stops: boolean
) {
	pending = of;
	run = by;
	due = at;
	stopped = stops;
}

let held = false;
let running = false;
let files = false;
let partial = false;
export function isDue(spent: boolean, turnRuns: boolean, hasFiles: boolean, unfinished: boolean) {
	held = spent;
	running = turnRuns;
	files = hasFiles;
	partial = unfinished;
}

export function aBurstStandsWhereItsRunSays() {
	const [ms, runs] = DUES[due];
	const read = {
		none: null,
		fresh: { held: false, due: NOW + ms },
		held: { held: true, due: NOW + ms },
		'held and claimed': { held: true, due: null }
	} as const;
	const stand = burstStands({ stopped, pending, run: read[run] }, NOW);
	if (stopped || pending === 0) return stand === 'Over';
	return stand === (run === 'held' && runs ? 'Held' : 'Due') && HOLD_DUE_MS === 25;
}

export function onlyAFreshBurstWithNobodyElseAtWorkMayBeHeld() {
	return holdable({ held, running, files }) === (!held && !running && !files);
}

export function aBurstWaitsWhileItsWriterStillWrites() {
	return burstAction(partial) === (partial ? 'wait' : 'respond');
}

/** A channel's file comes as a message of its own, so its twin has no say on files. */
export function aLiveChatIsHeldTheSameInBothPlaces() {
	return (
		holdable({ held, running, files: false }) ===
			channelHoldable({ held, email: false, running, live: true }) &&
		burstAction(partial) === channelAction({ holdable: true, partial, taken: true })
	);
}
