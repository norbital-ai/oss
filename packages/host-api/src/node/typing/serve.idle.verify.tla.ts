// Direct-import formal verification of production `serve.kernel.ts`: when the type service's process ends by itself. The
// limit is the ten minutes `client.ts` starts it with; a process started without one never ends for being idle.
import { goesOn } from './serve.kernel.ts';

/** How long nobody has asked. */
type Idle = 'asked_now' | 'under' | 'at' | 'past';

const LIMIT_MS = 600_000;
const IDLE: Readonly<Record<Idle, Readonly<{ ms: number; goes: boolean }>>> = {
	asked_now: { ms: 0, goes: true },
	under: { ms: 599_999, goes: true },
	at: { ms: 600_000, goes: true },
	past: { ms: 600_001, goes: false }
};

let idle: Idle = 'asked_now';
/** Whether the known socket is still this process's, and whether the folder it was started from is there. */
let ours = true;
let rooted = true;

export const wait = (next: Idle) => {
	idle = next;
};

export const loseTheSocket = () => {
	ours = false;
};

export const loseTheFolder = () => {
	rooted = false;
};

/** With its socket and its folder, it goes on until nobody has asked for longer than its limit; without either, it ends. */
export const itEndsWhenIdlePastItsLimitOrBereft = () =>
	goesOn({ ours, rooted, idleMs: IDLE[idle].ms, idleLimitMs: LIMIT_MS }) ===
	(ours && rooted && IDLE[idle].goes);

/** Without a limit no idleness ends it. */
export const withoutALimitItGoesOn = () =>
	goesOn({ ours, rooted, idleMs: IDLE[idle].ms, idleLimitMs: Number.POSITIVE_INFINITY }) ===
	(ours && rooted);
