// Direct-import formal verification of production `settlement.kernel.ts`.
// A turn starts on a transcript its last one left behind: one reply cut as it was written, and one with two calls, each
// of them answered, still running, waiting on its card, approved, or never written down. An approved call may run in this
// process and end with a receipt or without one, and the person may approve a card while the transcript is settled.
// Proves, over every interleaving:
// 1. Settling ends: each pass but a wait settles something that was open, once, and a wait is for a call that runs here,
//    which is never written off meanwhile.
// 2. What a model reads has nothing open, and each call ended in the one form its state allowed: its own answer or
//    receipt, cut, declined, or unknown.
// 3. A transcript is refused only for a step that would not close, tried once, or a card that saved no call.
// Each pass does as its statement is written: it moves every row in the state it names, and no other.
import { nextPass, unanswered } from './settlement.kernel.ts';

/** Where a call stands: `none` has no row; `bare` is a card that saved no call; the rest after `bare` are settled. */
type Call =
	| 'none'
	| 'running'
	| 'confirm'
	| 'approved'
	| 'bare'
	| 'answer'
	| 'receipt'
	| 'cut'
	| 'declined'
	| 'unknown';
type Left = 'none' | 'running' | 'confirm' | 'approved' | 'bare' | 'answer';
type Calls = readonly [Call, Call];

let calls: Calls = ['answer', 'answer'];
let left: readonly [Left, Left] = ['answer', 'answer'];
/** The reply the last step was writing. */
let reply: 'streaming' | 'whole' = 'whole';
/** The rows the last step left cannot be closed. */
let stubborn = false;
/** The approved call this process runs. */
let here: 'none' | 0 | 1 = 'none';
let phase: 'left' | 'settling' | 'read' | 'refused' = 'left';
let closed = false;
let waits = false;
/** A pass settled nothing, or something that was not open or that runs here. */
let misstep = false;
let refusedWrongly = false;

const REPLY = 'reply';
const IDS = ['call 0', 'call 1'] as const;
/** The rows as they stand: the reply with its calls, a row for each call that has one, and the last step's reply. */
const rowsOf = (): Parameters<typeof nextPass>[0] => [
	{
		id: REPLY,
		role: 'assistant',
		content: { toolCalls: IDS.map((id) => ({ id, name: 'read' })) },
		state: null,
		meta: null,
		turn: 't'
	},
	...calls.flatMap((call, n) => {
		if (call === 'none') return [];
		const open = call === 'running' || call === 'confirm' || call === 'approved';
		return [
			{
				id: `row ${n}`,
				role: 'tool' as const,
				content: { id: `call ${n}`, assistant: REPLY },
				state: open ? call : call === 'bare' ? 'confirm' : null,
				meta: call === 'confirm' || call === 'approved' ? { tag: 'confirm' } : null,
				turn: 't'
			}
		];
	}),
	{
		id: 'so far',
		role: 'assistant',
		content: {},
		state: reply === 'streaming' ? 'streaming' : null,
		meta: null,
		turn: 't'
	}
];
const openOnes = () =>
	calls.filter((call) => ['none', 'running', 'confirm', 'approved', 'bare'].includes(call)).length +
	(reply === 'streaming' ? 1 : 0);
const turnTo = (from: Call, to: Call) => {
	calls = [calls[0] === from ? to : calls[0], calls[1] === from ? to : calls[1]];
};
const put = (at: 0 | 1, to: Call) => {
	calls = at === 0 ? [to, calls[1]] : [calls[0], to];
};

/** What the last turn left, and whether the approved call (the first of them) runs in this process. */
export function isLeft(first: Left, second: Left, how: 'whole' | 'streaming' | 'stubborn') {
	if (phase !== 'left') return;
	left = [first, second];
	calls = left;
	reply = how === 'whole' ? 'whole' : 'streaming';
	stubborn = how === 'stubborn';
	phase = 'settling';
}

/** The person approves a card: this process claims it and runs its call. */
export function personApproves(at: 0 | 1) {
	if (phase !== 'settling' || here !== 'none' || calls[at] !== 'confirm') return;
	put(at, 'approved');
	here = at;
}

/** It ends with its receipt, or its receipt could not be written. */
export function approvedCallEnds(as: 'receipt' | 'nothing') {
	if (here === 'none') return;
	if (as === 'receipt') put(here, 'receipt');
	here = 'none';
	waits = false;
}

export function passes() {
	if (phase !== 'settling' || waits) return;
	const before = openOnes(),
		rows = rowsOf();
	switch (nextPass(rows, { closed, running: here !== 'none' })) {
		case 'close':
			if (closed) misstep = true;
			closed = true;
			if (stubborn) return;
			turnTo('running', 'cut');
			reply = 'whole';
			break;
		case 'stuck':
			phase = 'refused';
			if (!stubborn) refusedWrongly = true;
			return;
		case 'corrupt':
			phase = 'refused';
			if (!calls.includes('bare')) refusedWrongly = true;
			return;
		case 'decline':
			turnTo('confirm', 'declined');
			break;
		case 'wait':
			waits = true;
			if (here === 'none') misstep = true;
			return;
		case 'warn':
			if (here !== 'none') misstep = true;
			turnTo('approved', 'unknown');
			break;
		case 'answer': {
			const open = unanswered(rows, rows);
			if (open.length === 0) {
				phase = 'read';
				return;
			}
			for (const { id, assistant } of open) {
				const at = id === IDS[0] ? 0 : 1;
				// a second answer to one call, or one to no call
				if (assistant !== REPLY || calls[at] !== 'none') misstep = true;
				put(at, 'unknown');
			}
		}
	}
	if (openOnes() >= before) misstep = true;
}

export function everyPassSettlesSomethingOpen() {
	return !misstep;
}

/** The forms a call the last turn left may end in; its card may be approved while the transcript is settled. */
const ENDS: Readonly<Record<Left, readonly Call[]>> = {
	none: ['unknown'],
	running: ['cut'],
	confirm: ['declined', 'receipt', 'unknown'],
	approved: ['unknown'],
	bare: [],
	answer: ['answer']
};
export function whatAModelReadsHasNothingOpen() {
	return (
		phase !== 'read' ||
		(reply === 'whole' && calls.every((call, n) => ENDS[left[n === 0 ? 0 : 1]].includes(call)))
	);
}

/** A card that saved no call is refused before anything of it is answered for the person. */
export function aTranscriptIsRefusedOnlyForWhatCannotBeSettled() {
	return !refusedWrongly && (phase !== 'read' || (!stubborn && !calls.includes('bare')));
}
