// Direct-import formal verification of production `net.kernel.ts`: what one HTTP answer does to a request.
// Each case is an answer and the exact next step, written from the Fetch standard's redirect rules: a 307 or 308 keeps the
// method and the body, a 301 or 302 turns a POST alone into a GET without one and a 303 every method but GET and HEAD, no
// other status is a redirect, another origin never sees the request's headers, and the budget counts the redirects taken.
import { isRedirectStatus, stepRedirectHop, type RedirectStepOutcome } from './net.kernel.ts';

type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Budget = 0 | 1 | 2;

/** The method each redirect that may change it goes on with; a changed one goes on without the body. */
const REWRITES: readonly (readonly [status: number, next: Readonly<Record<Method, Method>>])[] = [
	[301, { GET: 'GET', HEAD: 'HEAD', POST: 'GET', PUT: 'PUT', PATCH: 'PATCH', DELETE: 'DELETE' }],
	[302, { GET: 'GET', HEAD: 'HEAD', POST: 'GET', PUT: 'PUT', PATCH: 'PATCH', DELETE: 'DELETE' }],
	[303, { GET: 'GET', HEAD: 'HEAD', POST: 'GET', PUT: 'GET', PATCH: 'GET', DELETE: 'GET' }]
];
const KEEPS: readonly number[] = [307, 308];
const ANSWERS: readonly (readonly [status: number, emptyBody: boolean])[] = [
	[200, false],
	[201, false],
	[204, true],
	[205, true],
	[206, false],
	[299, false],
	[300, false],
	[304, true],
	[305, false],
	[306, false],
	[309, false],
	[399, false],
	[400, false],
	[404, false],
	[500, false]
];
type Status = 299 | 300 | 301 | 302 | 303 | 304 | 305 | 306 | 307 | 308 | 309 | 310 | 399 | 400;
/** Whether each status sends the request on: every 3xx that is registered, and those beside them. */
const REDIRECTS: Readonly<Record<Status, boolean>> = {
	299: false,
	300: false,
	301: true,
	302: true,
	303: true,
	304: false,
	305: false,
	306: false,
	307: true,
	308: true,
	309: false,
	310: false,
	399: false,
	400: false
};
/** A redirect that names no address is the answer itself. */
const WITHOUT_LOCATION: readonly number[] = [301, 302, 303, 307, 308];

let method: Method = 'POST';
let sameOrigin = true;
let budget: Budget = 0;
/** Redirects taken so far; one more than the budget stands for a caller that lost count. */
let hop: 0 | 1 | 2 | 3 = 0;
/** The status asked about by itself, beside one request alone. */
let asked: Status = 300;

const step = (status: number, hasLocation: boolean): RedirectStepOutcome =>
	stepRedirectHop({ hop, maxRedirects: budget, status, hasLocation, sameOrigin, method });

const goesOn = (outcome: RedirectStepOutcome, nextMethod: Method, dropBody: boolean): boolean =>
	outcome.kind === 'redirect' &&
	outcome.nextHop === hop + 1 &&
	outcome.stripCrossOriginHeaders === !sameOrigin &&
	outcome.nextMethod === nextMethod &&
	outcome.dropBody === dropBody;

const responds = (outcome: RedirectStepOutcome, emptyBody: boolean): boolean =>
	outcome.kind === 'respond' && outcome.emptyBody === emptyBody;

export const send = (nextMethod: Method, nextSameOrigin: boolean) => {
	method = nextMethod;
	sameOrigin = nextSameOrigin;
	asked = 300;
};

export const count = (nextBudget: Budget, nextHop: 0 | 1 | 2 | 3) => {
	budget = nextBudget;
	hop = nextHop;
	asked = 300;
};

export const ask = (status: Status) => {
	asked = status;
	method = 'POST';
	sameOrigin = true;
	budget = 0;
	hop = 0;
};

/** A 301, 302, 303, 307 and 308 are redirects, and no other status is. */
export const onlyTheseStatusesAreRedirects = () => isRedirectStatus(asked) === REDIRECTS[asked];

/** A 307 or 308 within the budget repeats the request as it was. */
export const aKeptRedirectRepeatsTheRequest = () =>
	hop >= budget || KEEPS.every((status) => goesOn(step(status, true), method, false));

/** A 301, 302 or 303 within the budget goes on with the method of its row, and a request made a GET loses its body. */
export const aPlainRedirectSendsTheMethodOfItsStatus = () =>
	hop >= budget ||
	REWRITES.every(([status, next]) =>
		goesOn(step(status, true), next[method], next[method] !== method)
	);

/** Once the budget is spent, no redirect is followed. */
export const aSpentBudgetFollowsNothing = () =>
	hop < budget ||
	[...REWRITES.map(([status]) => status), ...KEEPS].every(
		(status) => step(status, true).kind === 'exceeded'
	);

/** Every other answer is the response, whatever the budget, with a location or without. */
export const everyOtherAnswerIsTheResponse = () =>
	ANSWERS.every(
		([status, emptyBody]) =>
			responds(step(status, false), emptyBody) && responds(step(status, true), emptyBody)
	) && WITHOUT_LOCATION.every((status) => responds(step(status, false), false));
