// Direct-import formal verification of production `render.kernel.ts`.
// Three prints ask the host for its browser in any order, one may ask again and again, and the browser dies whenever it
// likes, while a print uses it too. A print that starts one ends with it or without; those that waited ask again.
// Proves:
// 1. A print that asks gets the browser that lives, waits for the one being started, and else starts one: a dead browser
//    is replaced by the next print, and a start that failed is tried again.
// 2. However many prints ask together, one starts the browser, and no second one ever lives beside it.
// 3. A print waits only while another starts the browser, so none waits for good.
import { ask, ended, type Slot } from './render.kernel.ts';

type Print = 'a' | 'b' | 'c';
type Doing = 'away' | 'starting' | 'waiting' | 'printing';
const PRINTS: readonly Print[] = ['a', 'b', 'c'];
/** The browsers started, at most. */
const MOST = 3;

let slot: Slot<number, Print> = ended<number>(null);
let doing: Readonly<Record<Print, Doing>> = { a: 'away', b: 'away', c: 'away' };
/** The browser that lives, by the order it was started in; none once it died. */
let living: number | null = null;
let started = 0;
let secondBrowser = false;
let wrongBrowser = false;
let waitsForNobody = false;

const connected = (browser: number) => browser === living;
const startingNow = () => PRINTS.filter((print) => doing[print] === 'starting');

/** A print asks: it just arrived, or the start it waited for ended. */
export function asks(print: Print) {
	if (doing[print] === 'starting' || doing[print] === 'printing') return;
	if (doing[print] === 'waiting' && startingNow().length > 0) return;
	if (living === null && startingNow().length === 0 && started === MOST) return;
	const next = ask(slot, connected, print);
	slot = next.slot;
	switch (next.asked.do) {
		case 'print':
			if (next.asked.browser !== living) wrongBrowser = true;
			doing = { ...doing, [print]: 'printing' };
			return;
		case 'wait':
			if (doing[next.asked.until] !== 'starting') waitsForNobody = true;
			doing = { ...doing, [print]: 'waiting' };
			return;
		case 'start':
			if (living !== null || startingNow().length > 0) secondBrowser = true;
			doing = { ...doing, [print]: 'starting' };
	}
}

/** The start a print made ends: the browser is up, and it prints; or it is not, and its print fails. */
export function startEnds(print: Print, up: boolean) {
	if (doing[print] !== 'starting') return;
	if (up) {
		started += 1;
		living = started;
	}
	slot = ended(up ? started : null);
	doing = { ...doing, [print]: up ? 'printing' : 'away' };
}

export function browserDies() {
	living = null;
}

export function printEnds(print: Print) {
	if (doing[print] === 'printing') doing = { ...doing, [print]: 'away' };
}

export function aPrintGetsTheLivingBrowserElseStartsOne() {
	const { asked, slot: then } = ask(slot, connected, 'a');
	const starter = startingNow()[0];
	if (starter !== undefined) return asked.do === 'wait' && asked.until === starter && then === slot;
	if (living !== null) return asked.do === 'print' && asked.browser === living && then === slot;
	return asked.do === 'start' && then.kind === 'starting' && then.until === 'a';
}

export function onlyOneBrowserIsStartedAndLives() {
	return !secondBrowser && !wrongBrowser && startingNow().length <= 1;
}

export function aPrintWaitsOnlyWhileAnotherStarts() {
	return !waitsForNobody && (slot.kind === 'starting') === (startingNow().length === 1);
}

/** What a start leaves: the browser it brought up, or room for the next print to try. */
export function anEndedStartLeavesItsBrowser() {
	const up = ended(started);
	return up.kind === 'ready' && up.browser === started && ended<number>(null).kind === 'empty';
}
