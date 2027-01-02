// Direct-import formal verification of production `held.kernel.ts`: how long an answer stands when nothing here wrote.
// One reader asks at any point for a switch that another activation turns once, which this one never counts. The clock
// goes on by steps of a third of the memo, and may step back.
// Proves:
// 1. An answer is given again exactly while less than the memo passed since its read began, whichever way the clock went.
// 2. Another activation's turn is in what everybody is told who asks a memo or more after it.
// 3. A write that finished here ends it at any age.
import { stands, type ReadBegan } from './held.kernel.ts';

type Clock = 0 | 1 | 2 | 3 | 4 | 5;
const MEMO = 3;
const LAST = 5;

let clock: Clock = 0;
let steppedBack = false;
/** When another activation turned the switch. */
let turnedAt: Clock | null = null;
let kept: { readonly began: ReadBegan; readonly turned: boolean } | null = null;
let reading: { readonly began: ReadBegan; readonly turned: boolean | null } | null = null;

const again = (began: ReadBegan): boolean => stands(began, 0, clock, MEMO);

export function ask() {
	if (reading !== null || (kept !== null && again(kept.began))) return;
	reading = { began: { at: clock, writes: 0 }, turned: null };
}
export function see() {
	if (reading !== null && reading.turned === null)
		reading = { ...reading, turned: turnedAt !== null };
}
export function answer() {
	if (reading === null || reading.turned === null) return;
	kept = { began: reading.began, turned: reading.turned };
	reading = null;
}
export function turnElsewhere() {
	if (turnedAt === null) turnedAt = clock;
}
export function timePasses() {
	if (clock !== LAST)
		clock = clock === 0 ? 1 : clock === 1 ? 2 : clock === 2 ? 3 : clock === 3 ? 4 : 5;
}
export function clockStepsBack(to: 0 | 2) {
	if (clock !== LAST || steppedBack) return;
	clock = to;
	steppedBack = true;
}

export function anAnswerStandsForLessThanTheMemo() {
	if (kept === null) return true;
	const age = clock - kept.began.at;
	return again(kept.began) === [-2, -1, 0, 1, 2].includes(age);
}
export function anotherActivationsTurnIsToldWithinTheMemo() {
	if (steppedBack || kept === null || turnedAt === null || clock - turnedAt < MEMO) return true;
	return kept.turned || !again(kept.began);
}
export function aWriteHereEndsAnAnswerOfAnyAge() {
	return kept === null || !stands(kept.began, 1, clock, MEMO);
}
