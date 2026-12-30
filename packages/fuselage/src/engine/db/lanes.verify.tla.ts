// Direct-import formal verification of production `lanes.kernel.ts`.
// Proves hard background concurrency bounds, non-blocking interactive priority, automatic throttling
// under interactive load, zero waiter/permit leaks, and starvation-free progress.
import {
	BACKGROUND_BUSY_MAX,
	BACKGROUND_IDLE_MAX,
	backgroundLaneLimit,
	cancelBackgroundWaiter,
	createDbLaneState,
	drainBackgroundWaiters,
	enterInteractiveLane,
	leaveBackgroundLane,
	leaveInteractiveLane,
	requestBackgroundLane,
	type DbLaneState
} from './lanes.kernel.ts';

const MAX_INTERACTIVE = 2;
const MAX_WAITERS = 2;

let state: DbLaneState = createDbLaneState();
let busyOvershoot = false;
let starvationObserved = false;

export function startInteractive() {
	if (state.activeInteractive >= MAX_INTERACTIVE) return;
	state = enterInteractiveLane(state);
}

export function finishInteractive() {
	if (state.activeInteractive === 0) return;
	state = leaveInteractiveLane(state);
	state = drainBackgroundWaiters(state).state;
}

export function startBackground() {
	if (state.waitingBackground >= MAX_WAITERS) return;
	const busyBefore = state.activeInteractive > 0;
	const res = requestBackgroundLane(state);
	state = res.state;
	if (busyBefore && res.granted && state.activeBackground > BACKGROUND_BUSY_MAX) {
		busyOvershoot = true;
	}
}

export function cancelWaitingBackground() {
	if (state.waitingBackground === 0) return;
	state = cancelBackgroundWaiter(state);
	state = drainBackgroundWaiters(state).state;
}

export function finishBackground() {
	if (state.activeBackground === 0) return;
	state = leaveBackgroundLane(state);
	const hadWaiters = state.waitingBackground > 0;
	const drained = drainBackgroundWaiters(state);
	state = drained.state;
	// If background became completely empty while waiters existed, at least one waiter must advance.
	if (hadWaiters && state.activeBackground === 0) {
		starvationObserved = true;
	}
}

export function dbLanesAlwaysBoundedAndFair() {
	const limit = backgroundLaneLimit(state);
	return (
		!busyOvershoot &&
		!starvationObserved &&
		state.activeInteractive >= 0 &&
		state.activeBackground >= 0 &&
		state.waitingBackground >= 0 &&
		state.activeBackground <= BACKGROUND_IDLE_MAX &&
		(state.waitingBackground === 0 || state.activeBackground >= limit)
	);
}
