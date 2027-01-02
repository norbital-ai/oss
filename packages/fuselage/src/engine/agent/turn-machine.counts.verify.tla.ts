// Direct-import formal verification of production `turn-machine.kernel.ts`: what a turn counts.
// The real class lives through every order of events of one kind: up to four checkpoints and model steps, three model
// calls with what each reported, or five silences.
// Proves:
// 1. A turn compacts by itself three times with no model step between, and never again after a failed checkpoint.
// 2. A written checkpoint forgets the files in view and the last call's size; a failed one keeps the files.
// 3. A turn's usage is the sum of its calls: what none of them reported stays unsaid, and a provider is named once.
// 4. A turn asks again three times after a silence, for smaller calls once; and it asks for a missing answer once.
import type { Receipt, Usage } from './schema.ts';
import { TurnState } from './turn-machine.kernel.ts';

type Checkpoint = 'answered' | 'checkpoint' | 'failed checkpoint';
type Call = 'bare' | 'full' | 'free, elsewhere';
type Silence = 'stream dropped' | 'call dropped' | 'no answer';

const CALLS = {
	bare: { input: 100, output: 10 },
	full: { input: 20, output: 3, cost: 0.5, cached: 16, reasoning: 2, provider: 'north' },
	'free, elsewhere': { input: 7, output: 1, cost: 0, cached: 0, reasoning: 0, provider: 'south' }
};
const RECEIPT: Receipt = {
	outcome: 'committed',
	callable: 'create',
	records: [{ model: 'order', id: 'o1' }]
};

let checkpoints: readonly Checkpoint[] = [];
let calls: readonly Call[] = [];
let silences: readonly Silence[] = [];

const quiet = () => checkpoints.length === 0 && calls.length === 0 && silences.length === 0;

export function checkpointEnds(event: Checkpoint) {
	if (checkpoints.length === 4 || (checkpoints.length === 0 && !quiet())) return;
	checkpoints = [...checkpoints, event];
}

export function callEnds(call: Call) {
	if (calls.length === 3 || (calls.length === 0 && !quiet())) return;
	calls = [...calls, call];
}

export function fallsSilent(how: Silence) {
	if (silences.length === 5 || (silences.length === 0 && !quiet())) return;
	silences = [...silences, how];
}

const withCheckpoints = () => {
	const state = new TurnState({
		receipts: [RECEIPT],
		files: [{ mime: 'image/png', bytes: new Uint8Array(1) }]
	});
	for (const event of checkpoints) {
		if (event === 'answered') state.answered(500);
		else {
			state.compacting();
			state.compacted(event === 'checkpoint');
		}
	}
	return state;
};

export function aTurnCompactsThreeTimesRunningAndNeverAfterAFailure() {
	const running = checkpoints.length - 1 - checkpoints.lastIndexOf('answered');
	const { compaction, compacts } = withCheckpoints();
	return (
		compaction.count === running &&
		compacts === (running < 3 && !checkpoints.includes('failed checkpoint'))
	);
}

/** Past most of the window the next step writes a checkpoint: one just written must not ask for another. */
export function aCheckpointForgetsTheLastCallsSize() {
	return withCheckpoints().lastInput === (checkpoints.at(-1) === 'answered' ? 500 : 0);
}

export function aWrittenCheckpointForgetsTheFilesAndNoReceipt() {
	const { files, receipts } = withCheckpoints();
	return files.length === (checkpoints.includes('checkpoint') ? 0 : 1) && receipts.length === 1;
}

export function aTurnsUsageIsTheSumOfItsCalls() {
	const state = new TurnState();
	for (const call of calls) state.spend(CALLS[call]);
	const many = (call: Call) => calls.filter((one) => one === call).length,
		[bare, full, free] = [many('bare'), many('full'), many('free, elsewhere')],
		reported = full + free > 0;
	const providers = [...(full > 0 ? ['north'] : []), ...(free > 0 ? ['south'] : [])];
	const first = calls.find((call) => call !== 'bare');
	const expected: Usage = {
		input: 100 * bare + 20 * full + 7 * free,
		output: 10 * bare + 3 * full + free,
		calls: calls.length,
		...(reported
			? {
					cost: 0.5 * full,
					cached: 16 * full,
					reasoning: 2 * full,
					providers: first === 'full' ? providers : providers.toReversed()
				}
			: {})
	};
	const { usage } = state;
	return (
		usage.input === expected.input &&
		usage.output === expected.output &&
		usage.calls === expected.calls &&
		usage.cost === expected.cost &&
		usage.cached === expected.cached &&
		usage.reasoning === expected.reasoning &&
		usage.providers?.join() === expected.providers?.join()
	);
}

/** A call that does not say what it read from the cache is no drop, and what the last one read still judges the next. */
export function anUnsaidCacheReadJudgesNothing() {
	const state = new TurnState();
	let left = 0;
	return [...calls, 'free, elsewhere' as const].every((call) => {
		const dropped = state.spend(CALLS[call]);
		const expected = call === 'free, elsewhere' && left > 0;
		if (call === 'full') left = 16;
		else if (call === 'free, elsewhere') left = 0;
		return dropped === expected;
	});
}

export function aSilentProviderIsAskedAgainThreeTimes() {
	const state = new TurnState();
	let stalls = 0,
		coached = false,
		asked = false;
	return silences.every((how) => {
		if (how === 'no answer') {
			const first = !asked;
			asked = true;
			return state.silent() === (first ? 'ask' : 'fail');
		}
		const answer = state.stall(how === 'call dropped');
		stalls++;
		if (stalls > 3) return answer === 'fail';
		const smaller = how === 'call dropped' && !coached;
		coached ||= smaller;
		return answer === (smaller ? 'smaller' : 'again');
	});
}
