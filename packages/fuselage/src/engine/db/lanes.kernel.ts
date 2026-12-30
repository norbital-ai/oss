// Pure zero-dependency database priority lane scheduler kernel (`tenant-db.ts` and `lanes.verify.tla.ts`).
// Guarantees background sync/automation SQL never exhausts a tenant's connection pool and yields
// immediately to interactive user queries without deadlocking or permanently starving background work.

/** Maximum concurrent leaf SQL operations allowed in the background lane when no interactive SQL is active. */
export const BACKGROUND_IDLE_MAX = 2;
/** Maximum concurrent leaf SQL operations allowed in the background lane while interactive SQL is active. */
export const BACKGROUND_BUSY_MAX = 1;

export type DbLane = 'interactive' | 'background';

export type DbLaneState = {
	readonly activeInteractive: number;
	readonly activeBackground: number;
	readonly waitingBackground: number;
};

/** Initial idle lane state with zero in-flight or queued operations. */
export function createDbLaneState(): DbLaneState {
	return {
		activeInteractive: 0,
		activeBackground: 0,
		waitingBackground: 0
	};
}

/** Effective background SQL concurrency budget given current interactive load. */
export function backgroundLaneLimit(
	state: DbLaneState,
	idleMax: number = BACKGROUND_IDLE_MAX,
	busyMax: number = BACKGROUND_BUSY_MAX
): number {
	return state.activeInteractive > 0 ? busyMax : idleMax;
}

/** Interactive SQL always admits immediately; never waits on background work. */
export function enterInteractiveLane(state: DbLaneState): DbLaneState {
	return {
		...state,
		activeInteractive: state.activeInteractive + 1
	};
}

/** Completes one interactive SQL operation. */
export function leaveInteractiveLane(state: DbLaneState): DbLaneState {
	return {
		...state,
		activeInteractive: Math.max(0, state.activeInteractive - 1)
	};
}

/** Requests immediate admission or FIFO queueing for one background SQL operation. */
export function requestBackgroundLane(
	state: DbLaneState,
	idleMax: number = BACKGROUND_IDLE_MAX,
	busyMax: number = BACKGROUND_BUSY_MAX
): { readonly granted: boolean; readonly state: DbLaneState } {
	const limit = backgroundLaneLimit(state, idleMax, busyMax);
	if (state.waitingBackground === 0 && state.activeBackground < limit) {
		return {
			granted: true,
			state: {
				...state,
				activeBackground: state.activeBackground + 1
			}
		};
	}
	return {
		granted: false,
		state: {
			...state,
			waitingBackground: state.waitingBackground + 1
		}
	};
}

/** Removes one interrupted waiter from the background queue without touching active permits. */
export function cancelBackgroundWaiter(state: DbLaneState): DbLaneState {
	return {
		...state,
		waitingBackground: Math.max(0, state.waitingBackground - 1)
	};
}

/** Completes one active background SQL operation. */
export function leaveBackgroundLane(state: DbLaneState): DbLaneState {
	return {
		...state,
		activeBackground: Math.max(0, state.activeBackground - 1)
	};
}

/** Admits queued background waiters FIFO up to the current effective background concurrency budget. */
export function drainBackgroundWaiters(
	state: DbLaneState,
	idleMax: number = BACKGROUND_IDLE_MAX,
	busyMax: number = BACKGROUND_BUSY_MAX
): { readonly granted: number; readonly state: DbLaneState } {
	const limit = backgroundLaneLimit(state, idleMax, busyMax);
	const available = Math.max(0, limit - state.activeBackground);
	const granted = Math.min(state.waitingBackground, available);
	if (granted === 0) return { granted: 0, state };
	return {
		granted,
		state: {
			...state,
			activeBackground: state.activeBackground + granted,
			waitingBackground: state.waitingBackground - granted
		}
	};
}
