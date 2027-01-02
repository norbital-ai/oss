// One turn per conversation (`running-turns.ts`, `conversation.sql.ts` and `conversation.verify.tla.ts`): what a request
// to run one comes to, what is left to do as one ends, and what each move of the conversation's row takes and leaves.
//
// Input is a queued message, and a queued run stands behind it, so no process death strands it. A turn takes what waits
// at each step and answers only once nothing does: input that lands after that is the next turn's.

/** Who asks for a conversation's turn: `drain` leaves it to one that runs, `kick` waits for that one to end. */
export type Asker = 'drain' | 'kick';
/**
 * What asking comes to. `Start`: none runs, so it starts one. `Look`: none runs, and it starts one if input waits.
 * `Ring`, `Follow`: one runs and is told that input landed, which its next step takes; who follows looks once it ended.
 */
export type Asked<T> =
	| { readonly _tag: 'Start' }
	| { readonly _tag: 'Look' }
	| { readonly _tag: 'Ring' }
	| { readonly _tag: 'Follow'; readonly turn: T };
/** `turn`: the conversation's in this process, if one runs. */
export const asked = <T>(by: Asker, turn: T | undefined): Asked<T> => {
	if (turn === undefined) return { _tag: by === 'kick' ? 'Look' : 'Start' };
	return by === 'kick' ? { _tag: 'Follow', turn } : { _tag: 'Ring' };
};
/** What whoever started a turn does once it ended. It looks for those that only rang it: it may have had no next step. */
export const ended = (rung: boolean): 'look' | 'rest' => (rung ? 'look' : 'rest');
/** Whether a look starts a turn: one with nothing to take would only flash the conversation as running. */
export const starts = (waiting: boolean): boolean => waiting;

/**
 * Whether the run behind a conversation goes with a turn that was cut (a card waits for the person, a limit, a failure).
 * It stays for input that landed since the turn `took` its own. A turn that took none was started for what still waits
 * and said that it failed: its run would only have the next one say so again, every few minutes.
 */
export const runGoes = (waiting: boolean, took: boolean): boolean => !(waiting && took);

export type Status = 'idle' | 'running' | 'stopped';
export type Move = {
	/** The status it takes a conversation in: that one, or any but that one; none: any. */
	readonly from?: { readonly is: Status } | { readonly but: Status };
	/** Only the turn that holds the conversation makes it. */
	readonly by?: 'holder';
	/** It is not made while input waits. */
	readonly unless?: 'waiting';
	/** The status it leaves; none: the one it found. */
	readonly to?: Status;
	/** Who holds the conversation after it: the turn that makes it, or none. */
	readonly leaves: 'held' | 'free';
};
export const MOVES = {
	claim: { from: { but: 'stopped' }, to: 'running', leaves: 'held' },
	/** An interrupted turn: the conversation reads `running` until another goes on from it. */
	release: { from: { is: 'running' }, by: 'holder', leaves: 'free' },
	answer: { from: { is: 'running' }, by: 'holder', unless: 'waiting', to: 'idle', leaves: 'free' },
	cut: { from: { is: 'running' }, by: 'holder', to: 'idle', leaves: 'free' },
	stop: { to: 'stopped', leaves: 'free' }
} as const satisfies Readonly<Record<string, Move>>;
