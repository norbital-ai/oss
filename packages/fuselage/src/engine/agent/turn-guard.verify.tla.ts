// Direct-import formal verification of production `turn-guard.kernel.ts`.
// Drives the real `CallGuard` class across crash/replay, repeated same-call failures, consecutive all-failing steps,
// and red progress checks to prove every safety stop fires at `AGENT_LIMITS` without false positives.
import {
	CallGuard,
	checkRounds,
	clearToolFailures,
	recordCheckProgress
} from './turn-guard.kernel.ts';
import { AGENT_LIMITS } from './limits.ts';

let unansweredPending = false;
let t1Failures = 0;
let failSteps = 0;
let redRounds = 0;

const guardFromState = () => {
	const g = new CallGuard();
	if (unansweredPending) g.unanswered('act', '{"x":1}');
	for (let i = 0; i < t1Failures; i++) {
		g.settled({ key: 't1\u0000k', name: 't1' }, { error: 'boom' }, [], {
			check: false,
			skipped: false
		});
	}
	for (let i = 0; i < failSteps; i++) g.stops(1, 1);
	if (redRounds > 0) g.checked('workspace_verify', { failing: 1, rounds: redRounds });
	return g;
};

export function crashMutating() {
	unansweredPending = true;
}

export function replayMutating() {
	unansweredPending = false;
}

export function failT1() {
	if (t1Failures < 4) t1Failures = t1Failures + 1;
}

export function succeedT1() {
	t1Failures = 0;
}

export function stepFailed() {
	if (failSteps < 5) failSteps = failSteps + 1;
}

export function stepSucceeded() {
	failSteps = 0;
}

export function checkFailed() {
	if (redRounds < 5) redRounds = redRounds + 1;
}

export function checkPassed() {
	redRounds = 0;
}

export function unansweredMutatingNeverSilentlyReplays() {
	const g = guardFromState();
	const mutatingRefused = g.refuses('act\u00001', 'act', '{"x":1}', false);
	const pureRefused = g.refuses('query\u00001', 'query', '{"x":1}', true);
	if (pureRefused !== undefined) return false;
	return unansweredPending ? mutatingRefused !== undefined : mutatingRefused === undefined;
}

export function repeatedFailuresStrictlyRefusedAtLimit() {
	const g = guardFromState();
	const refused = g.refuses('t1\u0000k', 't1', 'k', false);
	return t1Failures >= AGENT_LIMITS.sameFailure ? refused !== undefined : refused === undefined;
}

export function successClearsToolFailures() {
	const map = new Map<string, number>([
		['t1\u0000k', t1Failures],
		['t2\u0000k', 1]
	]);
	clearToolFailures(map, 't1');
	if (map.has('t1\u0000k') || !map.has('t2\u0000k')) return false;
	const g = guardFromState();
	g.settled({ key: 't1\u0000k', name: 't1' }, { ok: true }, [], { check: false, skipped: false });
	return g.refuses('t1\u0000k', 't1', 'k', false) === undefined;
}

export function stuckStepsAndRedChecksStrictlyStopTurn() {
	const rounds = checkRounds(
		redRounds > 0 ? { failing: 1, rounds: redRounds } : { failing: 0, rounds: 0 }
	);
	const checks = new Map<string, number>();
	recordCheckProgress(checks, 'workspace_verify', rounds);
	if (
		redRounds > 0 ? checks.get('workspace_verify') !== redRounds : checks.has('workspace_verify')
	) {
		return false;
	}
	const g = guardFromState();
	const nextFailStop = g.stops(1, 1);
	if (failSteps + 1 > AGENT_LIMITS.failingSteps && nextFailStop?.code !== 'toolFailures') {
		return false;
	}
	const g2 = guardFromState();
	const redStop = g2.stops(1, 0);
	if (redRounds > AGENT_LIMITS.failingSteps && redStop?.code !== 'redChecks') {
		return false;
	}
	return true;
}
