// Direct-import formal verification of production `triage.kernel.ts`.
// Three messages arrive in one conversation at any moment: before a run reads, while it decides, during a hold, while an
// Envoy's admission is under way. A read takes two at most. A decision holds the burst or settles it, whole or its first
// message ahead of the rest (words that keep out, a running turn it steers); an admission may fail, and what still waits
// is then read again and settled without a decision.
// Proves, over every interleaving:
// 1. Each message settles exactly once, and an Envoy gets it only after the commit that decided it.
// 2. The workspace's listeners are told of a message once, by the commit that settles it or sends it to its Envoy.
// 3. A burst is held once: the run that ends a hold never holds, and no message waits through two.
// 4. No message is stranded: while one waits, a run is queued or at work.
// A run is modelled as its statements are written: an arrival keeps the run already queued, a hold replaces it, and a
// claim frees its place. One conversation is triaged by one run at a time (`keyedSerial`).
import { burstAction, holdable, settlement } from './triage.kernel.ts';

type Route = 'envoy' | 'both' | 'workspace' | 'nobody';
type Work = {
	/** The run is the end of a hold. */
	readonly held: boolean;
	/** It settles what waits without a decision, after a failure. */
	readonly flushes: boolean;
	/** What it read and has not settled, or `null` before it reads. */
	readonly read: readonly number[] | null;
	readonly full: boolean;
	/** Decided for the Envoy, its admission under way. */
	readonly admits: readonly number[];
};

const READ = 2;
const MESSAGES = 3;

let messages: readonly ('waits' | 'settled')[] = [];
/** Of those that wait: the ones the listeners were told of, and the ones that waited through a hold. */
let told: readonly number[] = [];
let holds: readonly number[] = [];
let queued: 'none' | 'fresh' | 'held' = 'none';
let work: Work | null = null;
let failed = false;
let settledTwice = false;
let toldAstray = false;
let heldTwice = false;

const settle = (ids: readonly number[]) => {
	if (ids.some((id) => messages[id] !== 'waits')) settledTwice = true;
	messages = messages.map((message, id) => (ids.includes(id) ? 'settled' : message));
	told = told.filter((id) => !ids.includes(id));
	holds = holds.filter((id) => !ids.includes(id));
};
/** The work goes on with what it has not settled, or ends. */
const goOn = (next: Work) => {
	work = next.admits.length === 0 && next.read?.length === 0 ? null : next;
};

export function arrives() {
	if (messages.length === MESSAGES) return;
	messages = [...messages, 'waits'];
	if (queued === 'none') queued = 'fresh';
}

export function runIsClaimed() {
	if (work !== null || queued === 'none') return;
	work = { held: queued === 'held', flushes: false, read: null, full: false, admits: [] };
	queued = 'none';
}

export function reads() {
	if (work === null || work.read !== null) return;
	const read = messages.flatMap((message, id) => (message === 'waits' ? [id] : [])).slice(0, READ);
	goOn({ ...work, read, full: read.length === READ });
}

/** The burst is decided: all of it goes `to` one place, or its first message settles ahead of the rest. */
export function decides(to: Route, partial: boolean, part: 'all' | 'first') {
	if (work === null || work.read === null || work.read.length === 0 || work.admits.length > 0)
		return;
	const { read, held, full, flushes } = work;
	if (part === 'first' && read.length < 2) return;
	const taken = to !== 'nobody';
	const action = flushes
		? 'respond'
		: burstAction({
				holdable: holdable({ held, email: false, running: false, live: true }),
				partial: partial && part === 'all',
				taken
			});
	if (action === 'wait') {
		if (held || read.some((id) => holds.includes(id))) heldTwice = true;
		holds = read;
		queued = 'held';
		work = null;
		return;
	}
	const now = part === 'first' ? read.slice(0, 1) : read;
	const left = read.slice(now.length);
	const plan = settlement(
		now.map((id) => ({
			id: String(id),
			envoy: to === 'envoy' || to === 'both',
			workspace: to === 'workspace' || to === 'both'
		})),
		new Set(told.map(String)),
		{ full, left: left.length }
	);
	const [ignored, workspace, envoy, tells] = [
		plan.ignored.map(Number),
		plan.workspace.map(Number),
		plan.envoy.map(Number),
		plan.tells.map(Number)
	];
	if (ignored.length + workspace.length + envoy.length !== now.length) settledTwice = true;
	const listens = to === 'workspace' || to === 'both';
	if (now.some((id) => tells.includes(id) !== (listens && !told.includes(id)))) toldAstray = true;
	told = [...told, ...tells];
	settle([...ignored, ...workspace]);
	if (plan.continues && queued === 'none') queued = 'fresh';
	goOn({ ...work, read: left, admits: envoy });
}

export function envoyAdmits(fails: boolean) {
	if (work === null || work.admits.length === 0) return;
	if (!fails) {
		settle(work.admits);
		goOn({ ...work, admits: [] });
	} else if (!failed) {
		failed = true;
		work = { held: work.held, flushes: true, read: null, full: false, admits: [] };
	}
}

export function eachMessageSettlesOnce() {
	return !settledTwice;
}

/** Told of what they take, by its settlement or an earlier one whose admission failed, never by both. */
export function listenersAreToldOnce() {
	return !toldAstray && (failed || told.every((id) => work?.admits.includes(id) === true));
}

export function aBurstIsHeldOnce() {
	return !heldTwice;
}

export function noMessageIsStranded() {
	return !messages.includes('waits') || queued !== 'none' || work !== null;
}
