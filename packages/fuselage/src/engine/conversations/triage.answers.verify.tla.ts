// Direct-import formal verification of production `triage.kernel.ts`, its answers one by one.
// Each burst and each settlement is held against the answer written here, so a kernel that never waits, or that
// answers a burst nobody takes, fails as one that waits twice does.
// Proves:
// 1. A burst may be held exactly when it is a fresh one, in a live chat no turn runs in, and no mail.
// 2. A burst nobody takes is ignored; one somebody takes waits while its sender still writes and it may, else is answered.
// 3. Every message of a burst settles in the one place its route names, in order, and listeners hear of it once.
// 4. Another run is queued exactly for a full read that is settled whole.
import { burstAction, holdable, settlement } from './triage.kernel.ts';

type Burst = 'live chat' | 'end of a hold' | 'mail' | 'turn running' | 'imported history';
type Route = 'envoy' | 'both' | 'workspace' | 'nobody';
type Message = { readonly to: Route; readonly told: boolean };

/** Each burst differs from a live chat's in one way. */
const BURSTS = {
	'live chat': { held: false, email: false, running: false, live: true },
	'end of a hold': { held: true, email: false, running: false, live: true },
	mail: { held: false, email: true, running: false, live: true },
	'turn running': { held: false, email: false, running: true, live: true },
	'imported history': { held: false, email: false, running: false, live: false }
};
/** What a burst comes to: nobody takes it; taken, and its sender is done; taken, and its sender still writes. */
const OUTCOMES: Readonly<Record<Burst, readonly [string, string, string]>> = {
	'live chat': ['ignore', 'respond', 'wait'],
	'end of a hold': ['ignore', 'respond', 'respond'],
	mail: ['ignore', 'respond', 'respond'],
	'turn running': ['ignore', 'respond', 'respond'],
	'imported history': ['ignore', 'respond', 'respond']
};
/** Where a route settles its message, and whether the workspace's listeners are to hear of it. */
const ROUTES: Readonly<
	Record<Route, { readonly settles: 'ignored' | 'workspace' | 'envoy'; readonly tells: boolean }>
> = {
	envoy: { settles: 'envoy', tells: false },
	both: { settles: 'envoy', tells: true },
	workspace: { settles: 'workspace', tells: true },
	nobody: { settles: 'ignored', tells: false }
};

let burst: Burst = 'live chat';
let messages: readonly Message[] = [];

export function comes(next: Burst) {
	if (messages.length > 0) return;
	burst = next;
}

/** `told`: the listeners heard of it from a settlement whose admission then failed. */
export function isRouted(to: Route, told: boolean) {
	if (messages.length === 3) return;
	burst = 'live chat';
	messages = [...messages, { to, told }];
}

export function onlyAFreshBurstInAQuietLiveChatMayBeHeld() {
	return holdable(BURSTS[burst]) === (burst === 'live chat');
}

export function aBurstSomebodyTakesWaitsOrIsAnswered() {
	const may = burst === 'live chat';
	const [nobody, done, writing] = OUTCOMES[burst];
	return (
		burstAction({ holdable: may, partial: false, taken: false }) === nobody &&
		burstAction({ holdable: may, partial: true, taken: false }) === nobody &&
		burstAction({ holdable: may, partial: false, taken: true }) === done &&
		burstAction({ holdable: may, partial: true, taken: true }) === writing
	);
}

const settled = (full: boolean, left: number) =>
	settlement(
		messages.map(({ to }, at) => ({
			id: `m${at}`,
			envoy: to === 'envoy' || to === 'both',
			workspace: to === 'workspace' || to === 'both'
		})),
		new Set(messages.flatMap(({ told }, at) => (told ? [`m${at}`] : []))),
		{ full, left }
	);
const idsOf = (is: (message: Message) => boolean) =>
	messages.flatMap((message, at) => (is(message) ? [`m${at}`] : [])).join();

export function everyMessageSettlesWhereItsRouteNames() {
	const plan = settled(false, 0);
	return (['ignored', 'workspace', 'envoy'] as const).every(
		(place) => plan[place].join() === idsOf(({ to }) => ROUTES[to].settles === place)
	);
}

export function listenersHearOfWhatTheyTakeOnce() {
	return settled(false, 0).tells.join() === idsOf(({ to, told }) => ROUTES[to].tells && !told);
}

/** A read that was not full reached every message; one with messages left goes on with them first. */
export function anotherRunIsQueuedForAFullReadSettledWhole() {
	const queues = [false, true].map((full) =>
		[0, 1, 2].map((left) => settled(full, left).continues).join()
	);
	return messages.length <= 3 && queues.join(';') === 'false,false,false;true,false,false';
}
