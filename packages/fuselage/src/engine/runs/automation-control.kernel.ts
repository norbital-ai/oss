// Pure zero-dependency kernel of the automation switch (`automation-control.ts`, `automation-control.verify.tla.ts`): what
// may be switched, and who hears of it once it is written. Turning an automation off stops its waiting runs and drops its
// timers, so what the host holds as next due may be gone; turning it on arms its timers, so something may be due sooner.

/** Why an automation cannot be switched: nobody declared it, or a page calls it and it never waits. */
type SwitchRefusal = 'undeclared' | 'called';
export const refusesSwitch = (
	automation: { readonly mode?: 'job' | 'call' | undefined } | undefined
): SwitchRefusal | null =>
	automation === undefined ? 'undeclared' : automation.mode === 'call' ? 'called' : null;

/** What the host is told: `settle` is all that is due now, sooner or later than it holds; `at` only brings it forward. */
export type WakeWord =
	| { readonly tag: 'settle'; readonly due: string | null }
	| { readonly tag: 'at'; readonly due: string }
	| { readonly tag: 'nothing' };

/** Once an automation is off: `next` is what is due of everything else (`null`: nothing). */
export const afterOff = (off: {
	readonly stopped: number;
	readonly droppedTimers: number;
	readonly next: string | null;
}): {
	/** Whether whoever waits for the runs it stopped hears that they ended. */
	readonly ends: boolean;
	readonly wake: WakeWord;
} => ({
	ends: off.stopped > 0,
	wake:
		off.stopped > 0 || off.droppedTimers > 0 ? { tag: 'settle', due: off.next } : { tag: 'nothing' }
});

/** Once an automation is on and its timers armed: `next` is what is due of everything. */
export const afterOn = (next: string | null): WakeWord =>
	next === null ? { tag: 'nothing' } : { tag: 'at', due: next };
