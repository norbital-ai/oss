// Direct-import formal verification of `publication.kernel.ts`.
// One act under one key: its statement commits or the database rolls it back (for a reason the act goes on from, or
// with an error it does not), and its call ends with its answer, with the database's word, or with neither. The request may be planned once more after a moved read, and sent once more
// after a call that ended with neither; a statement that finds its key used writes nothing and answers what the first
// stored. The hub does what the kernel says it hears: it takes an answer's rows, or reads every view again. Proves:
// 1. A commit that landed is shown once no statement of its key is in flight, whether or not its answer arrived.
// 2. Nothing is shown that did not land.
// 3. Only a call that ended with neither answer nor the database's word reads the views again: any other costs no read.
// 4. The act goes on with the answer or the refusal its own call ended with.
// Bound: a call ends once the database has ended its statement. One still running when its call is given up (the
// adapter's wall) may land after the reread; the hub is not told of it then, though audit recovery finds its receipt.
import { afterRollback, type Rollback } from './idempotency.kernel.ts';
import { heard } from './publication.kernel.ts';

/** What the database made of the statement in flight; `kept`: its key was used, so it wrote nothing. */
type Statement = 'none' | 'running' | 'committed' | 'kept' | 'failed' | Rollback;
/** How the last call ended, as far as the request goes on from it. */
type Ended = 'never' | 'answered' | 'silent' | 'replan' | 'refused';

/** The act's rows: in the database, and in the views and the answer cache. */
let landed = false;
let shown = false;
let statement: Statement = 'none';
let ended: Ended = 'never';
let replanned = false;
let resent = false;
let needlessReread = false;
let passedOnAnother = false;

const end = (next: Ended) => {
	statement = 'none';
	ended = next;
};

/** The request's first statement, its one replanned after a moved read, or its one resend after no answer. */
export function send() {
	if (statement !== 'none') return;
	if (ended === 'replan' && !replanned) replanned = true;
	else if (ended === 'silent' && !resent) resent = true;
	else if (ended !== 'never') return;
	statement = 'running';
}

export function databaseCommits() {
	if (statement !== 'running') return;
	statement = landed ? 'kept' : 'committed';
	landed = true;
}

export function databaseRollsBack(why: Rollback) {
	if (statement === 'running') statement = why;
}

/** The database fails the statement with an error no outcome is decided from: rolled back all the same. */
export function databaseFails() {
	if (statement === 'running') statement = 'failed';
}

/** The call ends: with what the database made of its statement (`arrives`), or with neither answer nor refusal. */
export function callEnds(arrives: boolean) {
	const made = statement;
	if (made === 'none' || made === 'running') return;
	const wrote =
		made === 'committed' || made === 'kept' ? { rows: made === 'committed' } : undefined;
	const refused = made === 'committed' || made === 'kept' || made === 'failed' ? undefined : made;
	const call = heard({
		answer: arrives ? wrote : undefined,
		rolledBack: arrives && wrote === undefined,
		refusal: arrives ? refused : undefined
	});
	if (call.hears === 'rows') {
		if (call.answer !== wrote) passedOnAnother = true;
		if (call.answer.rows) shown = true;
		end('answered');
	} else if (call.hears === 'nothing') {
		if (call.refusal !== refused) passedOnAnother = true;
		end(call.refusal !== undefined && afterRollback(call.refusal).replay ? 'replan' : 'refused');
	} else {
		// the views read the database as it stands
		if (arrives) needlessReread = true;
		shown = landed;
		end('silent');
	}
}

export function aLandedCommitIsShownOnceNoStatementIsInFlight() {
	return !(landed && statement === 'none' && !shown);
}

export function nothingIsShownThatDidNotLand() {
	return landed || !shown;
}

export function onlyACallWithoutAnswerOrRefusalReadsAgain() {
	return !needlessReread;
}

export function theActGoesOnWithItsOwnAnswerOrRefusal() {
	return !passedOnAnother;
}
