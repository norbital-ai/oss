// Direct-import formal verification of production `voice.kernel.ts`: what goes down the line next, answer by answer.
// Each case is what is on its way and what waits, what happens, what then waits and what is sent, written here by hand.
// A piece of sound is a number. How a whole turn fares on a slow line is `voice.turns.verify.tla.ts`.
import {
	stepOutbox,
	type Mic,
	type Outbox,
	type OutboxEvent,
	type Request
} from './voice.kernel.ts';

/** Sound by its number, the end of a turn, or the word to forget one. */
type Word = number | 'commit' | 'clear_input';
type Case = {
	readonly sending: Outbox['sending'];
	readonly waiting: readonly Word[];
	readonly event: OutboxEvent;
	readonly to: readonly Word[];
	/** What is sent; without it nothing is. */
	readonly send?: readonly number[] | 'commit' | 'clear_input';
};

const FREE = 'nothing',
	BUSY = 'a request';
const heard = (piece: number, mic: Mic = 'open'): OutboxEvent => ({
	kind: 'audio',
	pcm: Uint8Array.of(piece),
	mic
});
const COMMIT: OutboxEvent = { kind: 'commit' };
const CLEAR: OutboxEvent = { kind: 'clear_input' };
const SENT: OutboxEvent = { kind: 'sent' };
const upTo = (last: number, from = 1): readonly number[] =>
	Array.from({ length: last - from + 1 }, (_, at) => from + at);

const CASES = {
	'sound, and nothing is on its way': {
		sending: FREE,
		waiting: [],
		event: heard(1),
		to: [],
		send: [1]
	},
	'sound behind a request': { sending: BUSY, waiting: [1], event: heard(2), to: [1, 2] },
	'the request arrived, and no more was said': {
		sending: BUSY,
		waiting: [],
		event: SENT,
		to: []
	},
	'the request arrived: all that waits goes as one': {
		sending: BUSY,
		waiting: [2, 3],
		event: SENT,
		to: [],
		send: [2, 3]
	},
	'the turn ends, and nothing is on its way': {
		sending: FREE,
		waiting: [],
		event: COMMIT,
		to: [],
		send: 'commit'
	},
	'the turn ends behind its sound': {
		sending: BUSY,
		waiting: [2],
		event: COMMIT,
		to: [2, 'commit']
	},
	'the sound of a turn goes without that of the next': {
		sending: BUSY,
		waiting: [2, 'commit', 3],
		event: SENT,
		to: ['commit', 3],
		send: [2]
	},
	'the end of a turn goes alone': {
		sending: BUSY,
		waiting: ['commit', 3],
		event: SENT,
		to: [3],
		send: 'commit'
	},
	'a turn is given up, and nothing is on its way': {
		sending: FREE,
		waiting: [],
		event: CLEAR,
		to: [],
		send: 'clear_input'
	},
	'a turn is given up: its sound is not sent, that of the one before is': {
		sending: BUSY,
		waiting: [1, 'commit', 2, 3],
		event: CLEAR,
		to: [1, 'commit', 'clear_input']
	},
	'the word to forget goes alone': {
		sending: BUSY,
		waiting: ['clear_input', 4],
		event: SENT,
		to: [4],
		send: 'clear_input'
	},
	// a slow line
	'two seconds wait for a person who speaks freely': {
		sending: BUSY,
		waiting: upTo(19),
		event: heard(20),
		to: upTo(20)
	},
	'and more is skipped, the oldest first': {
		sending: BUSY,
		waiting: upTo(20),
		event: heard(21),
		to: upTo(21, 2)
	},
	'but never of a turn that ended': {
		sending: BUSY,
		waiting: [...upTo(3), 'commit', ...upTo(20, 4)],
		event: heard(21),
		to: [...upTo(3), 'commit', ...upTo(21, 4)]
	},
	'a person who holds to talk is heard whole': {
		sending: BUSY,
		waiting: upTo(30),
		event: heard(31, 'held'),
		to: upTo(31)
	},
	'two seconds go at a time': {
		sending: BUSY,
		waiting: [...upTo(21), 'commit'],
		event: SENT,
		to: [21, 'commit'],
		send: upTo(20)
	}
} satisfies Readonly<Record<string, Case>>;

const FIRST = 'sound, and nothing is on its way';
let at: keyof typeof CASES = FIRST;
export function look(next: keyof typeof CASES) {
	if (at === FIRST) at = next;
}

const answer = ({ sending, waiting, event }: Case) =>
	stepOutbox(
		{
			sending,
			waiting: waiting.map((word) =>
				typeof word === 'number' ? { kind: 'audio', pcm: Uint8Array.of(word) } : { kind: word }
			)
		},
		event
	);
const wordsOf = ({ waiting }: Outbox): string =>
	waiting.map((one) => (one.kind === 'audio' ? one.pcm.join() : one.kind)).join(' ');
const sentAs = (request: Request | null): string => {
	if (request === null) return 'nothing';
	return request.kind === 'audio' ? request.pcm.map((pcm) => pcm.join()).join(' ') : request.kind;
};

export function theRestWaitsInItsOrder() {
	const one: Case = CASES[at];
	return wordsOf(answer(one).outbox) === one.to.join(' ');
}
export function thisIsSentAndNothingElse() {
	const one: Case = CASES[at];
	const { send = 'nothing' } = one;
	return sentAs(answer(one).send) === (typeof send === 'string' ? send : send.join(' '));
}
/** One request is on its way for as long as the host has not taken it. */
export function itIsKnownWhetherARequestIsOnItsWay() {
	const one: Case = CASES[at];
	const isOnItsWay =
		one.send !== undefined || (one.sending === 'a request' && one.event.kind !== 'sent');
	return (answer(one).outbox.sending === 'a request') === isOnItsWay;
}
