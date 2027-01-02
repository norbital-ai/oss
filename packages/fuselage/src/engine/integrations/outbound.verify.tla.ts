// Direct-import formal verification of production `outbound.kernel.ts`.
// One message and the attempt that holds it, whose link goes down and comes back and whose host may die at any point. An
// attempt that outlives its lease is one that died: each statement it runs later names a claim that is gone, the renewal
// before a handoff too (`queue.ts`). The statements are modelled as PostgreSQL runs them (`outbound.sql.ts`): the claim,
// that renewal, what each end writes, and a connect's `resume`.
// What the code relies on: a provider with `idempotent_sends` gives a repeat of a message's id the receipt of the first,
// and drops it. Of any other provider a repeat reaches the customer again.
// Proves:
// 1. The customer never gets a message twice, and one no attempt ended unclear is never given up as uncertain.
// 2. A message is `sent` on the provider's receipt alone, and the receipt an attempt brings home settles it.
// 3. Of a provider that drops no repeats, a message that waits or failed is one the customer does not have.
// 4. What is settled never moves again, and no answer leads to a ninth attempt. (an attempt that died is no answer)
// 5. A link that is down spends no attempt: its message waits, and is due as soon as the link is back, even where that was
//    while its attempt was finding it down.
import {
	claimedHandoff,
	handoff,
	hands,
	unsent,
	type Handoff,
	type SendEnd
} from './outbound.kernel.ts';

/** What becomes of a message handed to a provider, and what the attempt hears of it. */
type Fate =
	| 'taken'
	| 'taken, unheard'
	| 'not taken, unheard'
	| 'refused'
	| 'refused for now'
	| 'another host took over';
type Attempt = {
	readonly holds: Handoff;
	/** What it heard, once it did. */
	readonly end: SendEnd | 'receipt' | null;
};

const HEARS: Readonly<Record<Fate, SendEnd | 'receipt'>> = {
	taken: 'receipt',
	'taken, unheard': 'unclear',
	'not taken, unheard': 'unclear',
	refused: 'refused',
	'refused for now': 'refused_for_now',
	'another host took over': 'fenced'
};
/** Where the model stops claiming: a message new to it, and one tried six times before. */
const STOPS: readonly number[] = [2, 9];

let repeats: 'reach the customer' | 'are dropped' = 'reach the customer';
let status: 'new' | 'queued' | 'sending' | 'sent' | 'uncertain' | 'failed' = 'new';
let attempts = 0;
let due: 'now' | 'later' | 'tomorrow' = 'now';
/** A connect made it due while its attempt was under way (`next_attempt_at` is past `claimed_at`). */
let calledFor = false;
let attempt: Attempt | null = null;
let linkUp = true;

let copies = 0;
let receipts = 0;
/** An attempt of it ended, or died, with nobody knowing whether it was taken. */
let unanswered = false;
/** Every attempt so far found the link down. */
let onlyDown = true;
let movedAtRest = false;
let triedPastTheLast = false;

const idempotent = () => repeats === 'are dropped';
const settle = (next: 'queued' | 'sent' | 'uncertain' | 'failed', wait: typeof due) => {
	if (status !== 'sending') movedAtRest = true;
	status = next;
	due = wait;
};

/** It is queued for a provider of one kind or the other, or has been tried six times and refused for now each time. */
export function queue(repeated: typeof repeats, tried: 0 | 6) {
	if (status !== 'new') return;
	status = 'queued';
	repeats = repeated;
	attempts = tried;
	onlyDown = tried === 0;
}

/** A delivery pass claims it: due, or left `sending` by an attempt that is no more. */
export function claim() {
	const claimable = status === 'queued' ? due === 'now' : status === 'sending' && attempt === null;
	if (!claimable || STOPS.includes(attempts)) return;
	attempt = { holds: claimedHandoff(status, idempotent()), end: null };
	status = 'sending';
	attempts += 1;
	calledFor = false;
}

/** Its files cannot be read, now or ever: it goes no further. */
export function filesFail(how: 'refused' | 'unclear') {
	if (attempt !== null && attempt.end === null && hands(attempt.holds))
		attempt = { ...attempt, end: how };
}

/** The attempt renews its claim and hands the message over, if it may. */
export function handOver(fate: Fate) {
	if (attempt === null || attempt.end !== null) return;
	if (!hands(attempt.holds)) {
		attempt = { ...attempt, end: 'unclear' };
		return;
	}
	calledFor = false;
	const holds = handoff(idempotent());
	if (!linkUp) {
		attempt = { holds, end: 'link_down' };
		return;
	}
	// a provider that drops repeats and has the message says so again, or is not heard
	const repeat = idempotent() && copies > 0;
	const end = HEARS[fate];
	if (repeat && end !== 'receipt' && end !== 'unclear') return;
	if ((fate === 'taken' || fate === 'taken, unheard') && !repeat) copies += 1;
	attempt = { holds, end };
}

/** What it heard is written. */
export function write() {
	if (attempt === null || attempt.end === null) return;
	const { end, holds } = attempt;
	attempt = null;
	if (end !== 'link_down') onlyDown = false;
	if (end === 'receipt') {
		receipts += 1;
		return settle('sent', 'now');
	}
	if (end === 'unclear' || end === 'fenced') unanswered = true;
	const left = unsent(end, holds, attempts);
	if (left.to === 'queued' && attempts >= 8) triedPastTheLast = true;
	if (left.to !== 'parked') return settle(left.to, 'later');
	attempts -= 1;
	settle('queued', calledFor ? 'now' : 'tomorrow');
}

export function theHostDies() {
	if (attempt === null) return;
	attempt = null;
	unanswered = true;
	onlyDown = false;
}
/** A retry's wait, or the day a message waits for its link. */
export function theWaitEnds() {
	if (status === 'queued') due = 'now';
}

export function theLinkGoesDown() {
	linkUp = false;
}
/** The link connects, and then its messages are due (`resume`), one whose attempt is under way too. */
export function theLinkConnects() {
	if (linkUp) return;
	linkUp = true;
	if (status === 'queued') due = 'now';
	if (status === 'sending') calledFor = true;
}

export const theCustomerNeverGetsItTwice = () => copies <= 1;
export const uncertainOnlyWhereNobodyKnows = () => status !== 'uncertain' || unanswered;
export const sentIsTheProvidersWord = () =>
	(status === 'sent') === receipts > 0 && receipts <= 1 && (status !== 'sent' || copies === 1);
/** One that drops repeats may hold a message that waits: asking again is how to learn what became of it. */
export const whatWaitsOrFailedWasNotDelivered = () =>
	idempotent() || copies === 0 || (status !== 'queued' && status !== 'failed');
export const aSettledMessageNeverMovesAgain = () => !movedAtRest;
export const noAnswerLeadsToANinthAttempt = () => !triedPastTheLast;
export const aLinkThatIsDownSpendsNothing = () =>
	!onlyDown || (attempts === 0 && status === 'queued') || status === 'sending' || status === 'new';
export const aMessageWaitsForItsLinkOnlyWhileItIsDown = () =>
	status !== 'queued' || due !== 'tomorrow' || !linkUp;
