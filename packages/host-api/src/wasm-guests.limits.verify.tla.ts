// Direct-import formal verification of production `wasm-guests.kernel.ts`: the memory and the stack each request gets, and
// what each slice of a run costs. Each table says what is answered just under a limit, at it and one past it, in numbers
// written out from the limits (4 to 512 MiB of memory, 64 when none is named; an eighth of it as stack, 512 KiB to 2 MiB;
// a budget in milliseconds, 3,000 on the hosts). A guest given less than it asked for, or run uncounted, fails here as one
// given too much does.
import {
	advanceWasmBudget,
	clampWasmMemoryLimitBytes,
	computeWasmStackLimitBytes,
	type WasmBudgetStep
} from './wasm-guests.kernel.ts';

/** Where a request stands: under the least, at it, within, at the most, past it, or no request at all. */
type Place = 'below' | 'least' | 'within' | 'most' | 'above' | 'malformed';
type Table<Case> = Readonly<Record<Place, readonly Case[]>>;

/** MiB asked for, bytes given. */
const MEMORY: Table<readonly [mib: number, bytes: number]> = {
	below: [
		[0, 4_194_304],
		[1, 4_194_304],
		[3, 4_194_304],
		[3.99, 4_194_304]
	],
	least: [
		[4, 4_194_304],
		[5, 5_242_880]
	],
	within: [
		[4.5, 4_718_592],
		[64, 67_108_864],
		[128, 134_217_728],
		// whole bytes only
		[100.000_000_1, 104_857_600]
	],
	most: [
		[511, 535_822_336],
		[512, 536_870_912]
	],
	above: [
		[513, 536_870_912],
		[2048, 536_870_912],
		[Number.POSITIVE_INFINITY, 536_870_912]
	],
	malformed: [
		[Number.NaN, 67_108_864],
		[-16, 4_194_304]
	]
};

/** Bytes of memory, bytes of stack. */
const STACK: Table<readonly [memory: number, stack: number]> = {
	below: [
		[1, 524_288],
		[4_194_296, 524_288]
	],
	least: [
		[4_194_304, 524_288],
		[4_194_312, 524_289]
	],
	within: [
		[5_242_880, 655_360],
		[8_388_608, 1_048_576],
		// whole bytes only
		[8_388_615, 1_048_576]
	],
	most: [
		[16_777_208, 2_097_151],
		[16_777_216, 2_097_152]
	],
	above: [
		[16_777_224, 2_097_152],
		[67_108_864, 2_097_152],
		[536_870_912, 2_097_152]
	],
	// a stack is never unlimited, which is what 0 would mean
	malformed: [
		[0, 524_288],
		[-1, 524_288],
		[Number.NaN, 524_288]
	]
};

type Slice = Readonly<{
	used: number;
	budget: number;
	slice: number;
	timedOut: boolean;
	answer: WasmBudgetStep;
}>;
const slice = (
	[used, budget, ran]: readonly [used: number, budget: number, ran: number],
	how: 'ended' | 'timed out',
	[nextUsedMs, remainingMs, exhausted]: readonly [next: number, left: number, exhausted: boolean]
): Slice => ({
	used,
	budget,
	slice: ran,
	timedOut: how === 'timed out',
	answer: { nextUsedMs, remainingMs, exhausted }
});

const BUDGET: Table<Slice> = {
	// what the runner asks before each slice: nothing ran, nothing is taken
	below: [
		slice([0, 3000, 0], 'ended', [0, 3000, false]),
		slice([2999, 3000, 0], 'ended', [2999, 1, false]),
		slice([0, 1, 0], 'ended', [0, 1, false])
	],
	least: [
		slice([0, 3000, 1], 'ended', [1, 2999, false]),
		slice([0, 3000, 0.25], 'ended', [0.25, 2999.75, false]),
		slice([0.25, 3000, 0.5], 'ended', [0.75, 2999.25, false])
	],
	within: [
		slice([1000, 3000, 500], 'ended', [1500, 1500, false]),
		slice([1000, 3000, 1999], 'ended', [2999, 1, false]),
		// a slice the deadline stopped takes all that was left, however little it measured
		slice([1000, 3000, 0], 'timed out', [3000, 0, true]),
		slice([1000, 3000, 1999], 'timed out', [3000, 0, true])
	],
	most: [
		slice([1000, 3000, 2000], 'ended', [3000, 0, true]),
		slice([1000, 3000, 2000], 'timed out', [3000, 0, true]),
		slice([3000, 3000, 0], 'ended', [3000, 0, true]),
		slice([0, 1, 1], 'ended', [1, 0, true])
	],
	// what ran is counted in full, past the budget too
	above: [
		slice([1000, 3000, 2001], 'ended', [3001, 0, true]),
		slice([1000, 3000, 2001], 'timed out', [3001, 0, true])
	],
	// no time is given back, and a budget that is no number of milliseconds is none
	malformed: [
		slice([1000, 3000, -5], 'ended', [1000, 2000, false]),
		slice([1000, 3000, Number.NaN], 'ended', [1000, 2000, false]),
		slice([-5, 3000, 1], 'ended', [1, 2999, false]),
		slice([0, 0, 0], 'ended', [0, 0, true]),
		slice([0, -1, 0], 'ended', [0, 0, true]),
		slice([0, Number.NaN, 0], 'ended', [0, 0, true]),
		slice([0, Number.POSITIVE_INFINITY, 0], 'ended', [0, 0, true])
	]
};

let place: Place = 'within';

export const standAt = (next: Place) => {
	place = next;
};

/** A guest gets the memory it asks for, in bytes, between the least and the most. */
export const memoryIsGivenAsAsked = () =>
	MEMORY[place].every(([mib, bytes]) => clampWasmMemoryLimitBytes(mib) === bytes);

/** A guest's stack is an eighth of its memory, between the least and the most. */
export const stackIsAnEighthOfMemory = () =>
	STACK[place].every(([memory, stack]) => computeWasmStackLimitBytes(memory) === stack);

/** A slice costs the time it ran, one the deadline stopped at least what was left, and the run ends at its budget. */
export const everySliceIsCounted = () =>
	BUDGET[place].every(({ used, budget, slice: ran, timedOut, answer }) => {
		const step = advanceWasmBudget(used, budget, ran, timedOut);
		return (
			step.nextUsedMs === answer.nextUsedMs &&
			step.remainingMs === answer.remainingMs &&
			step.exhausted === answer.exhausted
		);
	});
