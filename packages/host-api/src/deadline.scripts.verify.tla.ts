// Direct-import formal verification of production `deadline.kernel.ts`: which deadline a key holds after each event, and
// what a deadline that comes due then would start. The scripts are written from what `DeadlineTimer` promises: a deadline
// due during a wake signals that wake instead of starting another; a signal the wake refuses waits for the wake to end; a
// wake's answer names the next deadline, and one announced meanwhile counts beside it, the earlier winning, exactly when
// the wake says so; a retired key keeps nothing of what was running.
import {
	isDeadlineEligible,
	mergeWakeDeadline,
	phaseOnDispatch,
	phaseOnPulseComplete,
	phaseOnRetire,
	phaseOnWakeComplete,
	type ActivePhase
} from './deadline.kernel.ts';

type Event =
	| Readonly<{ does: 'announce'; at: number }>
	| Readonly<{ does: 'come_due' }>
	| Readonly<{ does: 'end_wake'; next: number | null | undefined; merge: boolean }>
	| Readonly<{ does: 'end_pulse'; accepted: boolean }>
	| Readonly<{ does: 'retire' }>;
type Starts = 'a wake' | 'a pulse' | 'nothing';
/** An event, the deadline held after it, and what a deadline that is due then starts. */
type Step = readonly [event: Event, held: number | undefined, starts: Starts];

type Script =
	| 'a_wake_names_its_next'
	| 'a_wake_names_none'
	| 'a_wake_names_no_instant'
	| 'a_wake_names_the_epoch'
	| 'announced_earlier_and_counted'
	| 'announced_later_and_counted'
	| 'announced_and_counted_alone'
	| 'announced_and_not_counted'
	| 'announced_and_not_counted_alone'
	| 'a_pulse_is_taken'
	| 'a_pulse_is_refused_and_counted'
	| 'a_pulse_is_refused_and_not_counted'
	| 'a_pulse_is_refused_after_an_earlier_one'
	| 'a_pulse_is_refused_after_a_later_one'
	| 'a_pulse_is_refused_after_its_wake'
	| 'a_pulse_is_taken_after_its_wake'
	| 'a_pulse_is_refused_after_a_wake_that_counts_none'
	| 'a_pulse_is_taken_after_a_wake_that_counts_none'
	| 'retired_in_a_wake'
	| 'retired_in_a_wake_and_announced_again'
	| 'retired_with_a_pulse_that_ends_first'
	| 'retired_with_a_wake_that_ends_first'
	| 'retired_after_its_wake';

const announce = (at: number): Event => ({ does: 'announce', at });
const DUE: Event = { does: 'come_due' };
const RETIRE: Event = { does: 'retire' };
const TAKEN: Event = { does: 'end_pulse', accepted: true };
const REFUSED: Event = { does: 'end_pulse', accepted: false };
/** The wake ends and what was announced meanwhile counts. */
const counting = (next: number | null | undefined): Event => ({
	does: 'end_wake',
	next,
	merge: true
});
/** The wake ends and its own answer is the whole of it. */
const alone = (next: number | null | undefined): Event => ({
	does: 'end_wake',
	next,
	merge: false
});

const WOKEN: readonly Step[] = [
	[announce(10), 10, 'a wake'],
	[DUE, undefined, 'a pulse']
];
const PULSED: readonly Step[] = [
	...WOKEN,
	[announce(20), 20, 'a pulse'],
	// one signal at a time
	[DUE, undefined, 'nothing']
];

