// Direct-import formal verification of `leases.kernel.ts`.
// One run, the attempt that holds it, and an earlier attempt that lost it and does not know: its host hung past its
// lease, or its run was stopped, and it acts late, at any point after. The statements are modelled as PostgreSQL runs
// them: a claim, a stop and a recovery on the row's state (`TAKES`), all else on the attempt's own columns (`ATTEMPT`)
// as well.
// Proves:
// 1. Only the attempt that holds a run moves it: the late one never matches the row again, however often a scan started
//    the run's attempts over, so it settles, requeues and interrupts nothing.
// 2. A run ends once, and an ended run (a stopped one too) is never claimed, recovered or ended again.
// 3. Every lost lease but a close is counted; a run survives `LOST_LEASES` of them and fails for good at the next.
// 4. A lease outlives two beats that failed to renew it, so a run still held is never recovered beside its holder.
// 5. A handed-off request that lost its host never runs again, and a run of an automation turned off never waits.
import type { RunState } from '../../protocol/shell-schemas.ts';
import {
	ATTEMPT,
	continuedRun,
	goesOn,
	HEARTBEAT_MS,
	leaseCut,
	LOST_LEASES,
	lostRun,
	settledRun,
	TAKES,
	type LossFact
} from './leases.kernel.ts';

type Who = 'holder' | 'late';
type Hold = { readonly attempts: number; readonly leases: number };
type Run = Hold & {
	readonly state: RunState;
	/** Its error says a close interrupted it. */
	readonly closed: boolean;
};

/** The attempts its automation declares. */
const RETRIES = 2;
/** Where the model stops claiming: a run that loses every lease is claimed this often. */
const MOST_ATTEMPTS = LOST_LEASES + 1;

let run: Run = { state: 'queued', attempts: 0, leases: 0, closed: false };
/** What each attempt was told by its claim; none once it acted on it, or died. */
let holds: Readonly<Record<Who, Hold | null>> = { holder: null, late: null };
let handoff = false;
let off = false;
let losses = 0;
let ends = 0;
let movedAfterEnd = false;
let movedLate = false;
let recoveredWhileHeld = false;
let lostWrongly = false;

const ended = (state: RunState): boolean => state !== 'queued' && state !== 'running';
const takes = (states: readonly RunState[]): boolean => states.includes(run.state);
const matches = (hold: Hold | null): boolean =>
	hold !== null && takes(TAKES.held) && ATTEMPT.every((column) => run[column] === hold[column]);
const move = (next: Run) => {
	if (ended(run.state)) movedAfterEnd = true;
	if (ended(next.state)) ends += 1;
	run = next;
};
/** The holder's host goes on without its run: its attempt is the late one from here. */
const letGo = () => {
	holds = { holder: null, late: holds.holder ?? holds.late };
};
/** The one statement an attempt ends with: it moves the run only where its hold still matches the row. */
const act = (who: Who, next: (hold: Hold) => Run) => {
	const hold = holds[who];
	if (hold === null) return;
	holds = { ...holds, [who]: null };
	if (!matches(hold)) return;
	if (who === 'late') movedLate = true;
	move(next(hold));
};
const lose = () => {
	const facts = new Set<LossFact>();
	if (off) facts.add('off');
	if (handoff) facts.add('handoff');
	if (run.closed) facts.add('closed');
	if (run.leases >= LOST_LEASES) facts.add('spent');
	const next = lostRun(facts);
	if (next.counts === (run.closed || off)) lostWrongly = true;
	if ((next.state === 'stopped') !== off) lostWrongly = true;
	if (handoff && next.state === 'queued') lostWrongly = true;
	if (!off && !handoff && (next.state === 'failed') !== (!run.closed && run.leases >= LOST_LEASES))
		lostWrongly = true;
	if (next.counts) losses += 1;
	move({
		...run,
		state: next.state,
		leases: run.leases + (next.counts ? 1 : 0),
		closed: next.error === 'kept' && run.closed
	});
};

/** A request that outlasted its answer goes on as a run its host already holds. */
export function handOff() {
	if (off || run.state !== 'queued' || run.attempts > 0 || run.leases > 0) return;
	handoff = true;
	run = { ...run, state: 'running', attempts: 1 };
	holds = { ...holds, holder: { attempts: run.attempts, leases: run.leases } };
}

export function claim() {
	if (!takes(TAKES.claim) || run.attempts >= MOST_ATTEMPTS) return;
	move({ ...run, state: 'running', attempts: run.attempts + 1 });
	holds = { ...holds, holder: { attempts: run.attempts, leases: run.leases } };
}

/** A claim finds the run's last renewal this many beats old: it recovers the run once the lease ran out. */
export function recoverAtClaim(beats: 2 | 3) {
	if (!takes(TAKES.held) || leaseCut(beats * HEARTBEAT_MS) < 0) return;
	if (beats < 3) recoveredWhileHeld = true;
	letGo();
	lose();
}

/** The host died, and the next generation boots: whatever still runs is recovered at once. */
export function reboot() {
	if (!takes(TAKES.held)) return;
	holds = { ...holds, holder: null };
	lose();
}

/** A generation that ends in order interrupts what it runs, and never touches it again. */
export function close() {
	act('holder', () => {
		const state = goesOn('running', off);
		return { ...run, state, closed: state === 'running' };
	});
}

export function settle(who: Who, end: 'ok' | 'transient') {
	act(who, (hold) => ({
		...run,
		state: settledRun(end, hold.attempts, RETRIES, off),
		closed: false
	}));
}

/** A long scan yields: its run waits for the next slice. */
export function yieldScan() {
	act('holder', () => {
		const next = continuedRun(off);
		return { ...run, state: next.state, attempts: next.attempts === 'kept' ? run.attempts : 0 };
	});
}

export function stop() {
	if (!takes(TAKES.stop)) return;
	letGo();
	move({ ...run, state: 'stopped' });
}

/** An administrator turns the automation off: its waiting run stops at once, a running one where it would go on. */
export function turnOff() {
	if (ended(run.state)) return;
	off = true;
	if (run.state === 'queued') move({ ...run, state: 'stopped' });
}

export function onlyItsHolderMovesARun() {
	return !movedLate && !matches(holds.late);
}

export function aRunEndsOnceForGood() {
	return !movedAfterEnd && ends === (ended(run.state) ? 1 : 0);
}

export function lostLeasesAreCountedAndBounded() {
	return (
		!lostWrongly &&
		run.leases === losses &&
		run.leases <= LOST_LEASES + 1 &&
		(run.leases <= LOST_LEASES || run.state === 'failed')
	);
}

export function aHeldRunIsNeverRecovered() {
	return !recoveredWhileHeld;
}

export function aTurnedOffRunNeverWaits() {
	return !off || run.state !== 'queued';
}
