// Pure zero-dependency state machine kernel for `DeadlineTimer` (`./deadline-timer.ts`).
// Directly imported by both `deadline-timer.ts` and `deadline.verify.tla.ts`.

export type ActivePhase =
	| { readonly tag: 'waking'; readonly deferred: boolean }
	| { readonly tag: 'waking_and_pulsing' }
	| { readonly tag: 'draining_pulse'; readonly mergeAnnouncements: boolean }
	| { readonly tag: 'retired_waking' }
	| { readonly tag: 'retired_waking_and_pulsing' }
	| { readonly tag: 'retired_pulsing' };

/** Whether a held deadline for a key in `phase` (or inactive) is eligible to arm/dispatch. */
export const isDeadlineEligible = (phase: ActivePhase | undefined): boolean =>
	phase === undefined || (phase.tag === 'waking' && !phase.deferred);

/** Computes the next deadline timestamp after a wake finishes, optionally merging a concurrent announcement. */
export const mergeWakeDeadline = (
	callbackAtEpochMs: number | null | undefined,
	announcedAt: number | undefined,
	mergeAnnouncements: boolean
): number | undefined => {
	const callbackAt =
		callbackAtEpochMs != null && Number.isFinite(callbackAtEpochMs) ? callbackAtEpochMs : undefined;
	if (!mergeAnnouncements) return callbackAt;
	if (callbackAt === undefined) return announcedAt;
	return announcedAt === undefined ? callbackAt : Math.min(callbackAt, announcedAt);
};

/** Phase transition when a due deadline for `key` is dispatched. */
export const phaseOnDispatch = (
	current: ActivePhase | undefined
): Readonly<{ readonly next: ActivePhase; readonly pulse: boolean }> =>
	current === undefined
		? { next: { tag: 'waking', deferred: false }, pulse: false }
		: { next: { tag: 'waking_and_pulsing' }, pulse: true };

/** Phase transition when an active wake completes. */
export const phaseOnWakeComplete = (
	current: ActivePhase,
	mergeAnnouncements: boolean
): Readonly<{ readonly next: ActivePhase | undefined; readonly applyCompletion: boolean }> => {
	switch (current.tag) {
		case 'waking':
			return { next: undefined, applyCompletion: true };
		case 'waking_and_pulsing':
			return { next: { tag: 'draining_pulse', mergeAnnouncements }, applyCompletion: true };
		case 'retired_waking':
			return { next: undefined, applyCompletion: false };
		case 'retired_waking_and_pulsing':
			return { next: { tag: 'retired_pulsing' }, applyCompletion: false };
		case 'draining_pulse':
		case 'retired_pulsing':
			return { next: current, applyCompletion: false };
	}
};

/** Phase transition when an in-flight pulse completes (`accepted` = whether the waking owner absorbed it). */
export const phaseOnPulseComplete = (
	current: ActivePhase,
	accepted: boolean
): Readonly<{ readonly next: ActivePhase | undefined; readonly keepEntry: boolean }> => {
	switch (current.tag) {
		case 'waking_and_pulsing':
			return { next: { tag: 'waking', deferred: !accepted }, keepEntry: !accepted };
		case 'draining_pulse':
			return { next: undefined, keepEntry: !accepted && current.mergeAnnouncements };
		case 'retired_waking_and_pulsing':
			return { next: { tag: 'retired_waking' }, keepEntry: false };
		case 'retired_pulsing':
			return { next: undefined, keepEntry: false };
		case 'waking':
		case 'retired_waking':
			return { next: current, keepEntry: false };
	}
};

/** Phase transition when a key is retired (`teardown`). */
export const phaseOnRetire = (current: ActivePhase): ActivePhase => {
	switch (current.tag) {
		case 'waking':
			return { tag: 'retired_waking' };
		case 'waking_and_pulsing':
			return { tag: 'retired_waking_and_pulsing' };
		case 'draining_pulse':
			return { tag: 'retired_pulsing' };
		case 'retired_waking':
		case 'retired_waking_and_pulsing':
		case 'retired_pulsing':
			return current;
	}
};
