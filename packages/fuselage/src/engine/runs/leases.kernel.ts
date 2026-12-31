// Pure zero-dependency run lease kernel (`store.ts`, `executor.ts` and `leases.verify.tla.ts`): who holds a run, when a
// hold is lost, and where each end of an attempt leaves its run. What only the database knows while a statement runs (is
// the automation turned off, how many leases are gone) enters as facts, and `caseSql` writes these answers into it.
import type { RunState } from '../../protocol/shell-schemas.ts';

/** How long a running attempt holds its run (`started_at` is its stamp), and how often it renews that while it runs. */
export const RUN_LEASE_MS = 30 * 60_000;
export const HEARTBEAT_MS = RUN_LEASE_MS / 3;
/** The lost leases a run survives, going back to the queue each time; the next one fails it for good. */
export const LOST_LEASES = 3;

/** The states each move takes a run from (`held`: by the attempt that holds it, or by its lease running out). */
export const TAKES = {
	claim: ['queued'],
	held: ['running'],
	stop: ['queued', 'running']
} as const satisfies Readonly<Record<string, readonly RunState[]>>;

/**
 * The columns that tell the attempt holding a run from every earlier one. `attempts` alone does not: it starts again with
 * each slice of a continued scan, so an attempt that lost its lease would share its number with a later one.
 */
export const ATTEMPT = ['attempts', 'leases'] as const;

/** The stamp at or before which a lease has run out. */
export const leaseCut = (nowMs: number): number => nowMs - RUN_LEASE_MS;

/** A run that would go on stops instead once its automation is turned off. */
export const goesOn = <S extends 'queued' | 'running'>(next: S, off: boolean): S | 'stopped' =>
	off ? 'stopped' : next;

/**
 * What a run that lost its attempt was: of an automation turned off; a handed-off request, whose work lived in its
 * generation's memory; closed, interrupted by a generation that ended in order; spent, past its last lease.
 */
export type LossFact = 'off' | 'handoff' | 'closed' | 'spent';
export type LostRun = {
	readonly state: 'queued' | 'failed' | 'stopped';
	/** Whether the loss counts against `LOST_LEASES`: a close does not, so restarts cannot use them up. */
	readonly counts: boolean;
	readonly error: 'off' | 'host_lost' | 'spent' | 'none' | 'kept';
};
/** Where a lost attempt leaves its run. */
export const lostRun = (run: ReadonlySet<LossFact>): LostRun => {
	const counts = !run.has('closed');
	if (run.has('off')) return { state: 'stopped', counts: false, error: 'off' };
	if (run.has('handoff')) return { state: 'failed', counts, error: 'host_lost' };
	if (!counts) return { state: 'queued', counts, error: 'none' };
	return run.has('spent')
		? { state: 'failed', counts, error: 'spent' }
		: { state: 'queued', counts, error: 'kept' };
};

/** How an attempt's body ended; a `transient` failure may pass if it runs again. */
export type AttemptEnd = 'ok' | 'transient' | 'failed';
/** Where an attempt that ended leaves its run: a transient failure is tried again while the run has attempts left. */
export const settledRun = (
	end: AttemptEnd,
	attempt: number,
	attempts: number,
	off: boolean
): 'succeeded' | 'queued' | 'failed' | 'stopped' => {
	if (end === 'ok') return 'succeeded';
	return end === 'transient' && attempt < attempts ? goesOn('queued', off) : 'failed';
};

/** Where a scan that yielded leaves its run: queued, its attempts at none again so that every slice may use them all. */
export const continuedRun = (
	off: boolean
): { readonly state: 'queued' | 'stopped'; readonly attempts: 0 | 'kept' } => ({
	state: goesOn('queued', off),
	attempts: off ? 'kept' : 0
});