const SCRIPTS: Readonly<Record<Script, readonly Step[]>> = {
	a_wake_names_its_next: [...WOKEN, [alone(40), 40, 'a wake'], [DUE, undefined, 'a pulse']],
	a_wake_names_none: [...WOKEN, [counting(null), undefined, 'a wake']],
	a_wake_names_no_instant: [
		...WOKEN,
		[alone(Number.NaN), undefined, 'a wake'],
		...WOKEN,
		[alone(Number.POSITIVE_INFINITY), undefined, 'a wake']
	],
	a_wake_names_the_epoch: [...WOKEN, [alone(0), 0, 'a wake']],
	announced_earlier_and_counted: [
		...WOKEN,
		[announce(30), 30, 'a pulse'],
		[counting(40), 30, 'a wake']
	],
	announced_later_and_counted: [
		...WOKEN,
		[announce(50), 50, 'a pulse'],
		[counting(40), 40, 'a wake']
	],
	announced_and_counted_alone: [
		...WOKEN,
		[announce(30), 30, 'a pulse'],
		[counting(undefined), 30, 'a wake']
	],
	announced_and_not_counted: [...WOKEN, [announce(30), 30, 'a pulse'], [alone(40), 40, 'a wake']],
	announced_and_not_counted_alone: [
		...WOKEN,
		[announce(30), 30, 'a pulse'],
		[alone(null), undefined, 'a wake']
	],
	a_pulse_is_taken: [
		...PULSED,
		[TAKEN, undefined, 'a pulse'],
		[announce(30), 30, 'a pulse'],
		[DUE, undefined, 'nothing'],
		[TAKEN, undefined, 'a pulse'],
		[counting(40), 40, 'a wake']
	],
	a_pulse_is_refused_and_counted: [
		...PULSED,
		[REFUSED, 20, 'nothing'],
		[counting(40), 20, 'a wake']
	],
	a_pulse_is_refused_and_not_counted: [
		...PULSED,
		[REFUSED, 20, 'nothing'],
		[alone(40), 40, 'a wake']
	],
	a_pulse_is_refused_after_an_earlier_one: [
		...PULSED,
		[announce(15), 15, 'nothing'],
		[REFUSED, 15, 'nothing']
	],
	a_pulse_is_refused_after_a_later_one: [
		...PULSED,
		[announce(25), 25, 'nothing'],
		[REFUSED, 20, 'nothing']
	],
	a_pulse_is_refused_after_its_wake: [
		...PULSED,
		[counting(40), 40, 'nothing'],
		[REFUSED, 20, 'a wake']
	],
	a_pulse_is_taken_after_its_wake: [
		...PULSED,
		[counting(40), 40, 'nothing'],
		[TAKEN, 40, 'a wake']
	],
	a_pulse_is_refused_after_a_wake_that_counts_none: [
		...PULSED,
		[alone(40), 40, 'nothing'],
		[REFUSED, 40, 'a wake']
	],
	a_pulse_is_taken_after_a_wake_that_counts_none: [
		...PULSED,
		[alone(40), 40, 'nothing'],
		[TAKEN, 40, 'a wake']
	],
	retired_in_a_wake: [
		...WOKEN,
		[RETIRE, undefined, 'nothing'],
		[RETIRE, undefined, 'nothing'],
		[counting(40), undefined, 'a wake']
	],
	retired_in_a_wake_and_announced_again: [
		...WOKEN,
		[RETIRE, undefined, 'nothing'],
		[announce(30), 30, 'nothing'],
		[alone(20), 30, 'a wake']
	],
	retired_with_a_pulse_that_ends_first: [
		...PULSED,
		[RETIRE, undefined, 'nothing'],
		[RETIRE, undefined, 'nothing'],
		[REFUSED, undefined, 'nothing'],
		[counting(40), undefined, 'a wake']
	],
	retired_with_a_wake_that_ends_first: [
		...PULSED,
		[RETIRE, undefined, 'nothing'],
		[counting(40), undefined, 'nothing'],
		[REFUSED, undefined, 'a wake']
	],
	retired_after_its_wake: [
		...PULSED,
		[counting(40), 40, 'nothing'],
		[RETIRE, undefined, 'nothing'],
		[RETIRE, undefined, 'nothing'],
		[REFUSED, undefined, 'a wake']
	]
};

/** One key as `deadline-timer.ts` keeps it: its deadline, the phase of its owner, and the deadline its pulse took. */
type Key = { held: number | undefined; phase: ActivePhase | undefined; pulsed: number | undefined };

const happen = (key: Key, event: Event): void => {
	switch (event.does) {
		case 'announce':
			key.held = Math.min(key.held ?? Infinity, event.at);
			return;
		case 'come_due': {
			const taken = key.held;
			const step = phaseOnDispatch(key.phase);
			key.held = undefined;
			key.phase = step.next;
			if (step.pulse) key.pulsed = taken;
			return;
		}
		case 'end_wake': {
			if (key.phase === undefined) return;
			const step = phaseOnWakeComplete(key.phase, event.merge);
			if (step.applyCompletion) key.held = mergeWakeDeadline(event.next, key.held, event.merge);
			key.phase = step.next;
			return;
		}
		case 'end_pulse': {
			if (key.phase === undefined) return;
			const step = phaseOnPulseComplete(key.phase, event.accepted);
			if (step.keepEntry) key.held = Math.min(key.held ?? Infinity, key.pulsed ?? Infinity);
			key.phase = step.next;
			key.pulsed = undefined;
			return;
		}
		case 'retire':
			key.held = undefined;
			if (key.phase !== undefined) key.phase = phaseOnRetire(key.phase);
	}
};

const wouldStart = (phase: ActivePhase | undefined): Starts =>
	!isDeadlineEligible(phase) ? 'nothing' : phaseOnDispatch(phase).pulse ? 'a pulse' : 'a wake';

let script: Script = 'a_wake_names_its_next';

export const play = (next: Script) => {
	script = next;
};

/** After every event of the script the key holds the deadline written beside it, and a due one starts what is written. */
export const everyDeadlineIsHeldAndStartsAsWritten = () => {
	const key: Key = { held: undefined, phase: undefined, pulsed: undefined };
	return SCRIPTS[script].every(([event, held, starts]) => {
		happen(key, event);
		return key.held === held && wouldStart(key.phase) === starts;
	});
};
