// Direct-import formal verification of production `lifecycle.kernel.ts` on the runs an agent started.
// One start: an automation's run, or two of them at once, with a job of a turn here that follows them or none; or the run
// that carries a turn. Each ends at any moment; the engine hears of it, the job tells of them all once the last is over,
// and the process closes or dies, each at any other. A job may tell long after its runs ended, for it waits for the runs
// those scheduled too. The next process reads the record of a job that had not told, and may die midway through that.
// Proves, over every interleaving:
// 1. The end of each run is told once at most: by its job, or by one note in its conversation.
// 2. It is told once the engine heard of it and no job here follows it, whatever closed meanwhile: what had ended as the
//    process closed is told by the next one, and what ends later as it ends. Only the end of a run no job followed, with
//    its process gone before the engine heard of it, stays untold.
// 3. A turn's run that failed for good gives up its conversation once, unless a turn of it runs here.
// The note's statement is modelled as it is written: it answers an ended run only while no note names it.
import { runComesTo, unwatched } from './lifecycle.kernel.ts';

type Run = 'a' | 'b';
type Count = 0 | 1 | 2;
const watched = new Set<string>();
let started: 'none' | 'one run' | 'two runs' | 'a turn' = 'none';
let over: readonly Run[] = [];
/** Ends that were published and are still to be heard here, and those heard, or that no process is left to hear. */
let published: readonly Run[] = [];
let heard: readonly Run[] = [];
let job: 'none' | 'follows' | 'told' = 'none';
let record: 'none' | 'stands' = 'none';
/** The next process has yet to read what the one before left on record. */
let opening = false;
/** A turn of the conversation runs here, whose run failed. */
let turning = false;
let told: Readonly<Record<Run, Count>> = { a: 0, b: 0 };
let noted: readonly Run[] = [];
let gaveUp: Count = 0;
let closes: Count = 0;
let lost = false;
/** Whether a turn of the conversation ran here as the engine heard of its run's end. */
let heardUnderATurn = false;

const more = (count: Count): 1 | 2 => (count === 0 ? 1 : 2);
const runs = (): readonly Run[] => {
	if (started === 'none') return [];
	return started === 'two runs' ? ['a', 'b'] : ['a'];
};
const tell = (run: Run) => {
	told = { ...told, [run]: more(told[run]) };
};
/** `runsEnded`: what nobody here watches is told, of those that are over. */
const tellUnwatched = (ids: readonly Run[]) => {
	for (const id of unwatched(watched, ids)) {
		const run = ids.find((one) => one === id);
		if (run === undefined || !over.includes(run)) continue;
		switch (runComesTo(started === 'a turn' ? 'a turn' : 'other', turning)) {
			case 'note':
				if (noted.includes(run)) break;
				noted = [...noted, run];
				tell(run);
				break;
			case 'gives up':
				gaveUp = more(gaveUp);
				break;
			case 'nothing':
				break;
		}
	}
};

export function starts(as: 'one run' | 'two runs' | 'a turn', isFollowed: boolean) {
	if (started !== 'none' || (as === 'a turn' && isFollowed)) return;
	started = as;
	if (!isFollowed) return;
	for (const run of runs()) watched.add(run);
	job = 'follows';
	record = 'stands';
}

/** No run starts or ends before the next process has read what it found. */
export function runEnds(run: Run) {
	if (opening || !runs().includes(run) || over.includes(run)) return;
	over = [...over, run];
	published = [...published, run];
}

export function engineHears(run: Run) {
	if (!published.includes(run)) return;
	published = published.filter((one) => one !== run);
	heard = [...heard, run];
	heardUnderATurn = turning;
	tellUnwatched([run]);
}

export function jobTells() {
	if (job !== 'follows' || over.length < runs().length) return;
	job = 'told';
	record = 'none';
	for (const run of runs()) tell(run);
}

/** Its jobs are cut short or die with it, and the next process follows none. */
export function processCloses() {
	if (started === 'none' || closes === 2) return;
	closes = more(closes);
	turning = false;
	if (published.length > 0 && record === 'none' && job !== 'told') lost = true;
	heard = [...heard, ...published];
	published = [];
	if (job === 'follows') job = 'none';
	watched.clear();
	opening = true;
}
/** What the record follows is told if it is over, and then the record goes: the process may die before it does. */
export function recordIsRead(dies: boolean) {
	if (!opening) return;
	if (record === 'stands') tellUnwatched(runs());
	if (dies && closes < 2) {
		closes = more(closes);
		return;
	}
	record = 'none';
	opening = false;
}

export function aTurnStarts() {
	if (started === 'a turn' && over.length === 0) turning = true;
}
export function thatTurnEnds() {
	turning = false;
}

export function anEndIsToldOnceAtMost() {
	return told.a <= 1 && told.b <= 1 && gaveUp <= 1 && told.a + gaveUp <= 1;
}

/** Ones a job follows are told by it, whenever it is done waiting. */
export function anEndNobodyHereFollowsIsTold() {
	if (started === 'a turn' || job === 'follows' || opening || lost) return true;
	return heard.every((run) => told[run] === 1);
}

/** Whoever watched it let go of it, so nothing is kept of a run that is over. */
export function aRunThatIsOverIsNotWatched() {
	return heard.every((run) => !watched.has(run));
}

/** Nobody is told of the run that carries a turn: its conversation says that the turn was lost. */
export function aTurnNobodyRunsIsGivenUpOnce() {
	if (started !== 'a turn') return gaveUp === 0;
	return told.a === 0 && (!heard.includes('a') || lost || gaveUp === (heardUnderATurn ? 0 : 1));
}
