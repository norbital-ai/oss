// Direct-import formal verification of `sign-in-code.kernel.ts`.
// One address, its challenge, codes sent again while others are being guessed, and two guesses in flight at once: each
// reads the challenge when it is typed and writes later, after whatever the other guess, a resend or the clock did.
// Its write is modelled as PostgreSQL runs it: on the row as it is then, where the `unchanged` columns still match.
// Proves:
// 1. A code signs in only while fewer than `ATTEMPTS` wrong guesses landed on it, parallel ones counted.
// 2. A code signs in once.
// 3. Only the code last sent to the address signs in, typed after it was sent and before it expired.
// 4. After a resend, an earlier guess neither uses the new code nor spends its attempts.
// 5. A right guess at the code as it was read signs in, a wrong one never does and always counts.
// 6. A code takes `ATTEMPTS` wrong guesses, three, until the instant it ends.
import { ATTEMPTS, guessable, guessed, sentCode, type Challenge } from './sign-in-code.kernel.ts';

type Slot = 'one' | 'two';
type Code = '111111' | '222222';
type Guess = {
	readonly read: Challenge;
	readonly right: boolean;
	readonly typedAt: number;
	/** Which send's code it was compared with. */
	readonly send: number;
};

const LIFE = 1;
const LAST = 1;
const MOST_SENDS = 2;

let now = 0;
let challenge: Challenge | null = null;
/** The sends so far, and what the last one left; the challenge is that one's until its code is used. */
let sends = 0;
let last: Challenge | null = null;
let wrongOnCode = 0;
let guesses: Readonly<Record<Slot, Guess | null>> = { one: null, two: null };
/** The last send whose code signed someone in. */
let used = 0;
let usedSpent = false;
let usedTwice = false;
let usedOutsideLife = false;
let crossedResend = false;
let wrongGuessSignedIn = false;
let rightGuessRefused = false;
let wrongGuessLost = false;

/** Two sends of one code in one instant would be one challenge: the codes are random, a fixed one is sent by the clock. */
export function send(code: Code) {
	const next = sentCode(code, now, LIFE);
	// the two codes are alike: the first one sent is the first
	if (sends >= MOST_SENDS || (sends === 0 && code !== '111111')) return;
	if (last?.code_mac === next.code_mac && last.expires_at === next.expires_at) return;
	challenge = next;
	last = next;
	sends += 1;
	wrongOnCode = 0;
}

/** The two slots are alike: the second is filled while the first one's guess is in flight. */
export function type(slot: Slot, code: Code) {
	if (slot === 'two' && guesses.one === null) return;
	if (guesses[slot] !== null || challenge === null || !guessable(challenge, now)) return;
	guesses = {
		...guesses,
		[slot]: { read: challenge, right: code === challenge.code_mac, typedAt: now, send: sends }
	};
}

export function land(slot: Slot) {
	const guess = guesses[slot];
	if (guess === null) return;
	guesses = { ...guesses, [slot]: null };
	const row = challenge;
	const { write, unchanged } = guessed(guess.right);
	const untouched = row !== null && guess.send === sends && row.attempts === guess.read.attempts;
	const lands = row !== null && unchanged.every((column) => row[column] === guess.read[column]);
	if (guess.right && untouched && !(lands && write === 'use')) rightGuessRefused = true;
	if (!guess.right && lands && write !== 'spend') wrongGuessSignedIn = true;
	// another wrong guess in between neither saves this one nor is saved by it
	if (!guess.right && row !== null && guess.send === sends && !(lands && write === 'spend'))
		wrongGuessLost = true;
	if (row === null || !unchanged.every((column) => row[column] === guess.read[column])) return;
	if (guess.send !== sends) crossedResend = true;
	if (write === 'spend') {
		challenge = { ...row, attempts: row.attempts + 1 };
		wrongOnCode += 1;
		return;
	}
	if (wrongOnCode >= ATTEMPTS) usedSpent = true;
	if (used === sends) usedTwice = true;
	if (guess.typedAt >= row.expires_at || guess.typedAt < row.expires_at - LIFE)
		usedOutsideLife = true;
	challenge = null;
	used = sends;
	wrongOnCode = 0;
}

export function tick() {
	if (now < LAST) now += 1;
}

export function aSpentCodeNeverSignsIn() {
	return !usedSpent && (challenge === null || challenge.attempts === wrongOnCode);
}

export function aCodeSignsInOnce() {
	return !usedTwice && (challenge === null || used < sends);
}

export function onlyACodeInItsLifeSignsIn() {
	return !usedOutsideLife;
}

export function aResendEndsEarlierGuesses() {
	return !crossedResend;
}

export function aGuessDoesWhatItWas() {
	return !wrongGuessSignedIn && !rightGuessRefused && !wrongGuessLost;
}

export function aCodeTakesThreeWrongGuessesUntilItEnds() {
	const fresh = sentCode('111111', now, 2);
	const after = (attempts: number, at: number) => guessable({ ...fresh, attempts }, at);
	return (
		fresh.code_mac === '111111' &&
		fresh.attempts === 0 &&
		fresh.expires_at === now + 2 &&
		after(0, now) &&
		after(2, now + 1) &&
		!after(3, now) &&
		!after(4, now) &&
		!after(0, now + 2) &&
		!after(0, now + 3)
	);
}
