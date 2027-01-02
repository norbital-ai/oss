// Direct-import formal verification of production `turn-guard.kernel.ts`: which calls a turn may still make.
// One real guard settles up to three rounds of calls: two calls of one tool, a call of another whose name starts the
// same, scripts that throw, catch every failure, call no tool or hit a limit, a check that came back red, and a tool
// that is not offered. A call the guard refuses is not run, as `executeCalls` has it.
// Proves:
// 1. A call is refused exactly once it failed three times since it, or something it needs, last worked.
// 2. A tool that works again frees its own calls alone; a script that works frees itself and the scripts that had
//    called the tools it made work, never one that hit a limit.
// 3. Every failed call is counted, a script that caught the failure of all it called among them, and the last failure
//    that really ran is the one told.
// 4. A call a dead process left unanswered is held back once, unless it changes nothing.
import { AGENT_LIMITS } from './limits.ts';
import { NUDGE } from './replies.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import type { Json } from '../../decl/values.ts';
import { CallGuard } from './turn-guard.kernel.ts';

/** The calls the guard is asked about. */
type Key = 'read a' | 'read b' | 'read_file a' | 'script one' | 'script two' | 'check';
type Event =
	| 'read a fails'
	| 'read b fails'
	| 'read a works'
	| 'read_file a fails'
	| 'script one throws after a read'
	| 'script one throws at once'
	| 'script one hits a limit'
	| 'script one works'
	| 'script two catches all'
	| 'another script reads'
	| 'check is red'
	| 'not offered';
type Settled = {
	readonly key: string;
	readonly name: string;
	readonly result: Json;
	/** The tools the script called, and whether each call worked. */
	readonly called?: readonly (readonly [tool: string, ok: boolean])[];
	/** Times in a row. */
	readonly times: number;
	readonly as?: 'check' | 'skipped';
	/** What the turn says of the failure; none for a call that worked. */
	readonly says?: string;
};

const KEYS: readonly Key[] = [
	'read a',
	'read b',
	'read_file a',
	'script one',
	'script two',
	'check'
];
const nameOf = (key: string) => (key.startsWith('script') ? 'run_js' : (key.split(' ')[0] ?? key));
/** A direct call's key opens with its tool, as `callKey` writes it. */
const keyOf = (key: string) => `${nameOf(key)}\u0000${key}`;

const EVENTS: Readonly<Record<Event, Settled>> = {
	'read a fails': {
		key: 'read a',
		name: 'read',
		result: { error: 'no a' },
		times: 3,
		says: 'no a'
	},
	'read b fails': {
		key: 'read b',
		name: 'read',
		result: { error: 'no b' },
		times: 3,
		says: 'no b'
	},
	'read a works': { key: 'read a', name: 'read', result: { rows: 1 }, times: 1 },
	'read_file a fails': {
		key: 'read_file a',
		name: 'read_file',
		result: { error: 'no file' },
		times: 3,
		says: 'no file'
	},
	'script one throws after a read': {
		key: 'script one',
		name: 'run_js',
		result: { error: 'threw late' },
		called: [
			['read', false],
			['save', true]
		],
		times: 1,
		says: 'threw late'
	},
	'script one throws at once': {
		key: 'script one',
		name: 'run_js',
		result: { error: 'threw' },
		times: 2,
		says: 'threw'
	},
	'script one hits a limit': {
		key: 'script one',
		name: 'run_js',
		result: { error: 'too much memory', limit: 'memory' },
		called: [['read', true]],
		times: 1,
		says: 'too much memory'
	},
	'script one works': { key: 'script one', name: 'run_js', result: { ok: 1 }, times: 1 },
	'script two catches all': {
		key: 'script two',
		name: 'run_js',
		result: { caught: 'no answer' },
		called: [
			['save', false],
			['save', false]
		],
		times: 3,
		says: '{"caught":"no answer"}'
	},
	'another script reads': {
		key: 'script three',
		name: 'run_js',
		result: null,
		called: [
			['read', true],
			['save', false]
		],
		times: 1
	},
	'check is red': {
		key: 'check',
		name: 'check',
		result: { error: 'would not start' },
		times: 4,
		as: 'check',
		says: 'would not start'
	},
	'not offered': {
		key: 'ghost',
		name: 'ghost',
		result: { error: 'no such tool' },
		times: 1,
		as: 'skipped',
		says: 'no such tool'
	}
};
const NONE: Readonly<Record<Key, number>> = {
	'read a': 0,
	'read b': 0,
	'read_file a': 0,
	'script one': 0,
	'script two': 0,
	check: 0
};

