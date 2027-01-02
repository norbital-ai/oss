// Direct-import formal verification of production `connections.kernel.ts`.
// Proves that, whatever order pages ask, begin, are refused and leave in, no more are served than the limit, a
// connection that is being served is never ended to admit another, one is refused only while the limit is served, and a
// refused page that asks after one left is served. Bounds: four pages over a limit of two, each asking before its stream
// begins, so two may be told there is room for one.
import { hasRoom, REFUSED_WAIT_SECONDS, serve } from './connections.kernel.ts';

const MOST = 2;
type Name = 'a' | 'b' | 'c' | 'd';
type Page = 'away' | 'told' | 'refused' | 'served';

const serving = new Map<string, Name>();
let a: Page = 'away';
let b: Page = 'away';
let c: Page = 'away';
let d: Page = 'away';
let endedForAnother = false;
let refusedWithRoom = false;

const NAMES: readonly Name[] = ['a', 'b', 'c', 'd'];
const pageOf = (name: Name): Page => (name === 'a' ? a : name === 'b' ? b : name === 'c' ? c : d);
const become = (name: Name, page: Page) => {
	if (name === 'a') a = page;
	else if (name === 'b') b = page;
	else if (name === 'c') c = page;
	else d = page;
};

/** A page asks for its stream: it is told there is room, or to wait. */
export function ask(name: Name) {
	const page = pageOf(name);
	if (page === 'served' || page === 'told') return;
	const room = hasRoom(serving, MOST);
	if (!room && serving.size < MOST) refusedWithRoom = true;
	become(name, room ? 'told' : 'refused');
}

/** The stream of a page told there was room begins; others may have begun meanwhile. */
export function begin(name: Name) {
	if (pageOf(name) !== 'told') return;
	const before = NAMES.filter((other) => pageOf(other) === 'served');
	const room = serving.size < MOST;
	const served = serve(serving, name, name, MOST);
	if (!served && room) refusedWithRoom = true;
	if (before.some((other) => !serving.has(other))) endedForAnother = true;
	become(name, served ? 'served' : 'refused');
}

/** A page goes away: its tab closes, or hides for long enough. */
export function leave(name: Name) {
	if (pageOf(name) === 'served') serving.delete(name);
	become(name, 'away');
}

export const noMoreAreServedThanTheLimit = () =>
	serving.size <= MOST && NAMES.filter((name) => pageOf(name) === 'served').length <= MOST;
export const aServedConnectionIsNeverEndedToAdmitAnother = () => !endedForAnother;
export const aPageIsRefusedOnlyWhileTheLimitIsServed = () => !refusedWithRoom;
/** What the hub serves is what the pages that began and stayed believe. */
export const thePagesServedAreThoseHeld = () =>
	NAMES.every((name) => serving.has(name) === (pageOf(name) === 'served'));
/** A refused page is told to ask again in half a minute: whole seconds, as `Retry-After` says them. */
export const aRefusedPageIsToldWhenToAskAgain = () =>
	NAMES.every((name) => pageOf(name) !== 'refused' || REFUSED_WAIT_SECONDS === 30);
