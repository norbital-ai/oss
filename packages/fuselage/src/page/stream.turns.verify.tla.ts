// Direct-import formal verification of production `stream.kernel.ts`: whose turn it is to hold the live connection.
// Three tabs of one browser open, close and take turns. The lock passes in the order the tabs asked, as the Web Lock that
// `stream.ts` asks for once as a tab joins, and lets go as it closes; a tab whose stream ended asks anew when its wait is
// over. The workspace may serve as many pages as it can, and refuses the next: whoever leads then is told to wait.
// Proves:
// 1. One tab at most leads, and it is the one that holds the lock; a tab that is open leads or has asked, once, and one
//    that is not has let go. So when the leader goes one other takes over, and one that comes back takes nobody's place.
// 2. A tab whose stream was refused comes back no sooner than it was told, one whose line broke after the backoff, and no
//    tab waits for what befell another.
import {
	brokenAs,
	CLOSED,
	JOINED,
	LEADS,
	toldSeconds,
	waitsFor,
	type Ended
} from './stream.kernel.ts';

type Name = 'a' | 'b' | 'c';
/** A tab's part, and the moments its next stream still waits for; none where it is open, or gone for good. */
type Tab = { readonly part: 'follows' | 'leads' | 'closed'; readonly rests: number | null };
const NAMES: readonly Name[] = ['a', 'b', 'c'];
/** In moments: a backoff, and the half minute a refused page is told. */
const BACKOFF = 1;
const TOLD = 2;

let tabs: Readonly<Record<Name, Tab>> = {
	a: { part: 'closed', rests: null },
	b: { part: 'closed', rests: null },
	c: { part: 'closed', rests: null }
};
let holder: Name | null = null;
let asked: readonly Name[] = [];
/** The holder's stream said something. */
let greeted = false;
let full = false;
/** The moments each tab must still stay away, by the rules. */
let barred: Readonly<Record<Name, number>> = { a: 0, b: 0, c: 0 };
let cameTooSoon = false;

const become = (name: Name, tab: Tab) => {
	tabs = { ...tabs, [name]: tab };
};
const letGo = (name: Name) => {
	asked = asked.filter((one) => one !== name);
	if (holder === name) holder = null;
};
const join = (name: Name) => {
	if (barred[name] > 0) cameTooSoon = true;
	become(name, { part: JOINED.part, rests: null });
	asked = [...asked, name];
};
/** Its stream ended: it closes, and waits as the kernel has it. */
const end = (ended: Ended, mustWait: number) => {
	if (holder === null) return;
	const name = holder;
	const wait = waitsFor(ended);
	const told = wait === 'told' && toldSeconds(503, '30') === 30 ? TOLD : BACKOFF;
	become(name, { part: CLOSED.part, rests: wait === 'nothing' ? 0 : told });
	barred = { ...barred, [name]: mustWait };
	letGo(name);
};

export function opens(name: Name) {
	if (tabs[name].part === 'closed' && tabs[name].rests === null) join(name);
}
export function closes(name: Name) {
	become(name, { part: CLOSED.part, rests: null });
	barred = { ...barred, [name]: 0 };
	letGo(name);
}
export function theLockPasses() {
	const [next, ...rest] = asked;
	if (holder !== null || next === undefined) return;
	holder = next;
	asked = rest;
	greeted = false;
	become(next, { part: LEADS.part, rests: null });
}
/** The stream its leader opened is answered: with a greeting, or with a refusal and how long to wait. */
export function theServerAnswers() {
	if (holder === null || greeted) return;
	if (full) end(brokenAs(greeted, '/live').ended, TOLD);
	else greeted = true;
}
export function theLineBreaks() {
	if (greeted) end(brokenAs(greeted, '/live').ended, BACKOFF);
}
/** The page asks for a new stream: at once. */
export function thePageAsksAnew() {
	if (greeted) end('asked', 0);
}
export function otherPagesComeAndGo() {
	full = !full;
}
export function aMomentPasses() {
	const less = (name: Name): Tab => {
		const { part, rests } = tabs[name];
		return { part, rests: rests === null ? null : Math.max(0, rests - 1) };
	};
	tabs = { a: less('a'), b: less('b'), c: less('c') };
	const left = (name: Name) => Math.max(0, barred[name] - 1);
	barred = { a: left('a'), b: left('b'), c: left('c') };
}
export function triesAgain(name: Name) {
	if (tabs[name].rests === 0) join(name);
}

export const whoLeadsHoldsTheLock = () =>
	NAMES.every((name) => (tabs[name].part === 'leads') === (holder === name));
export const anOpenTabAskedOnceAndAClosedOneLetGo = () =>
	NAMES.every(
		(name) => asked.filter((one) => one === name).length === (tabs[name].part === 'follows' ? 1 : 0)
	);
export const noTabComesBackTooSoon = () => !cameTooSoon;
/** One that may come back is not kept waiting. */
export const noTabIsKeptLongerThanItMust = () =>
	NAMES.every((name) => (tabs[name].rests ?? 0) === barred[name]);
