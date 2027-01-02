// Direct-import formal verification of production `leases.kernel.ts` on where each end of an attempt leaves its run.
// One attempt, any of those its automation allows or one past them, ends well, with a failure that may pass or with one
// that will not, or yields, or is lost, with its automation on or off. Every answer is held against the rule itself, so a
// run that should go on is as firmly checked as one that should stop.
import type { RunState } from '../../protocol/shell-schemas.ts';
import {
	ATTEMPT,
	continuedRun,
	goesOn,
	HEARTBEAT_MS,
	leaseCut,
	LOST_LEASES,
	lostRun,
	RUN_LEASE_MS,
	settledRun,
	TAKES,
	type AttemptEnd,
	type LossFact,
	type LostRun
} from './leases.kernel.ts';

/** What was lost, the first that applies deciding. */
type Loss = 'off' | 'handoff' | 'closed' | 'spent' | 'crash';

let off = false;
let attempt: 1 | 2 | 3 | 4 = 1;
let attempts: 1 | 2 | 3 = 1;
let loss: Loss = 'crash';
let state: RunState = 'queued';

export function turn(isOff: boolean) {
	off = isOff;
}
export function attemptRuns(number: 1 | 2 | 3 | 4, of: 1 | 2 | 3) {
	attempt = number;
	attempts = of;
}
export function isLost(as: Loss) {
	loss = as;
}
export function stands(as: RunState) {
	off = false;
	attempt = 1;
	attempts = 1;
	loss = 'crash';
	state = as;
}

export function anAttemptThatEndedWellSucceeded() {
	return settledRun('ok', attempt, attempts, off) === 'succeeded';
}

/** It is tried again while attempts are left, unless its automation was turned off; the last one fails for good. */
export function aFailureThatMayPassIsTriedAgain() {
	const due = attempt >= attempts ? 'failed' : off ? 'stopped' : 'queued';
	return settledRun('transient', attempt, attempts, off) === due;
}

export function aFailureThatWillNotPassIsFinal() {
	return settledRun('failed', attempt, attempts, off) === 'failed';
}

export function aRunGoesOnWhileItsAutomationIsOn() {
	const ends: readonly AttemptEnd[] = ['ok', 'transient', 'failed'];
	return (
		goesOn('queued', off) === (off ? 'stopped' : 'queued') &&
		goesOn('running', off) === (off ? 'stopped' : 'running') &&
		(off || ends.every((end) => settledRun(end, attempt, attempts, off) !== 'stopped'))
	);
}

/** Every slice of a scan may use all its attempts; one that stopped keeps the count it stopped at. */
export function aScanThatYieldedStartsItsAttemptsOver() {
	const next = continuedRun(off);
	return off
		? next.state === 'stopped' && next.attempts === 'kept'
		: next.state === 'queued' && next.attempts === 0;
}

const LOST: Readonly<Record<Loss, LostRun>> = {
	off: { state: 'stopped', counts: false, error: 'off' },
	handoff: { state: 'failed', counts: true, error: 'host_lost' },
	closed: { state: 'queued', counts: false, error: 'none' },
	spent: { state: 'failed', counts: true, error: 'spent' },
	crash: { state: 'queued', counts: true, error: 'kept' }
};
/** What may be true beside each of them, and changes nothing. */
const BESIDE: Readonly<Record<Loss, readonly (readonly LossFact[])[]>> = {
	off: [
		['off'],
		['off', 'handoff'],
		['off', 'closed'],
		['off', 'spent'],
		['off', 'closed', 'spent']
	],
	handoff: [['handoff'], ['handoff', 'spent']],
	closed: [['closed'], ['closed', 'spent']],
	spent: [['spent']],
	crash: [[]]
};
export function aLostRunGoesWhereItsLossSays() {
	const due = LOST[loss];
	return BESIDE[loss].every((facts) => {
		const next = lostRun(new Set(facts));
		return next.state === due.state && next.counts === due.counts && next.error === due.error;
	});
}
/** A handed-off request is gone with its host, a close or a crash alike; a close is not counted. */
export function aClosedHandOffIsLostUncounted() {
	if (loss !== 'handoff') return true;
	const next = lostRun(new Set<LossFact>(['handoff', 'closed']));
	return next.state === 'failed' && !next.counts && next.error === 'host_lost';
}

const LEASE = 30 * 60_000;
/** A lease is half an hour and is renewed three times in it; a run survives three that were lost. */
export function aLeaseIsHalfAnHourOfThreeBeats() {
	const now = attempt * LEASE;
	return (
		RUN_LEASE_MS === LEASE &&
		HEARTBEAT_MS === 10 * 60_000 &&
		LOST_LEASES === 3 &&
		leaseCut(now) === now - LEASE
	);
}
/** Only a waiting run is claimed, only a running one is held or lost, either may be stopped, and no ended one is touched. */
export function eachMoveTakesItsOwnStates() {
	const taken = (from: readonly RunState[]): boolean => from.includes(state);
	return (
		taken(TAKES.claim) === (state === 'queued') &&
		taken(TAKES.held) === (state === 'running') &&
		taken(TAKES.stop) === (state === 'queued' || state === 'running') &&
		ATTEMPT.join(', ') === 'attempts, leases'
	);
}
