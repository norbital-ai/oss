// Direct-import formal verification of production `turn-machine.kernel.ts`: the count of cache drops.
// A turn opens on what the conversation's last call read, makes calls of its own and writes checkpoints, in any order.
// Proves that a call's cache read is judged by the conversation's last call, whichever turn made it, until a checkpoint
// starts a new prefix; and that an earlier turn no longer counts once this one made a call.
import { TurnState } from './turn-machine.kernel.ts';

type Tokens = 0 | 12;

/** What happened, oldest first, for the real class to live through. */
let history: readonly ('follows' | 'checkpoint' | Tokens)[] = [];
/** The tokens the conversation's last call left cached. */
let held: Tokens = 0;
let called = false;

const usageOf = (cached: number) => ({ input: 12, output: 1, cached });
const lived = () => {
	const state = new TurnState();
	for (const event of history) {
		if (event === 'follows') state.follows(12);
		else if (event === 'checkpoint') {
			state.compacting();
			state.compacted(true);
		} else state.spend(usageOf(event));
	}
	return state;
};

export function opensOnTheLastTurn() {
	if (history.length > 0) return;
	history = ['follows'];
	held = 12;
}

/** Each later step says again what the last turn read. */
export function hearsOfTheLastTurnAgain() {
	if (!called || history.length > 3) return;
	history = [...history, 'follows'];
}

export function calls(cached: Tokens) {
	if (history.length > 3) return;
	history = [...history, cached];
	held = cached;
	called = true;
}

/** (a checkpoint is a call of its own, so a turn has made one by then) */
export function writesACheckpoint() {
	if (!called || history.length > 3) return;
	history = [...history, 'checkpoint'];
	held = 0;
}

export function aDropIsJudgedByTheConversationsLastCall() {
	return [0, 5, 6, 12].every((cached) => lived().spend(usageOf(cached)) === cached < held / 2);
}