let history: readonly Event[] = [];
/** By the rules: each call's failures since it last worked, whether script one's had called `read`, and what is told. */
let failures: Readonly<Record<Key, number>> = NONE;
let hadRead = false;
let failed = 0;
let lastError = '';

const LIMIT = 3;
const fails = (event: Event, key: Key) => {
	failures = { ...failures, [key]: failures[key] + EVENTS[event].times };
};

/** What one round of calls comes to, by the rules. */
const comesTo = (event: Event) => {
	switch (event) {
		case 'read a fails':
			return fails(event, 'read a');
		case 'read b fails':
			return fails(event, 'read b');
		case 'read_file a fails':
			return fails(event, 'read_file a');
		case 'script two catches all':
			return fails(event, 'script two');
		case 'script one throws at once':
			return fails(event, 'script one');
		case 'script one throws after a read':
			hadRead = true;
			return fails(event, 'script one');
		case 'script one hits a limit':
			hadRead = false;
			failures = { ...failures, 'script one': LIMIT };
			return;
		case 'read a works':
			failures = { ...failures, 'read a': 0, 'read b': 0 };
			return;
		case 'script one works':
			hadRead = false;
			failures = { ...failures, 'script one': 0 };
			return;
		case 'another script reads':
			if (hadRead) failures = { ...failures, 'script one': 0 };
			hadRead = false;
	}
};

export function round(event: Event) {
	if (history.length === 3) return;
	const { key, times, says, as } = EVENTS[event];
	const asked = KEYS.find((one) => one === key);
	if (asked !== undefined && failures[asked] >= LIMIT) return;
	history = [...history, event];
	if (says !== undefined) {
		failed += times;
		if (as !== 'skipped' || lastError === '') lastError = says;
	}
	comesTo(event);
}

const lived = () => {
	const guard = new CallGuard();
	for (const event of history) {
		const { key, name, result, called = [], times, as } = EVENTS[event];
		const trace: readonly ScriptTraceEntry[] = called.map(([tool, ok], seq) => ({
			seq,
			tool,
			ms: 1,
			ok
		}));
		for (let time = 0; time < times; time++)
			guard.settled({ key: keyOf(key), name }, result, trace, {
				check: as === 'check',
				skipped: as === 'skipped'
			});
	}
	return guard;
};

export function aCallIsRefusedOnceItFailedThreeTimes() {
	const guard = lived();
	return (
		AGENT_LIMITS.sameFailure === LIMIT &&
		KEYS.every((key) => {
			const why = guard.refuses(keyOf(key), nameOf(key), key, false);
			return failures[key] >= LIMIT
				? why === 'Not run: this call hit a limit or already failed several times this turn.'
				: why === undefined;
		})
	);
}

export function everyFailureIsCountedAndTheLastRealOneTold() {
	const guard = lived();
	return guard.failed === failed && guard.lastError === lastError;
}

/**
 * A refusal is told once: the same call after it is the model's answer to it. Other calls, and a pure one, run. (asked
 * of a turn of one round at most: what it settled is no part of this)
 */
export function anUnansweredCallIsHeldBackOnce() {
	if (history.length > 1) return true;
	const guard = lived();
	guard.unanswered('save', '{"x":1}');
	guard.unanswered('look', '{"x":1}');
	guard.unanswered('bare', undefined);
	const why = (name: string, args: string, pure: boolean) =>
		guard.refuses(`${name}\u0000${history.length}`, name, args, pure);
	return (
		why('save', '{"x":2}', false) === undefined &&
		why('sav', 'e{"x":1}', false) === undefined &&
		why('save', '{"x":1}', false) === NUDGE.replayed &&
		why('save', '{"x":1}', false) === undefined &&
		why('look', '{"x":1}', true) === undefined &&
		why('look', '{"x":1}', false) === undefined &&
		why('bare', '', false) === NUDGE.replayed
	);
}

/** A script's own answer can be long: the turn keeps its opening. */
export function aCaughtFailureIsToldByItsOpening() {
	if (history.length > 1) return true;
	const guard = lived();
	const said = 'x'.repeat(600);
	guard.settled(
		{ key: keyOf('script five'), name: 'run_js' },
		said,
		[{ seq: 0, tool: 'read', ms: 1, ok: false }],
		{ check: false, skipped: false }
	);
	return guard.failed === failed + 1 && guard.lastError === `"${'x'.repeat(499)}`;
}
