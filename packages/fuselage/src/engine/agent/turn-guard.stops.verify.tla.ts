// Direct-import formal verification of production `turn-guard.kernel.ts`: when a turn stops trying.
// One real guard lives through up to six steps, each with every call failed or one that worked; another through two
// answers of two checks that were red, clean or could not run.
// Proves:
// 1. The turn stops at the fifth step in a row whose every call failed, and at no other.
// 2. It stops once a check has been red five rounds running, whatever another check says; a run that could not start
//    adds a round, and a clean one forgets them all.
// 3. A turn that is stuck on its calls says so, before it says that a check is red.
import type { Json } from '../../decl/values.ts';
import { FIXED } from './replies.ts';
import { CallGuard, checkRounds, recordCheckProgress } from './turn-guard.kernel.ts';

type Check = 'diagnose' | 'verify';
type Answer = 'red, 1 round' | 'red, 4 rounds' | 'red, 5 rounds' | 'could not run' | 'clean';

const ANSWERS: Readonly<Record<Answer, Json>> = {
	'red, 1 round': { failing: 9, rounds: 1 },
	'red, 4 rounds': { failing: 1, rounds: 4 },
	'red, 5 rounds': { failing: 1, rounds: 5 },
	'could not run': { error: 'no graph' },
	clean: {}
};
/** How long each answer says its check has been red: 0 when it is clean, `unsaid` when it could not run or does not say. */
const ROUNDS: readonly (readonly [answer: Json, rounds: number | 'unsaid'])[] = [
	[{ failing: 7, rounds: 2 }, 2],
	[{ failing: 1, rounds: 1 }, 1],
	[{ failing: 1 }, 'unsaid'],
	[{ failing: 0 }, 0],
	[{ failing: 0, rounds: 3 }, 0],
	[{}, 0],
	[{ types: { total: 0 } }, 0],
	[{ error: null }, 0],
	[{ error: 'The build did not start.' }, 'unsaid'],
	['done', 'unsaid'],
	[null, 'unsaid'],
	[[], 'unsaid']
];

let steps: readonly ('all failed' | 'one worked')[] = [];
let checks: readonly (readonly [Check, Answer])[] = [];
/** By the rules: the failed steps in a row, and each check's red rounds. */
let failing = 0;
let red: Readonly<Record<Check, number>> = { diagnose: 0, verify: 0 };

export function stepEnds(how: 'all failed' | 'one worked') {
	if (steps.length === 6 || checks.length > 0) return;
	steps = [...steps, how];
	failing = how === 'all failed' ? failing + 1 : 0;
}

export function checkEnds(check: Check, answer: Answer) {
	if (checks.length === 2 || steps.length > 0) return;
	checks = [...checks, [check, answer]];
	const rounds = {
		'red, 1 round': 1,
		'red, 4 rounds': 4,
		'red, 5 rounds': 5,
		'could not run': red[check] + 1,
		clean: 0
	};
	red = { ...red, [check]: rounds[answer] };
}

const checked = () => {
	const guard = new CallGuard();
	for (const [check, answer] of checks) guard.checked(check, ANSWERS[answer]);
	return guard;
};

export function theFifthFailedStepRunningStopsTheTurn() {
	const guard = new CallGuard();
	let running = 0;
	const held = steps.every((step) => {
		running = step === 'all failed' ? running + 1 : 0;
		const stop = guard.stops(2, step === 'all failed' ? 2 : 1);
		return running >= 5
			? stop?.code === 'toolFailures' && stop.text === FIXED.stuck
			: stop === undefined;
	});
	return held && running === failing;
}

export function aCheckRedForFiveRoundsStopsTheTurn() {
	const stop = checked().stops(1, 0);
	return red.diagnose >= 5 || red.verify >= 5
		? stop?.code === 'redChecks' && stop.text === FIXED.red
		: stop === undefined;
}

export function aStuckTurnSaysSoFirst() {
	const guard = checked();
	for (let step = 0; step < 4; step++) guard.stops(1, 1);
	return guard.stops(1, 1)?.code === 'toolFailures';
}

/** A job whose check never answered counts as one that could not run. */
export function aCheckWithoutAnAnswerAddsARound() {
	const guard = checked();
	guard.checked('verify');
	const stop = guard.stops(1, 0);
	return (stop === undefined) === (red.verify < 4 && red.diagnose < 5);
}

export function anAnswerSaysHowLongItsCheckHasBeenRed() {
	return ROUNDS.every(([answer, rounds]) => {
		const tally = new Map<string, number>([['diagnose', red.diagnose]]);
		const said = checkRounds(answer);
		recordCheckProgress(tally, 'verify', said);
		return (
			(said ?? 'unsaid') === rounds &&
			tally.get('verify') === (rounds === 0 ? undefined : rounds === 'unsaid' ? 1 : rounds) &&
			tally.get('diagnose') === red.diagnose
		);
	});
}
