// Direct-import formal verification of production `turn-machine.kernel.ts`.
// Drives the real `TurnState` class across phase transitions, compactions, stalls, and silent replies to prove
// bounded compaction (`AGENT_LIMITS.compactions`), strict stall termination (`AGENT_LIMITS.stalls`), and single silent ask.
import { TurnState } from './turn-machine.kernel.ts';
import { AGENT_LIMITS } from './limits.ts';

const FAKE_STREAMER = {
	delta: () => undefined,
	reasoning: () => undefined,
	end: () => {
		throw new Error('unused');
	}
};

type PhaseName = 'Open' | 'Writing' | 'Ended';

let phaseName: PhaseName = 'Open';
let compactions = 0;
let compactionFailed = false;
let stalls = 0;
let coached = false;
let askedSilent = false;

const buildState = () => {
	const s = new TurnState();
	for (let i = 0; i < compactions; i++) {
		s.compacting();
		s.compacted(true);
	}
	if (compactionFailed) {
		s.compacting();
		s.compacted(false);
	}
	for (let i = 0; i < stalls; i++) {
		s.stall(i === 0 && coached);
	}
	if (askedSilent) s.silent();
	if (phaseName === 'Writing') s.write(FAKE_STREAMER);
	else if (phaseName === 'Ended') s.end();
	return s;
};

export function startWrite() {
	if (phaseName === 'Open') phaseName = 'Writing';
}

export function stopWrite() {
	if (phaseName === 'Writing') phaseName = 'Open';
}

export function answerProgress() {
	if (phaseName !== 'Ended') {
		phaseName = 'Open';
		compactions = 0;
	}
}

export function compactOk() {
	if (!compactionFailed && compactions < AGENT_LIMITS.compactions) {
		compactions = compactions + 1;
	}
}

export function compactFail() {
	compactionFailed = true;
}

export function triggerStall(writingCall: boolean) {
	if (stalls < AGENT_LIMITS.stalls) {
		stalls = stalls + 1;
		if (writingCall) coached = true;
	}
}

export function triggerSilent() {
	askedSilent = true;
}

export function finishTurn() {
	phaseName = 'Ended';
}

export function compactionGateMatchesLimit() {
	const s = buildState();
	const expected = !compactionFailed && compactions < AGENT_LIMITS.compactions;
	return s.compacts === expected;
}

export function stallStrictlyFailsAtLimit() {
	const s = buildState();
	const next = s.stall(true);
	if (stalls >= AGENT_LIMITS.stalls) return next === 'fail';
	return coached ? next === 'again' : next === 'smaller';
}

export function silentAsksAtMostOnce() {
	const s = buildState();
	const next = s.silent();
	return askedSilent ? next === 'fail' : next === 'ask';
}

export function answeredResetsCompactionCounter() {
	const s = buildState();
	s.answered(100);
	return s.phase._tag === 'Open' && s.compaction.count === 0;
}
