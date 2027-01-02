// Direct-import formal verification of production `rate-windows.kernel.ts`: what a small memory still holds when more
// people ask than it has places for. One reads by the minute, two message the agent by the hour and one starts a job by
// the day, in any order, now and a minute later.
// Proves:
// 1. A limit that is used up stays used up until its window ends, as long as the open windows fit the memory.
// 2. Where they do not fit, what is forgotten ends no later than anything that is kept, the newcomer's own included.
// 3. Nothing open is forgotten but what a newcomer has no place for, one for one.
import { RateWindows, type Charge } from './rate-windows.kernel.ts';

type Ask = 'ana reads' | 'ana messages' | 'ben messages' | 'ana starts';
type Instant = 0 | 60_000;
type Step = { readonly ask: Ask; readonly at: Instant };

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** One fewer than all of them fill. */
const PLACES = 3;
/** Each may ask once a window, so whoever has asked has used it up. */
const ASKS = {
	'ana reads': { rule: 'read', bucket: 'ana', limit: 1, windowMs: MINUTE },
	'ana messages': { rule: 'agent', bucket: 'ana', limit: 1, windowMs: HOUR },
	'ben messages': { rule: 'agent', bucket: 'ben', limit: 1, windowMs: HOUR },
	'ana starts': { rule: 'start', bucket: 'ana', limit: 1, windowMs: DAY }
} satisfies Readonly<Record<Ask, Charge>>;
const ALL: readonly Ask[] = ['ana reads', 'ana messages', 'ben messages', 'ana starts'];
/** By hand: when the window an ask falls in ends. */
const ENDS: Readonly<Record<Instant, Readonly<Record<'reads' | 'messages' | 'starts', number>>>> = {
	0: { reads: MINUTE, messages: HOUR, starts: DAY },
	60_000: { reads: 2 * MINUTE, messages: HOUR, starts: DAY }
};
const endOf = ({ ask, at }: Step): number => {
	const ends = ENDS[at];
	if (ask === 'ana starts') return ends.starts;
	return ask === 'ana reads' ? ends.reads : ends.messages;
};

let now: Instant = 0;
let steps: readonly Step[] = [];

export function ask(who: Ask) {
	if (steps.length === 4) return;
	steps = [...steps, { ask: who, at: now }];
}
export function aMinuteLater() {
	if (now === 0) now = 60_000;
}

/** Whether `who` may ask at `at`, after `told`. */
const mayAsk = (told: readonly Step[], who: Ask, at: Instant): boolean => {
	const memory = new RateWindows(PLACES);
	for (const step of told) memory.charge([ASKS[step.ask]], step.at);
	return memory.charge([ASKS[who]], at).ok;
};
/** Who asked in a window still open at `at`. */
const open = (told: readonly Step[], at: Instant): readonly Ask[] =>
	ALL.filter((who) => told.some((step) => step.ask === who && endOf(step) > at));
/** Whom of those the memory still counts after `told`: asked once more, they are refused. */
const held = (told: readonly Step[], at: Instant): readonly Ask[] =>
	open(told, at).filter((who) => !mayAsk(told, who, at));

/** Whether the windows open after each ask found their place: then the law below says that every one is still counted. */
const fit = (): boolean =>
	steps.every((step, at) => open(steps.slice(0, at + 1), step.at).length <= PLACES);

export function aLimitUsedUpStaysUsedUpWhileTheOpenWindowsFit() {
	if (!fit()) return true;
	const usedUp = open(steps, now);
	return ALL.every((who) => mayAsk(steps, who, now) === !usedUp.includes(who));
}

/** What the last ask made the memory hold no longer, the ask itself included, and what it holds after it. */
const lastAsk = () => {
	const last = steps.at(-1);
	// the clock has moved on since: the state before it told of this ask
	if (last === undefined || last.at !== now) return { before: [], forgotten: [], kept: [] };
	const prior = held(steps.slice(0, -1), last.at);
	const before = prior.includes(last.ask) ? prior : [...prior, last.ask];
	const kept = held(steps, last.at);
	return { before, forgotten: before.filter((who) => !kept.includes(who)), kept };
};

export function whatEndsSoonestIsForgottenFirst() {
	if (fit()) return true;
	const { forgotten, kept } = lastAsk();
	return forgotten.every((gone) =>
		kept.every((one) => endOf({ ask: gone, at: now }) <= endOf({ ask: one, at: now }))
	);
}

export function onlyWhatHasNoPlaceIsForgotten() {
	if (fit()) return true;
	const { before, forgotten } = lastAsk();
	return forgotten.length === Math.max(0, before.length - PLACES);
}
