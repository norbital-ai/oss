// Direct-import formal verification of production `rate-windows.kernel.ts`: who is let in, and how long the rest wait.
// Two people ask up to three times, at any of four instants and in any order, so the clock also steps back. Every ask
// charges its person's own one a minute and the two an hour the workspace shares.
// Proves:
// 1. An ask inside both limits is let in, the last place included; one past either is refused, and a refusal counts.
// 2. A window that rolls over starts from nothing, and one a clock steps back into still holds what it counted.
// 3. A refusal says how many seconds are left of the longest window it was refused by.
import { RateWindows, resetAfter, windowStart, type Charge } from './rate-windows.kernel.ts';

type Person = 'ana' | 'ben';
type Instant = 59_000 | 59_999 | 60_000 | 61_500;
type Ask = { readonly who: Person; readonly at: Instant };

const MINUTE = 60_000;
const HOUR = 3_600_000;
/** By hand: the minute each instant falls in, and the seconds left of its minute and of its hour, rounded up. */
const LEFT: Readonly<
	Record<
		Instant,
		{ readonly minute: 0 | 60_000; readonly ofMinute: number; readonly ofHour: number }
	>
> = {
	59_000: { minute: 0, ofMinute: 1, ofHour: 3541 },
	59_999: { minute: 0, ofMinute: 1, ofHour: 3541 },
	60_000: { minute: 60_000, ofMinute: 60, ofHour: 3540 },
	61_500: { minute: 60_000, ofMinute: 59, ofHour: 3539 }
};

const own = (who: Person): Charge => ({ rule: 'act', bucket: who, limit: 1, windowMs: MINUTE });
const shared: Charge = { rule: 'act', bucket: 'workspace', limit: 2, windowMs: HOUR };

let asks: readonly Ask[] = [];

export function ask(who: Person, at: Instant) {
	if (asks.length === 3) return;
	asks = [...asks, { who, at }];
}

/** What the last ask was told, and how many buckets are held after it. */
const answered = () => {
	const windows = new RateWindows();
	const verdicts = asks.map(({ who, at }) => windows.charge([own(who), shared], at));
	return { verdict: verdicts.at(-1), size: windows.size };
};
/** How many asks the last one's own minute has seen, itself included. */
const inItsMinute = ({ who, at }: Ask): number =>
	asks.filter((one) => one.who === who && LEFT[one.at].minute === LEFT[at].minute).length;

export function anAskInsideItsLimitsIsLetInAndOnePastThemIsNot() {
	const last = asks.at(-1);
	if (last === undefined) return true;
	return answered().verdict?.ok === (inItsMinute(last) <= 1 && asks.length <= 2);
}

export function aRefusalSaysHowLongIsLeft() {
	const last = asks.at(-1);
	const { verdict } = answered();
	if (last === undefined || verdict === undefined || verdict.ok) return true;
	const { ofMinute, ofHour } = LEFT[last.at];
	return verdict.retryAfter === (asks.length > 2 ? ofHour : ofMinute);
}

export function theLastOfSeveralWindowsToResetIsToldForAnInstant() {
	return asks.every(({ who, at }) => {
		const { minute, ofMinute, ofHour } = LEFT[at];
		return (
			windowStart(at, MINUTE) === minute &&
			windowStart(at, HOUR) === 0 &&
			resetAfter([own(who)], at) === ofMinute &&
			resetAfter([own(who), shared], at) === ofHour &&
			resetAfter([shared, own(who)], at) === ofHour &&
			// with nothing charged there is nothing to wait for, and a client is still told to wait a second
			resetAfter([], at) === 1
		);
	});
}

/** One bucket a person and minute, and one for the hour the workspace shares. */
export function onlyTheBucketsChargedAreHeld() {
	const minutes = new Set(asks.map(({ who, at }) => `${who} ${LEFT[at].minute}`));
	return answered().size === minutes.size + (asks.length > 0 ? 1 : 0);
}
