// Direct-import formal verification of production `jobs.kernel.ts`.
// One job of a turn: a plain one, its record kept or not; one that follows runs, which go on by themselves; or one whose
// end its host reports. It is held by its turn, or outlives it. It finishes at any moment, and its turn closes, its host's
// service closes, its host dies, or hangs while the next one starts, at any other: between its end and its line, its line
// and the statement that tells it, its line and its result. Waiters of the turn wait for it, give up and wait again, and
// each step takes the lines that wait.
// Proves, over every interleaving:
// 1. A job's end is told once at most, whoever is there for it: a waiter, a step, the conversation, the next host.
// 2. One with a record is told once, whatever dies: its record stands until then, and the next host tells what it finds.
// 3. While its host lives it tells an end itself, unless the job was cut short and that is told elsewhere.
// 4. What is told is how it ended: its result if it finished, that it was cut short if it was, and that its host stopped
//    only once it had.
// An end that is being told is told whole (`Effect.uninterruptible`), and each statement about a record succeeds: it tells
// the end as the record goes, and nothing when the record is gone. Assumed: no death falls between a waiter's taking the
// result and its record's going, whose statement is sent first.
import { closed, collected, lineGoes, takeLines, tells, type Board } from './jobs.kernel.ts';

type Said = 'result' | 'cut short' | 'its host stopped' | 'what its runs came to';
type Kind = 'recorded' | 'unrecorded' | 'follows runs' | 'reported';
const JOB = 'job';

const board: Board<'the job', Said> = { state: 'open', all: new Map(), lines: new Map() };
let kind: 'none' | Kind = 'none';
let life: 'turn' | 'detached' = 'turn';
let record: 'none' | 'stands' = 'none';
let job: 'running' | 'ended' = 'running';
/** Where its fiber is: at work, with its result to give, or over. */
let at: 'work' | 'result' | 'over' = 'work';
/** A line on its way: a step that took it writes it, or it is queued for the conversation. */
let line: 'none' | { readonly by: 'a step' | 'the conversation'; readonly says: Said } = 'none';
let interrupted = false;
let given = false;
let waiters: 0 | 1 | 2 = 0;
let told: readonly Said[] = [];
/** How it really ended. */
let ended: 'not' | 'finished' | 'cut' = 'not';
/** A newer host runs: this one died, or its turn writes nothing any more. */
let replaced = false;

const keepsRecord = () => kind === 'recorded' || kind === 'follows runs';
/** Whoever else tells that it was cut short: its runs or its host, and the next host for one that only its host's close cuts. */
const elsewhere = () =>
	kind === 'reported' || kind === 'follows runs' || (kind === 'recorded' && life === 'detached');
const tell = (says: Said) => {
	told = [...told, says];
};
/** A statement that tells an end as its record goes. */
const tellWithItsRecord = (says: Said) => {
	if (!keepsRecord()) {
		if (!replaced) tell(says);
		return;
	}
	if (record === 'stands') tell(says);
	record = 'none';
};
const ends = (how: 'finished' | 'cut') => {
	const says = tells(job, how, elsewhere());
	if (job === 'running') ended = how;
	job = 'ended';
	at = how === 'finished' ? 'result' : 'over';
	if (!says) return;
	const said = how === 'finished' ? 'result' : 'cut short';
	if (lineGoes(board, JOB, said) === 'conversation') line = { by: 'the conversation', says: said };
};

export function starts(as: Kind, lives: 'turn' | 'detached') {
	if (kind !== 'none') return;
	kind = as;
	life = lives;
	record = keepsRecord() ? 'stands' : 'none';
	board.all.set(JOB, 'the job');
}

export function finishes() {
	if (kind !== 'none' && at === 'work' && !interrupted) ends('finished');
}
/** Its end is told whole before its result is given. */
export function resultIsGiven() {
	if (at !== 'result' || interrupted || line !== 'none') return;
	given = true;
	at = 'over';
}
/** An interrupted fiber: at work, or with a result nobody waits for. */
export function isCut() {
	if (interrupted && (at === 'work' || (at === 'result' && line === 'none'))) ends('cut');
}

export function lineIsWritten() {
	if (line === 'none') return;
	const { says } = line;
	line = 'none';
	tellWithItsRecord(says);
}

export function waits() {
	if (kind === 'none' || board.state === 'closed' || waiters === 2 || !board.all.has(JOB)) return;
	waiters = waiters === 0 ? 1 : 2;
}
export function waiterIsDone(as: 'has it' | 'gives up') {
	if (waiters === 0 || (as === 'has it' && !given)) return;
	waiters = waiters === 2 ? 1 : 0;
	if (as === 'has it' && collected(board, JOB) !== undefined) tellWithItsRecord('result');
}

/** The next step starts once every call of the last one answered. */
export function stepTakesLines() {
	if (board.state !== 'open' || waiters > 0 || line !== 'none') return;
	for (const says of takeLines(board)) line = { by: 'a step', says };
}

export function turnCloses() {
	if (kind === 'none' || board.state === 'closed' || line !== 'none') return;
	waiters = 0;
	for (const says of closed(board)) line = { by: 'the conversation', says };
	if (life === 'turn') interrupted = true;
}
/** The host closes in order: its turns first, then what outlived them. */
export function serviceCloses() {
	if (board.state === 'closed') interrupted = true;
}

/** The next host tells what it finds on record. The one before closed, died, or hung and goes on. */
export function nextHostStarts(after: 'its end' | 'a hang') {
	if (kind === 'none' || replaced) return;
	replaced = true;
	if (after === 'its end') {
		at = 'over';
		line = 'none';
		waiters = 0;
		board.state = 'closed';
		board.lines.clear();
		board.all.clear();
	}
	if (record === 'stands')
		tell(kind === 'follows runs' ? 'what its runs came to' : 'its host stopped');
	record = 'none';
}

export function anEndIsToldOnceAtMost() {
	return told.length <= 1;
}

export function oneOnRecordIsNeverLost() {
	return !keepsRecord() || told.length === 1 || record === 'stands';
}

export function aHostThatLivesTellsItself() {
	const untold = at !== 'over' || board.lines.size > 0 || line !== 'none';
	return untold || replaced || told.length === 1 || (ended === 'cut' && elsewhere());
}

export function whatIsToldIsHowItEnded() {
	return told.every((said) => {
		if (said === 'result') return ended === 'finished';
		if (said === 'cut short') return ended === 'cut';
		return replaced && (said === 'its host stopped') === (kind === 'recorded');
	});
}
