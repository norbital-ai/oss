// Pure zero-dependency sign-in code kernel (`session.ts` and `sign-in-code.verify.tla.ts`): how long a code may be
// guessed, and what each guess writes.

/** The wrong guesses that spend a code. */
export const ATTEMPTS = 3;

/** An address's one challenge: the MAC of the code last sent to it, the wrong guesses at it, and its end (epoch ms). */
export type Challenge = {
	readonly code_mac: string;
	readonly attempts: number;
	readonly expires_at: number;
};

/** The challenge a send leaves in place of any before it: a fresh code, no guess against it. */
export const sentCode = (code_mac: string, nowMs: number, lifeMs: number): Challenge => ({
	code_mac,
	attempts: 0,
	expires_at: nowMs + lifeMs
});

/** Whether a code may still be guessed: a spent or expired one is refused before anything is compared. */
export const guessable = (
	challenge: Pick<Challenge, 'attempts' | 'expires_at'>,
	nowMs: number
): boolean => challenge.attempts < ATTEMPTS && nowMs < challenge.expires_at;

/**
 * What a compared guess writes: a right one uses the code up, a wrong one spends an attempt. Either writes only while
 * the challenge's `unchanged` columns are what the guess read. A resend replaces the challenge, so an earlier guess
 * neither uses nor spends the new code; and a right guess that a wrong one overtook is refused, or parallel guesses would
 * have more tries than `ATTEMPTS`. Wrong ones never wait for each other: each counts.
 */
export const guessed = (
	right: boolean
): { readonly write: 'use' | 'spend'; readonly unchanged: readonly (keyof Challenge)[] } =>
	right
		? { write: 'use', unchanged: ['code_mac', 'expires_at', 'attempts'] }
		: { write: 'spend', unchanged: ['code_mac', 'expires_at'] };
