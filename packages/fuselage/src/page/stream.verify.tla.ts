// Direct-import formal verification of production `stream.kernel.ts`: the live connection passing from tab to tab.
// Three tabs of one browser share one connection and show one view of a value the server changes. One leads; it closes, or
// its stream breaks or is refused, at any moment, with what it said still unheard; the next takes over, and the one that
// left may come back. A Web Lock names the leader, in the order the tabs asked. What tabs say waits in each one's inbox, in
// order, while anything else happens. What a page does with a frame is as `fuselage.ts` does it: an image sets its view, a
// change moves a view that has its image, a greeting makes it attach again.
// Proves:
// 1. No tab ever shows a value the server never had, so none applied a change twice, whoever led it there.
// 2. Once all is heard, every open tab shows the newest value, so none lost a change to a takeover.
// 3. Every open tab then knows the greeting of the connection that stands: a takeover is heard of by all, once.
import { hears, JOINED, LEADS, type Said } from './stream.kernel.ts';

type Name = 'a' | 'b' | 'c';
const NAMES: readonly Name[] = ['a', 'b', 'c'];
/** The value changes this often. */
const LAST = 1;
type Each<A> = Readonly<Record<Name, A>>;

/** The lock: who holds it, and who asked for it, in order. */
let holder: Name | null = 'a';
let asked: readonly Name[] = ['b', 'c'];
/** The greeting each open tab knows, and none for one that is gone. */
let knows: Each<string | null> = { a: 'from a', b: 'from a', c: 'from a' };
let inbox: Each<readonly Said<string>[]> = { a: [], b: [], c: [] };
/** The value each tab's view has the image of; none while it waits for one. */
let shows: Each<number | null> = { a: 0, b: 0, c: 0 };
/** What the holder's stream has said: nothing yet, its greeting, or all up to this value. */
let stream: 'opened' | 'greeted' | number = 0;
let value = 0;
let back = false;

const isOpen = (name: Name) => holder === name || asked.includes(name);
const partOf = (name: Name) => ({
	part: holder === name ? LEADS.part : JOINED.part,
	hello: knows[name] ?? undefined
});
/** `only`: the others hear it too, and do nothing with it (`stream.answers.verify.tla.ts`). */
const say = (from: Name, said: Said<string>, only?: Name) => {
	const heard = (name: Name) =>
		name !== from && isOpen(name) && (only ?? name) === name ? [...inbox[name], said] : inbox[name];
	inbox = { a: heard('a'), b: heard('b'), c: heard('c') };
};
/** An image, or one change, reaches a page. */
const apply = (name: Name, data: string) => {
	const shown = shows[name];
	if (data !== 'change') shows = { ...shows, [name]: Math.max(shown ?? 0, Number(data)) };
	else if (shown !== null) shows = { ...shows, [name]: shown + 1 };
};

/** The leader's tab closes, or its stream ends: it lets the lock go, and waits. */
export function theLeaderGoes() {
	if (holder !== 'a' || back) return;
	holder = null;
	knows = { ...knows, a: null };
	inbox = { ...inbox, a: [] };
	shows = { ...shows, a: null };
}
/** It tries again: it joins behind the others, and asks for the leader's greeting. */
export function itComesBack() {
	if (back || isOpen('a')) return;
	back = true;
	asked = [...asked, 'a'];
	knows = { ...knows, a: JOINED.hello ?? null };
	say('a', { ask: 'a' }, 'b');
}
export function theLockPasses() {
	const [next, ...rest] = asked;
	if (holder !== null || next === undefined) return;
	holder = next;
	asked = rest;
	stream = 'opened';
	knows = { ...knows, [next]: LEADS.hello ?? null };
}
/** The server's next frame: its greeting, the view's image, then each change. The leader applies it, and passes it on. */
export function theServerSpeaks() {
	if (holder === null) return;
	if (stream === 'opened') {
		const hello = `from ${holder}`;
		stream = 'greeted';
		knows = { ...knows, [holder]: hello };
		shows = { ...shows, [holder]: null };
		say(holder, { hello });
	} else if (stream === 'greeted') {
		stream = value;
		apply(holder, String(value));
		say(holder, String(value));
	} else if (stream < value) {
		stream += 1;
		apply(holder, 'change');
		say(holder, 'change');
	}
}
export function theValueChanges() {
	if (value < LAST) value += 1;
}

/** A tab takes the oldest thing it was told. */
export function listens(name: Name) {
	const [said, ...rest] = inbox[name];
	if (said === undefined) return;
	inbox = { ...inbox, [name]: rest };
	const heard = hears(partOf(name), name, said);
	if (heard.does === 'deliver') apply(name, heard.data);
	else if (heard.does === 'greet') {
		knows = { ...knows, [name]: heard.hello };
		shows = { ...shows, [name]: null };
		say(name, { tab: name, attach: [] }, 'b');
	} else if (heard.does === 'answer')
		say(name, { to: heard.to, hello: heard.hello }, heard.to === 'a' ? 'a' : 'c');
	else if (heard.does === 'hold') {
		const shown = shows[name];
		if (shown !== null)
			say(name, { to: heard.hold.tab, frame: String(shown) }, heard.hold.tab === 'a' ? 'a' : 'c');
	}
}

const allIsHeard = () =>
	holder !== null && stream === value && NAMES.every((name) => inbox[name].length === 0);
export const noTabShowsWhatNeverWas = () => NAMES.every((name) => (shows[name] ?? 0) <= value);
export const onceAllIsHeardEveryTabShowsTheNewest = () =>
	!allIsHeard() || NAMES.every((name) => !isOpen(name) || shows[name] === value);
export const onceAllIsHeardEveryTabKnowsWhoLeads = () =>
	!allIsHeard() || NAMES.every((name) => !isOpen(name) || knows[name] === `from ${holder}`);
