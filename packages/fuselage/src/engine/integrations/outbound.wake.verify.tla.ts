// Direct-import formal verification of production `outbound.kernel.ts`: when delivery runs again.
// Two messages on two connections, one of which an administrator may pause and resume. A pass claims what is due, is told
// to try again later, or dies with a send in flight; once nothing is left to claim it reads what waits next (`nextSql`,
// modelled as PostgreSQL runs it), and a moment later says when delivery runs again. Nothing else starts a pass but a
// connect (`resumeCommit`) and a boot, which runs the pass that died once more.
// Proves:
// 1. Between passes, a message that waits for its next attempt, or for the lease of an attempt that died, has a delivery
//    run ahead of it, no later than that; what waits on a paused connection hides nobody else's.
// 2. A pass that leaves work it could have done calls the next at once; no other is called for a moment already read, so
//    a message nobody can claim keeps no pass spinning.
import { nextDelivery } from './outbound.kernel.ts';

type Name = 'ours' | 'paused';
type Message = {
	/** `queued` until `at`, its next attempt; `sending` until `at`, when the lease of its attempt runs out. */
	readonly status: 'queued' | 'sending' | 'sent';
	readonly at: number;
};
const NAMES: readonly Name[] = ['ours', 'paused'];
const LAST = 4;
const LEASE = 2;

let clock = 0;
let messages: Readonly<Record<Name, Message>> = {
	ours: { status: 'queued', at: 0 },
	paused: { status: 'queued', at: 0 }
};
let isPaused = false;
/** A pass that read what waits has yet to say when delivery runs again: when it read, and the earliest it found. */
let pass: 'none' | 'going' | { readonly readAt: number; readonly due: number | null } = 'none';
/** When the queued delivery run is due. */
let run: number | null = 0;
let calledInVain = false;

const active = (name: Name) => name !== 'paused' || !isPaused;
const claimable = (name: Name) =>
	active(name) && messages[name].status !== 'sent' && messages[name].at <= clock;
const become = (name: Name, message: Message) => {
	messages = { ...messages, [name]: message };
};

export function timePasses() {
	if (clock < LAST) clock += 1;
}
export function aPassBegins() {
	if (pass !== 'none' || run === null || run > clock) return;
	run = null;
	pass = 'going';
}
export function itIsSent(name: Name) {
	if (pass === 'going' && claimable(name)) become(name, { status: 'sent', at: 0 });
}
export function itIsRefusedForNow(name: Name, wait: 1 | 2) {
	if (pass === 'going' && claimable(name)) become(name, { status: 'queued', at: clock + wait });
}
/** The pass dies with the send in flight; the next boot finds its run unfinished, and runs it again. */
export function theHostDies(name: Name) {
	if (pass !== 'going' || !claimable(name)) return;
	become(name, { status: 'sending', at: clock + LEASE });
	pass = 'none';
	run = clock;
}
export function itPauses() {
	isPaused = true;
}
/** Its link connects again: what waits for it is due now, and what an attempt left `sending` is looked at. */
export function itResumes() {
	if (!isPaused) return;
	isPaused = false;
	const { status } = messages.paused;
	if (status === 'sent') return;
	if (status === 'queued') become('paused', { status, at: clock });
	run = Math.min(run ?? clock, clock);
}
/** The pass has claimed as often as it may, and leaves what is still due. */
export function thePassIsExhausted() {
	if (pass !== 'going' || !NAMES.some(claimable)) return;
	run = nextDelivery('exhausted', clock, undefined) ?? null;
	pass = 'none';
	if (run !== clock) calledInVain = true;
}
export function thePassReadsWhatWaits() {
	if (pass !== 'going' || NAMES.some(claimable)) return;
	const waits = NAMES.map((name) => messages[name])
		.filter(({ status, at }) => status !== 'sent' && at > clock)
		.map(({ at }) => at);
	pass = { readAt: clock, due: waits.length === 0 ? null : Math.min(...waits) };
}
export function thePassEnds() {
	if (pass === 'none' || pass === 'going') return;
	const { readAt, due } = pass;
	pass = 'none';
	const next = nextDelivery('drained', readAt, due ?? undefined);
	if (next === undefined) return;
	run = Math.min(run ?? next, next);
	if (next <= readAt) calledInVain = true;
}

export const whatWaitsHasADeliveryAhead = () =>
	pass !== 'none' ||
	NAMES.every(
		(name) =>
			!active(name) ||
			messages[name].status === 'sent' ||
			(run !== null && run <= Math.max(messages[name].at, clock))
	);
export const noPassIsCalledInVain = () => !calledInVain;
