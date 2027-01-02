// Direct-import formal verification of production `uploads.kernel.ts`.
// One message with two files. Each goes up as it is attached, arrives or fails whenever the network says, and may be taken
// off again while it goes. A send walks the files the message has, in order, as `Uploads.stored` does: it waits for each,
// stops at the first that failed and says why, and posts once it has them all; the message comes back when either fails.
// Proves:
// 1. A file is stored once: not again as it is sent, nor as the message is sent again after another file or the post failed.
// 2. A message goes with every file it has, and each has arrived; one that was taken off neither goes nor holds it up.
// 3. A failure is told once, and then every file that failed is tried again: no send stops at a failure that was there as
//    an earlier send stopped.
import { uploadAfter, type Upload, type UploadEvent } from './uploads.kernel.ts';

type Name = 'first' | 'second';
type Each<A> = Readonly<Record<Name, A>>;
const NAMES: readonly Name[] = ['first', 'second'];
/** How often a file fails. */
const FAILURES = 2;

let uploads: Each<Upload> = { first: 'unasked', second: 'unasked' };
let attached: Each<boolean> = { first: false, second: false };
/** The files of the message being sent, and how many of them it has come past. */
let sending: { readonly files: readonly Name[]; readonly next: number } | null = null;

let arrivals: Each<number> = { first: 0, second: 0 };
let failures: Each<number> = { first: 0, second: 0 };
/** The failures of each file there were when a send last stopped. */
let met: Each<number> = { first: 0, second: 0 };
let toldAnOldFailure = false;
let wentWithout = false;

const on = (name: Name, event: UploadEvent) => {
	uploads = { ...uploads, [name]: uploadAfter(uploads[name], event) };
};

export function attach(name: Name) {
	if (attached[name] || sending !== null || arrivals[name] > 0) return;
	attached = { ...attached, [name]: true };
	on(name, 'attached');
}
/** It is taken off: the message has it no more, and what its upload comes to is nobody's. */
export function takeOff(name: Name) {
	if (sending === null) attached = { ...attached, [name]: false };
}
export function arrives(name: Name) {
	if (uploads[name] !== 'going') return;
	arrivals = { ...arrivals, [name]: arrivals[name] + 1 };
	on(name, 'arrived');
}
export function fails(name: Name) {
	if (uploads[name] !== 'going' || failures[name] === FAILURES) return;
	failures = { ...failures, [name]: failures[name] + 1 };
	on(name, 'failed');
}

export function send() {
	const files = NAMES.filter((name) => attached[name]);
	if (sending !== null || files.length === 0) return;
	sending = { files, next: 0 };
}
/** The send comes to its next file, and goes past it, waits, or stops there. */
export function theSendGoesOn() {
	if (sending === null) return;
	const { files, next } = sending;
	const name = files[next];
	if (name === undefined) return;
	on(name, 'sent');
	if (uploads[name] === 'stored') sending = { files, next: next + 1 };
	if (uploads[name] !== 'failed') return;
	if (met[name] === failures[name]) toldAnOldFailure = true;
	sending = null;
	for (const file of files) {
		on(file, 'refused');
		met = { ...met, [file]: failures[file] };
	}
}
/** It has come past them all: it is posted, or the post fails and the message is as it was. */
export function theMessageIsPosted(how: 'lands' | 'fails') {
	if (sending === null || sending.next < sending.files.length) return;
	if (NAMES.some((name) => attached[name] !== sending?.files.includes(name))) wentWithout = true;
	if (sending.files.some((name) => arrivals[name] === 0)) wentWithout = true;
	if (how === 'lands') attached = { first: false, second: false };
	sending = null;
}

export const aFileIsStoredOnce = () => NAMES.every((name) => arrivals[name] <= 1);
export const aMessageGoesWithItsFilesAlone = () => !wentWithout;
export const everyFailureIsToldOnceAndTriedAgain = () => !toldAnOldFailure;
