// Direct-import formal verification of production `held.kernel.ts`: an answer kept in memory beside what was noted before
// its read began, as `Held.reading` keeps it.
// Two readers ask at any point for a switch that an administrator turns twice, and a turn commits a step before it counts
// as finished. Each read sees the switch as it stood at one moment after the read began, and its answer is kept a step
// later, in whichever order the readers end.
// Proves:
// 1. A turn that finished before a reader asked is in what that reader is told, from memory or not.
// 2. An answer is given again exactly while no turn finished since its read began, and never past the next one.
import { stands, unwritten, type ReadBegan } from './held.kernel.ts';

type Reader = 'one' | 'two';
/** How often the switch was turned: what a read answers. */
type Turns = 0 | 1 | 2;

type Kept = {
	readonly began: ReadBegan;
	readonly turns: Turns;
	/** By the rule: a turn finished since its read began. */
	readonly written: boolean;
};
type Reading = {
	readonly began: ReadBegan;
	/** None until its statement ran. */
	readonly turns: Turns | null;
	readonly written: boolean;
	/** The turns that had finished when it asked. */
	readonly owes: Turns;
};

let turned: Turns = 0;
/** The last turn committed, and its statement has not ended. */
let ending = false;
let kept: Kept | null = null;
let reading: Readonly<Record<Reader, Reading | null>> = { one: null, two: null };
let toldTooOld = false;

/** The turns that finished: all but one that is ending. */
const finished = (): Turns => (ending ? (turned === 2 ? 1 : 0) : turned);
const again = (answer: Kept): boolean => stands(answer.began, finished(), 0, 1);

export function ask(reader: Reader) {
	if (reading[reader] !== null) return;
	if (kept !== null && again(kept)) {
		if (kept.turns < finished()) toldTooOld = true;
		return;
	}
	const began = { at: 0, writes: finished() };
	reading = { ...reading, [reader]: { began, turns: null, written: false, owes: finished() } };
}
export function see(reader: Reader) {
	const read = reading[reader];
	if (read !== null && read.turns === null)
		reading = { ...reading, [reader]: { ...read, turns: turned } };
}
export function answer(reader: Reader) {
	const read = reading[reader];
	if (read === null || read.turns === null) return;
	if (read.turns < read.owes) toldTooOld = true;
	kept = { began: read.began, turns: read.turns, written: read.written };
	reading = { ...reading, [reader]: null };
}
export function turn() {
	if (ending || turned === 2) return;
	turned = turned === 0 ? 1 : 2;
	ending = true;
}
export function turnEnds() {
	if (!ending) return;
	ending = false;
	const late = (read: Reading | null) => (read === null ? null : { ...read, written: true });
	reading = { one: late(reading.one), two: late(reading.two) };
	if (kept !== null) kept = { ...kept, written: true };
}

export function aFinishedTurnIsInEveryLaterAnswer() {
	return !toldTooOld && (kept === null || !again(kept) || kept.turns >= finished());
}
export function anAnswerIsGivenAgainUntilATurnFinishes() {
	return (
		kept === null ||
		(again(kept) === !kept.written && unwritten(kept.began, finished()) === !kept.written)
	);
}
