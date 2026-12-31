// Direct-import formal verification of production `patch.kernel.ts` `decideViewPut` and `ownBytes`: memory follows
// answers, not listeners. Proves the cell's count is the length of each distinct answer some view holds, once, through
// every taking, changing and letting go; that the cell refuses only what would take it past its limit, so never a
// listener more of an answer it holds; and that the two limits hold. Bounds: three views of one read; two answers
// that fit a view, of which the cell holds one but not both, and one the cell has room for that no view may hold.
import { decideViewPut, ownBytes } from './patch.kernel.ts';

const MAX_SUB = 10;
const MAX_CELL = 14;
type Answer = 'a' | 'b' | 'big';
const BYTES: { readonly [A in Answer]: number } = { a: 8, b: 8, big: 12 };

let first: Answer | 'none' = 'none';
let second: Answer | 'none' = 'none';
let third: Answer | 'none' = 'none';
let retained = 0;
let refusedWithRoom = false;

type View = 1 | 2 | 3;
const held = (view: View) => (view === 1 ? first : view === 2 ? second : third);
const hold = (view: View, answer: Answer | 'none') => {
	if (view === 1) first = answer;
	else if (view === 2) second = answer;
	else third = answer;
};
/** An answer as `view` counts it: how many of the other views hold it. */
const counted = (view: View, answer: Answer) => ({
	bytes: BYTES[answer],
	others: ([1, 2, 3] as const).filter((other) => other !== view && held(other) === answer).length
});
/** The length of each distinct answer the views hold, once: what the cell should count. */
const distinct = (holds: readonly (Answer | 'none')[]): number => {
	let bytes = 0;
	for (const answer of new Set(holds)) if (answer !== 'none') bytes += BYTES[answer];
	return bytes;
};
/** A view lets go of the answer it holds, as the hub drops one. */
const letGo = (view: View) => {
	const current = held(view);
	if (current !== 'none') retained -= ownBytes(counted(view, current));
	hold(view, 'none');
};

/** A view takes an answer: its first, another, or the one it holds again. */
export function takes(view: View, answer: Answer) {
	const current = held(view),
		next = counted(view, answer);
	const decision = decideViewPut({
		sameView: true,
		currentVersion: 0,
		expectedVersion: 0,
		next,
		current: current === 'none' ? undefined : counted(view, current),
		totalRetainedBytes: retained,
		maxSubscriptionBytes: MAX_SUB,
		maxCellBytes: MAX_CELL
	});
	if (decision.kind === 'accept') {
		retained = decision.nextRetainedBytes;
		hold(view, answer);
	} else if (decision.kind === 'drop_error') {
		const after = distinct(
			([1, 2, 3] as const).map((other) => (other === view ? answer : held(other)))
		);
		if (decision.code === 'cell_budget' && after <= MAX_CELL) refusedWithRoom = true;
		letGo(view);
	}
}
export function drops(view: View) {
	letGo(view);
}

/** The cell counts each distinct answer once, however many views hold it. */
export function theCellCountsEachAnswerOnce() {
	return retained === distinct([first, second, third]);
}

/**
 * The cell refuses only what would take it past its limit: never a listener more of an answer it holds, nor a view
 * changing the one answer it alone holds for another.
 */
export function theCellRefusesOnlyWhatItHasNoRoomFor() {
	return !refusedWithRoom && retained >= 0;
}

/** No view holds more than a view may, and the cell no more than the cell may. */
export function bothLimitsHold() {
	return retained <= MAX_CELL && first !== 'big' && second !== 'big' && third !== 'big';
}
