// Direct-import formal verification of production `conversation.kernel.ts`, its answers one by one.
// Every request, every end of a turn and every move of the row is held against the answer written here, so a kernel that
// never starts a turn, or has everybody wait, fails as one that starts two does.
// Proves:
// 1. One that kicks waits for the turn that runs and then looks; one that drains leaves its input to it, and starts one
//    at once where none runs.
// 2. Whoever started a turn looks again only for those that left input to it, and a look starts one only for input.
// 3. The run behind a conversation stays exactly for input that landed since a turn that was cut took its own.
// 4. A turn claims any conversation but a stopped one; only its holder releases, answers or is cut, and only while it
//    runs; an answer alone waits for the input to be taken; a stop takes whatever it finds.
import {
	asked,
	ended,
	MOVES,
	runGoes,
	starts,
	type Asker,
	type Move,
	type Status
} from './conversation.kernel.ts';

type Ask = 'drain, none runs' | 'kick, none runs' | 'drain, one runs' | 'kick, one runs';
const ASKS: Readonly<Record<Ask, readonly [by: Asker, turn: string | undefined, does: string]>> = {
	'drain, none runs': ['drain', undefined, 'Start'],
	'kick, none runs': ['kick', undefined, 'Look'],
	'drain, one runs': ['drain', 'turn 7', 'Ring'],
	'kick, one runs': ['kick', 'turn 7', 'Follow turn 7']
};

/** What each move takes: the statuses, whether another than the holder makes it, and whether it is made over input. */
const TAKES: Readonly<
	Record<
		keyof typeof MOVES,
		{
			readonly from: readonly Status[];
			readonly anybody: boolean;
			readonly overInput: boolean;
			readonly to: Status | 'as it was';
			readonly held: boolean;
		}
	>
> = {
	claim: {
		from: ['idle', 'running'],
		anybody: true,
		overInput: true,
		to: 'running',
		held: true
	},
	release: { from: ['running'], anybody: false, overInput: true, to: 'as it was', held: false },
	answer: { from: ['running'], anybody: false, overInput: false, to: 'idle', held: false },
	cut: { from: ['running'], anybody: false, overInput: true, to: 'idle', held: false },
	stop: {
		from: ['idle', 'running', 'stopped'],
		anybody: true,
		overInput: true,
		to: 'stopped',
		held: false
	}
};

let ask: Ask = 'drain, none runs';
let move: keyof typeof MOVES = 'claim';
let status: Status = 'idle';
let yes = false;
let other = false;

export function isAsked(as: Ask) {
	ask = as;
}
export function isMade(as: keyof typeof MOVES, of: Status) {
	move = as;
	status = of;
}
/** The two things an answer turns on: `rung` or `waiting`, and `took`. */
export function holds(first: boolean, second: boolean) {
	yes = first;
	other = second;
}

export function eachRequestComesToItsOwnAnswer() {
	const [by, turn, does] = ASKS[ask];
	const next = asked(by, turn);
	return (next._tag === 'Follow' ? `Follow ${next.turn}` : next._tag) === does;
}

export function aLookIsForInputThatWasLeftAndWaits() {
	return ended(yes) === (yes ? 'look' : 'rest') && starts(yes) === yes;
}

export function theRunStaysForInputThatLandedSince() {
	return runGoes(yes, other) === !(yes && other);
}

export function eachMoveTakesAndLeavesItsOwn() {
	const due = TAKES[move];
	const { from, by, unless, to, leaves }: Move = MOVES[move];
	const taken = from === undefined || ('is' in from ? from.is === status : from.but !== status);
	return (
		taken === due.from.includes(status) &&
		(by === undefined) === due.anybody &&
		(unless === undefined) === due.overInput &&
		(to ?? 'as it was') === due.to &&
		(leaves === 'held') === due.held
	);
}
