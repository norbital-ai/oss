// Direct-import formal verification of `idempotency.kernel.ts`.
// Two callers of one key, each sending again and again, one of them other content too. The gate is modelled as
// PostgreSQL runs it (`INSERT … ON CONFLICT DO UPDATE … WHERE`): the row's lock holds a second statement until the first
// ends, the condition then reads the row as it is now, and the rest of the statement still reads its older snapshot.
// Proves:
// 1. A key has one effect: a second one commits only once the first is a day past its issue and its receipt settled.
// 2. A replay gets the first answer, never one the key has since replaced, and always gets one.
// 3. A request of other content is refused, and its content has no effect.
// 4. No answer is given before what it tells committed.
// 5. A refusal is the key's answer; a conflict, a moved read (planned once more first) or a rate limit leaves it unused.
import {
	afterRollback,
	KEY_LIFE_MS,
	reopens,
	storedAnswer,
	type Rollback
} from './idempotency.kernel.ts';

type Slot = 'p' | 'q';
type Content = 'x' | 'y';
/** A committed use of the key: what `fus_idem` and `fus_idem_outcome` hold. */
type Use = {
	readonly id: number;
	readonly content: Content;
	readonly issued: number;
	readonly owed: boolean;
};
type Request = {
	readonly phase: 'idle' | 'waiting' | 'open' | 'again' | 'asking';
	readonly content: Content;
	readonly issued: number;
	/** The key's use in the statement's snapshot. */
	readonly seen: Use | null;
	readonly replayed: boolean;
	/** The refusal it writes as the key's answer, once its own statement rolled back. */
	readonly records: boolean;
};

const IDLE: Request = {
	phase: 'idle',
	content: 'x',
	issued: 0,
	seen: null,
	replayed: false,
	records: false
};

let key: Use | null = null;
let requests: Readonly<Record<Slot, Request>> = { p: IDLE, q: IDLE };
let now = 0;
let secondEffect = false;
let wrongAnswer = false;
let earlyAnswer = false;
let noAnswer = false;
let wrongRecord = false;

const other = (slot: Slot): Slot => (slot === 'p' ? 'q' : 'p');
const set = (slot: Slot, next: Partial<Request>) => {
	requests = { ...requests, [slot]: { ...requests[slot], ...next } };
};
const lapsed = (use: Use, request: Request): boolean => use.issued < request.issued - KEY_LIFE_MS;
const opens = (use: Use, request: Request): boolean => {
	const facts = new Set<'lapsed' | 'owed'>();
	if (lapsed(use, request)) facts.add('lapsed');
	if (use.owed) facts.add('owed');
	return reopens(facts);
};
/** `slot` is answered from `use`, as a statement whose gate stayed shut reads it. */
const answerFrom = (slot: Slot, use: Use | null, replaced: boolean) => {
	const request = requests[slot];
	const facts = new Set<'reopens' | 'same_request'>();
	if (replaced) facts.add('reopens');
	if (use?.content === request.content) facts.add('same_request');
	const answer = use === null ? 'ask_again' : storedAnswer(facts);
	if (use === null || answer === 'ask_again') {
		if (request.phase === 'asking') noAnswer = true;
		set(slot, { phase: 'asking', seen: null });
		return;
	}
	if (key === null) earlyAnswer = true;
	else if (use.id !== key.id && lapsed(use, request)) wrongAnswer = true;
	if ((answer === 'stored') !== (use.content === request.content)) wrongAnswer = true;
	set(slot, IDLE);
};
/** The gate of a statement no other holds back: open, or shut and answered from its snapshot. */
const decide = (slot: Slot) => {
	const request = requests[slot];
	if (key === null || opens(key, request)) set(slot, { phase: 'open' });
	else answerFrom(slot, request.seen, request.seen !== null && opens(request.seen, request));
};
const begin = (slot: Slot) => {
	set(slot, { phase: 'waiting', seen: key });
	if (requests[other(slot)].phase !== 'open') decide(slot);
};
/** `slot`'s transaction ended: the statement its lock held back goes on. */
const release = (slot: Slot) => {
	if (requests[other(slot)].phase === 'waiting') decide(other(slot));
};

export function send(slot: Slot, content: Content) {
	if (requests[slot].phase !== 'idle' || (slot === 'p' && content === 'y')) return;
	set(slot, { ...IDLE, content, issued: now });
	begin(slot);
}

/** The open statement commits its effect, or the refusal it records, with its answer; its receipt is still to settle. */
export function commit(slot: Slot) {
	const request = requests[slot];
	if (request.phase !== 'open') return;
	if (key !== null && !(lapsed(key, request) && !key.owed)) secondEffect = true;
	key = {
		id: (key?.id ?? 0) + 1,
		content: request.content,
		issued: request.issued,
		owed: true
	};
	set(slot, IDLE);
	release(slot);
}

/** The open statement rolls back: nothing of it stays, and it may write its refusal or be planned again. */
export function rollBack(slot: Slot, why: Rollback) {
	const request = requests[slot];
	if (request.phase !== 'open' || request.records) return;
	const after = afterRollback(why);
	const again = after.replay && !request.replayed;
	if (after.record !== (why === 'refused') || (after.record && again)) wrongRecord = true;
	if (again !== (why === 'moved' && !request.replayed)) wrongRecord = true;
	if (again || after.record)
		set(slot, { phase: 'again', seen: null, replayed: true, records: after.record });
	else set(slot, IDLE);
	release(slot);
}

/** The next statement of a request that rolled back, under the same key. */
export function goOn(slot: Slot) {
	if (requests[slot].phase === 'again') begin(slot);
}

/** The read a request sends when its own statement could not tell the answer. */
export function ask(slot: Slot) {
	if (requests[slot].phase === 'asking') answerFrom(slot, key, false);
}

export function twoDaysPass() {
	if (now === 0) now = 2 * KEY_LIFE_MS;
}

export function settleReceipt() {
	if (key !== null) key = { ...key, owed: false };
}

export function aKeyHasOneEffect() {
	return !secondEffect && !(requests.p.phase === 'open' && requests.q.phase === 'open');
}

export function aReplayGetsTheFirstAnswer() {
	return !wrongAnswer && !noAnswer;
}

export function noAnswerBeforeItsCommit() {
	const asking = requests.p.phase === 'asking' || requests.q.phase === 'asking';
	return !earlyAnswer && !(asking && key === null);
}

export function onlyARefusalIsRecorded() {
	return !wrongRecord;
}
