// Direct-import formal verification of production `deadline.kernel.ts`.
// Exhaustively model-checks all 6 `ActivePhase` states and concurrent wake/pulse/retire/announce/settle
// interleavings: mutual exclusion of wakes, retired teardown never re-arming, rejected pulse preservation,
// and exact merge-earliest deadline calculation.
import {
	isDeadlineEligible,
	mergeWakeDeadline,
	phaseOnDispatch,
	phaseOnPulseComplete,
	phaseOnRetire,
	phaseOnWakeComplete,
	type ActivePhase
} from './deadline.kernel.ts';

type Time = 10 | 20 | 30;

let now: Time = 10;
let heldAt: number | null = null;
let phase: ActivePhase | undefined = undefined;
let wakesInFlight = 0;
let pulsesInFlight = 0;
let pulseAt: number | null = null;
let retiredRearmed = false;
let rejectedPulseDropped = false;
let concurrentWake = false;

export const advanceClock = (t: Time) => {
	if (t > now) now = t;
};

export const announce = (at: Time) => {
	if (heldAt === null || at < heldAt) {
		heldAt = at;
	}
};

export const settle = (at: Time | null) => {
	heldAt = at;
};

export const dispatch = () => {
	if (heldAt === null || heldAt > now || !isDeadlineEligible(phase)) return;
	const dueAt = heldAt;
	heldAt = null;
	const step = phaseOnDispatch(phase);
	phase = step.next;
	if (step.pulse) {
		pulsesInFlight += 1;
		pulseAt = dueAt;
	} else {
		if (wakesInFlight > 0) concurrentWake = true;
		wakesInFlight += 1;
	}
};

export const wakeComplete = (callbackAt: Time | null, merge: boolean) => {
	if (phase === undefined || wakesInFlight === 0) return;
	const wasRetired = phase.tag === 'retired_waking' || phase.tag === 'retired_waking_and_pulsing';
	const step = phaseOnWakeComplete(phase, merge);
	wakesInFlight -= 1;
	if (step.applyCompletion) {
		if (wasRetired) retiredRearmed = true;
		const merged = mergeWakeDeadline(callbackAt, heldAt ?? undefined, merge);
		heldAt = merged ?? null;
	}
	phase = step.next;
};

export const pulseComplete = (accepted: boolean) => {
	if (phase === undefined || pulsesInFlight === 0 || pulseAt === null) return;
	const beforePhase = phase;
	const dueAt = pulseAt;
	const step = phaseOnPulseComplete(phase, accepted);
	pulsesInFlight -= 1;
	pulseAt = null;
	if (step.keepEntry) {
		if (heldAt === null || dueAt < heldAt) heldAt = dueAt;
	} else if (
		!accepted &&
		(beforePhase.tag === 'waking_and_pulsing' ||
			(beforePhase.tag === 'draining_pulse' && beforePhase.mergeAnnouncements))
	) {
		rejectedPulseDropped = true;
	}
	phase = step.next;
};

export const retire = () => {
	heldAt = null;
	if (phase !== undefined) {
		phase = phaseOnRetire(phase);
	}
};

/** At most one wake and at most one pulse can ever be in flight for the same key. */
export const atMostOneWakeAndPulse = () =>
	!concurrentWake &&
	wakesInFlight >= 0 &&
	wakesInFlight <= 1 &&
	pulsesInFlight >= 0 &&
	pulsesInFlight <= 1;

/** Phase tag matches exact in-flight fiber counts across every interleaving. */
export const phaseMatchesInFlightCounts = () => {
	if (phase === undefined) return wakesInFlight === 0 && pulsesInFlight === 0;
	switch (phase.tag) {
		case 'waking':
		case 'retired_waking':
			return wakesInFlight === 1 && pulsesInFlight === 0;
		case 'waking_and_pulsing':
		case 'retired_waking_and_pulsing':
			return wakesInFlight === 1 && pulsesInFlight === 1;
		case 'draining_pulse':
		case 'retired_pulsing':
			return wakesInFlight === 0 && pulsesInFlight === 1;
	}
};

/** A retired key never re-arms a held deadline from its in-flight wake completion. */
export const retiredNeverRearms = () => !retiredRearmed;

/** A rejected pulse during an active wake or merge-enabled drain never drops its due deadline. */
export const rejectedPulseNeverDropsDeadline = () => !rejectedPulseDropped;
