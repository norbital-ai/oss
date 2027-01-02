// Pure zero-dependency kernel of one wake of the run queue (`index.ts`; `tick.verify.tla.ts` and its parts): when it
// claims, when it ends and what it says is due next. A tick claims in passes, one at a time. Due work that arrives, a run
// that ends and so makes room, and the tick's own alarm, set for what the last pass left, each ask for a pass; only one
// that begins after the request answers it, since the one under way may have read the queue before.

/** How soon a parked generation's wake asks again. */
export const PARKED_WAKE_MS = 5_000;
/** How soon an open tick asks again for due work a pass left because another statement held it. */
export const LEFT_DUE_MS = 1_000;

/** When the last pass said the next run is due (`null`: none is); `undefined` while nothing it said holds. */
type Next = string | null | undefined;
export type Tick =
	| { readonly tag: 'closed'; readonly next: Next }
	| {
			readonly tag: 'open';
			/** `owed`: someone asked since the last pass began. `reading`: the one under way began after every request. */
			readonly pass: 'none' | 'owed' | 'reading';
			readonly next: Next;
	  };
export const CLOSED: Tick = { tag: 'closed', next: undefined };
/**
 * A tick is open as soon as it is woken, and owes its first pass, which begins once the day's upkeep is done: a request
 * refused before that would leave the host holding back all it hears until the tick closes.
 */
export const OPENED: Tick = { tag: 'open', pass: 'owed', next: undefined };

/** When a wake that finds its generation parked comes back, to land on the next one; `null`: it claims now. */
export const heldBack = (parked: boolean, now: number): number | null =>
	parked ? now + PARKED_WAKE_MS : null;

/**
 * A request for a pass. `refused`: no tick is open, or its generation is closing, so whoever asked keeps the work for a
 * later wake. `begins`: the pass that answers it is to start now. `joined`: it follows the one under way.
 */
export type Asked = { readonly tick: Tick; readonly answer: 'refused' | 'begins' | 'joined' };
export const ask = (tick: Tick, parked: boolean): Asked =>
	tick.tag === 'closed' || parked
		? { tick, answer: 'refused' }
		: { tick: { ...tick, pass: 'owed' }, answer: tick.pass === 'none' ? 'begins' : 'joined' };

/** A pass begins: what it reads answers every request so far, and what the one before said no longer holds. */
export const passBegins = (tick: Tick): Tick =>
	tick.tag === 'closed' ? tick : { tag: 'open', pass: 'reading', next: undefined };

/** What a pass found: how many runs it took, what it said is due next, and whether it left any it had no space to take. */
export type Pass = {
	readonly runs: number;
	readonly next: Next;
	/** Due runs with room were left, past what one claim carries: they are taken now, not when these end. */
	readonly more: boolean;
	/** The timers it queued filled their page: more may be due. */
	readonly timersFull: boolean;
};
/** A pass ended: whether another follows at once. What it said is due next holds only if it took nothing. */
export const passEnds = (
	tick: Tick,
	pass: Pass
): { readonly tick: Tick; readonly again: boolean } => {
	if (tick.tag === 'closed') return { tick, again: false };
	const again = (pass.more && pass.runs > 0) || pass.timersFull || tick.pass === 'owed';
	return {
		tick: {
			tag: 'open',
			pass: again ? tick.pass : 'none',
			next: pass.runs === 0 ? pass.next : undefined
		},
		again
	};
};

/** A pass failed: the next request begins another. */
export const passFailed = (tick: Tick): Tick =>
	tick.tag === 'closed' ? tick : { ...tick, pass: 'none' };

/** A run ended, and may have queued others or made room for one: what the last pass said no longer holds. */
export const runEnded = (tick: Tick): Tick =>
	tick.tag === 'closed' ? tick : { ...tick, next: undefined };

/**
 * When an open tick's alarm asks for the next pass, after one that began at `began` and left `next` due next (`null`:
 * nothing, and none is set). The host hears of it only as the tick closes, which a long run may put off for long.
 */
export const alarmAt = (next: number | null, began: number): number | null =>
	next === null || next > began ? next : began + LEFT_DUE_MS;

/** A tick closes once nothing it started is left; what is asked from then on waits for the next wake. */
export const closes = (tick: Tick, running: number): Tick =>
	running > 0 ? tick : { tag: 'closed', next: tick.next };

/**
 * When the host wakes the queue again: at the earliest of what this tick's own runs are due again (`dues`) and what the
 * queue holds (`queued`); `null` for nothing.
 */
export const nextWake = (dues: readonly number[], queued: number | null): number | null => {
	const earliest = Math.min(...dues, queued ?? Infinity);
	return Number.isFinite(earliest) ? earliest : null;
};
