// Direct-import formal verification of production `membrane-budget.kernel.ts`: what each budget answers, and what it
// counts, at the limits the hosts run with. Each table says what one use costs just under a limit, at it and one past it,
// in numbers written out from the limits (200 lines, 8,000 and 262,144 characters; 4 and 16 MiB of digests; 64 KiB and
// 1 MiB of random bytes; 64 levels, 100,000 nodes and 256 MiB a crossing; 3 s of processor time). A budget that refuses
// what fits, or lets it through uncounted, fails here as one that lets too much through does.
import {
	admitConsoleLine,
	chargeCrossingNode,
	chargeDigestBytes,
	chargeRandomBytes,
	chargeSessionCpu,
	enterCrossingDepth,
	GUEST_CONSOLE,
	GUEST_CRYPTO,
	MEMBRANE_CROSSING,
	type ByteChargeOutcome,
	type ConsoleBudgetState,
	type CrossingBudgetState,
	type CrossingDepthOutcome,
	type CrossingNodeOutcome,
	type SessionCpuBilling
} from './membrane-budget.kernel.ts';

/** Where a use stands: the first of its session, well inside, the last that fits, what does not, or no use at all. */
type Place = 'first' | 'under' | 'at' | 'past' | 'malformed';
type Table<Case> = Readonly<Record<Place, readonly Case[]>>;

/** `text` is kept of the line and `as` of the level; without them the line is dropped. */
type ConsoleCase = Readonly<{
	said: ConsoleBudgetState;
	level: unknown;
	line: unknown;
	kept?: Readonly<{ text: string; as: string }>;
	next: ConsoleBudgetState;
}>;
type ByteCase = Readonly<{ used: number; bytes: number; answer: ByteChargeOutcome }>;
type RandomCase = Readonly<{ used: number; bytes: unknown; answer: ByteChargeOutcome }>;
type DepthCase = Readonly<{ depth: number; answer: CrossingDepthOutcome }>;
type NodeCase = Readonly<{
	held: CrossingBudgetState;
	bytes: number;
	answer: CrossingNodeOutcome;
}>;
type CpuCase = Readonly<{
	used: number;
	measured: number;
	timedOut: boolean;
	bill: SessionCpuBilling;
}>;

const SILENT: ConsoleBudgetState = { lineCount: 0, chars: 0, dropped: 0 };
/** 8,000 characters, the first and the last of them their own. */
const LONG = `a${'-'.repeat(7998)}z`;

const CONSOLE: Table<ConsoleCase> = {
	first: [
		{
			said: SILENT,
			level: 'info',
			line: 'hello',
			kept: { text: 'hello', as: 'info' },
			next: { lineCount: 1, chars: 5, dropped: 0 }
		},
		// an empty line is a line
		{
			said: SILENT,
			level: 'warn',
			line: '',
			kept: { text: '', as: 'warn' },
			next: { lineCount: 1, chars: 0, dropped: 0 }
		}
	],
	under: [
		{
			said: { lineCount: 198, chars: 10, dropped: 0 },
			level: 'info',
			line: 'ab',
			kept: { text: 'ab', as: 'info' },
			next: { lineCount: 199, chars: 12, dropped: 0 }
		},
		{
			said: { lineCount: 3, chars: 262_141, dropped: 2 },
			level: 'info',
			line: 'ab',
			kept: { text: 'ab', as: 'info' },
			next: { lineCount: 4, chars: 262_143, dropped: 2 }
		},
		{
			said: SILENT,
			level: 'fifteen-letters',
			line: LONG.slice(0, 7999),
			kept: { text: LONG.slice(0, 7999), as: 'fifteen-letters' },
			next: { lineCount: 1, chars: 7999, dropped: 0 }
		}
	],
	at: [
		{
			said: { lineCount: 199, chars: 10, dropped: 0 },
			level: 'info',
			line: 'ab',
			kept: { text: 'ab', as: 'info' },
			next: { lineCount: 200, chars: 12, dropped: 0 }
		},
		{
			said: { lineCount: 3, chars: 262_142, dropped: 2 },
			level: 'info',
			line: 'ab',
			kept: { text: 'ab', as: 'info' },
			next: { lineCount: 4, chars: 262_144, dropped: 2 }
		},
		{
			said: SILENT,
			level: 'sixteen--letters',
			line: LONG,
			kept: { text: LONG, as: 'sixteen--letters' },
			next: { lineCount: 1, chars: 8000, dropped: 0 }
		}
	],
	past: [
		// the lines run out while characters are left, and the characters while lines are
		{
			said: { lineCount: 200, chars: 10, dropped: 0 },
			level: 'info',
			line: 'ab',
			next: { lineCount: 200, chars: 10, dropped: 1 }
		},
		{
			said: { lineCount: 3, chars: 262_144, dropped: 2 },
			level: 'info',
			line: 'ab',
			next: { lineCount: 3, chars: 262_144, dropped: 3 }
		},
		// what is left of a line that does not fit whole is its beginning
		{
			said: { lineCount: 3, chars: 262_143, dropped: 2 },
			level: 'info',
			line: 'ab',
			kept: { text: 'a', as: 'info' },
			next: { lineCount: 4, chars: 262_144, dropped: 2 }
		},
		{
			said: SILENT,
			level: 'seventeen-letters',
			line: `${LONG}!`,
			kept: { text: LONG, as: 'seventeen-letter' },
			next: { lineCount: 1, chars: 8000, dropped: 0 }
		}
	],
	// a guest's object is never turned into text
	malformed: [
		{
			said: { lineCount: 7, chars: 9, dropped: 4 },
			level: 'info',
			line: { toString: 'text' },
			next: { lineCount: 7, chars: 9, dropped: 5 }
		},
		{
			said: { lineCount: 7, chars: 9, dropped: 4 },
			level: 1,
			line: 'hello',
			next: { lineCount: 7, chars: 9, dropped: 5 }
		}
	]
};

const DIGEST: Table<ByteCase> = {
	first: [
		{ used: 0, bytes: 0, answer: { ok: true, nextUsed: 0 } },
		{ used: 0, bytes: 1, answer: { ok: true, nextUsed: 1 } }
	],
	under: [
		{ used: 0, bytes: 4_194_303, answer: { ok: true, nextUsed: 4_194_303 } },
		{ used: 12_582_912, bytes: 4_194_303, answer: { ok: true, nextUsed: 16_777_215 } }
	],
	at: [
		{ used: 0, bytes: 4_194_304, answer: { ok: true, nextUsed: 4_194_304 } },
		{ used: 12_582_912, bytes: 4_194_304, answer: { ok: true, nextUsed: 16_777_216 } },
		{ used: 16_777_215, bytes: 1, answer: { ok: true, nextUsed: 16_777_216 } },
		{ used: 16_777_216, bytes: 0, answer: { ok: true, nextUsed: 16_777_216 } }
	],
	past: [
		{ used: 0, bytes: 4_194_305, answer: { ok: false, reason: 'call_limit' } },
		{ used: 12_582_913, bytes: 4_194_304, answer: { ok: false, reason: 'session_limit' } },
		{ used: 16_777_216, bytes: 1, answer: { ok: false, reason: 'session_limit' } }
	],
	malformed: [
		{ used: 0, bytes: -1, answer: { ok: false, reason: 'invalid' } },
		{ used: 0, bytes: 1.5, answer: { ok: false, reason: 'invalid' } },
		{ used: -1, bytes: 1, answer: { ok: false, reason: 'invalid' } }
	]
};

const RANDOM: Table<RandomCase> = {
	first: [
		{ used: 0, bytes: 0, answer: { ok: true, nextUsed: 0 } },
		{ used: 0, bytes: 1, answer: { ok: true, nextUsed: 1 } }
	],
	under: [
		{ used: 0, bytes: 65_535, answer: { ok: true, nextUsed: 65_535 } },
		{ used: 983_040, bytes: 65_535, answer: { ok: true, nextUsed: 1_048_575 } }
	],
	at: [
		{ used: 0, bytes: 65_536, answer: { ok: true, nextUsed: 65_536 } },
		{ used: 983_040, bytes: 65_536, answer: { ok: true, nextUsed: 1_048_576 } },
		{ used: 1_048_576, bytes: 0, answer: { ok: true, nextUsed: 1_048_576 } }
	],
	past: [
		{ used: 0, bytes: 65_537, answer: { ok: false, reason: 'call_limit' } },
		{ used: 983_041, bytes: 65_536, answer: { ok: false, reason: 'session_limit' } },
		{ used: 1_048_576, bytes: 1, answer: { ok: false, reason: 'session_limit' } }
	],
	malformed: [
		{ used: 0, bytes: '8', answer: { ok: false, reason: 'call_limit' } },
		{ used: 0, bytes: -1, answer: { ok: false, reason: 'call_limit' } },
		{ used: 0, bytes: 1.5, answer: { ok: false, reason: 'call_limit' } },
		{ used: -1, bytes: 1, answer: { ok: false, reason: 'invalid' } }
	]
};

const DEPTH: Table<DepthCase> = {
	first: [{ depth: 0, answer: { ok: true, nextDepth: 1 } }],
	under: [{ depth: 62, answer: { ok: true, nextDepth: 63 } }],
	at: [{ depth: 63, answer: { ok: true, nextDepth: 64 } }],
	past: [{ depth: 64, answer: { ok: false, reason: 'depth_limit' } }],
	malformed: [
		{ depth: -1, answer: { ok: false, reason: 'depth_limit' } },
		{ depth: 0.5, answer: { ok: false, reason: 'depth_limit' } }
	]
};

const NODE: Table<NodeCase> = {
	first: [
		{
			held: { handles: 0, binaryBytes: 0 },
			bytes: 0,
			answer: { ok: true, next: { handles: 1, binaryBytes: 0 } }
		},
		{
			held: { handles: 0, binaryBytes: 0 },
			bytes: 7,
			answer: { ok: true, next: { handles: 1, binaryBytes: 7 } }
		}
	],
	under: [
		{
			held: { handles: 99_998, binaryBytes: 5 },
			bytes: 3,
			answer: { ok: true, next: { handles: 99_999, binaryBytes: 8 } }
		},
		{
			held: { handles: 2, binaryBytes: 268_435_450 },
			bytes: 5,
			answer: { ok: true, next: { handles: 3, binaryBytes: 268_435_455 } }
		}
	],
	at: [
		{
			held: { handles: 99_999, binaryBytes: 5 },
			bytes: 3,
			answer: { ok: true, next: { handles: 100_000, binaryBytes: 8 } }
		},
		{
			held: { handles: 2, binaryBytes: 268_435_450 },
			bytes: 6,
			answer: { ok: true, next: { handles: 3, binaryBytes: 268_435_456 } }
		},
		// with the bytes spent, a node that brings none still passes
		{
			held: { handles: 3, binaryBytes: 268_435_456 },
			bytes: 0,
			answer: { ok: true, next: { handles: 4, binaryBytes: 268_435_456 } }
		}
	],
	past: [
		{
			held: { handles: 100_000, binaryBytes: 5 },
			bytes: 0,
			answer: { ok: false, reason: 'handle_limit' }
		},
		{
			held: { handles: 2, binaryBytes: 268_435_450 },
			bytes: 7,
			answer: { ok: false, reason: 'binary_limit' }
		}
	],
	malformed: [
		{
			held: { handles: 0, binaryBytes: 0 },
			bytes: -1,
			answer: { ok: false, reason: 'invalid' }
		},
		{
			held: { handles: 0, binaryBytes: 0 },
			bytes: 1.5,
			answer: { ok: false, reason: 'invalid' }
		},
		{
			held: { handles: -1, binaryBytes: 0 },
			bytes: 1,
			answer: { ok: false, reason: 'invalid' }
		},
		{
			held: { handles: 0, binaryBytes: -1 },
			bytes: 1,
			answer: { ok: false, reason: 'invalid' }
		}
	]
};

const CPU_LIMIT = 3_000_000_000;
const CPU: Table<CpuCase> = {
	first: [
		{
			used: 0,
			measured: 0,
			timedOut: false,
			bill: { billedNanos: 0, nextUsedNanos: 0, exhausted: false }
		},
		{
			used: 0,
			measured: 1,
			timedOut: false,
			bill: { billedNanos: 1, nextUsedNanos: 1, exhausted: false }
		},
		// a run that waited out the watchdog pays for the whole budget, however little it measured
		{
			used: 0,
			measured: 0,
			timedOut: true,
			bill: { billedNanos: 3_000_000_000, nextUsedNanos: 3_000_000_000, exhausted: true }
		}
	],
	under: [
		{
			used: 1_000_000_000,
			measured: 1_999_999_999,
			timedOut: false,
			bill: { billedNanos: 1_999_999_999, nextUsedNanos: 2_999_999_999, exhausted: false }
		},
		{
			used: 1_000_000_000,
			measured: 1_999_999_999,
			timedOut: true,
			bill: { billedNanos: 2_000_000_000, nextUsedNanos: 3_000_000_000, exhausted: true }
		}
	],
	at: [
		{
			used: 1_000_000_000,
			measured: 2_000_000_000,
			timedOut: false,
			bill: { billedNanos: 2_000_000_000, nextUsedNanos: 3_000_000_000, exhausted: true }
		},
		{
			used: 1_000_000_000,
			measured: 2_000_000_000,
			timedOut: true,
			bill: { billedNanos: 2_000_000_000, nextUsedNanos: 3_000_000_000, exhausted: true }
		}
	],
	// what ran is billed in full, past the budget too
	past: [
		{
			used: 1_000_000_000,
			measured: 2_000_000_001,
			timedOut: false,
			bill: { billedNanos: 2_000_000_001, nextUsedNanos: 3_000_000_001, exhausted: true }
		},
		{
			used: 1_000_000_000,
			measured: 2_000_000_001,
			timedOut: true,
			bill: { billedNanos: 2_000_000_001, nextUsedNanos: 3_000_000_001, exhausted: true }
		},
		{
			used: 3_000_000_001,
			measured: 0,
			timedOut: true,
			bill: { billedNanos: 0, nextUsedNanos: 3_000_000_001, exhausted: true }
		}
	],
	// a clock that stepped back gives nothing back
	malformed: [
		{
			used: 5,
			measured: -1,
			timedOut: false,
			bill: { billedNanos: 0, nextUsedNanos: 5, exhausted: false }
		}
	]
};

const sameSaid = (a: ConsoleBudgetState, b: ConsoleBudgetState): boolean =>
	a.lineCount === b.lineCount && a.chars === b.chars && a.dropped === b.dropped;
const sameCharge = (a: ByteChargeOutcome, b: ByteChargeOutcome): boolean =>
	a.ok ? b.ok && a.nextUsed === b.nextUsed : !b.ok && a.reason === b.reason;

let place: Place = 'first';

export const standAt = (next: Place) => {
	place = next;
};

/** A line that fits is kept, its text and its level clipped from the end, and counted; any other is counted as dropped. */
export const consoleLinesAreKeptAndCounted = () =>
	CONSOLE[place].every(({ said, level, line, kept, next }) =>
		[admitConsoleLine(said, level, line, GUEST_CONSOLE), admitConsoleLine(said, level, line)].every(
			(outcome) =>
				sameSaid(outcome.next, next) &&
				(outcome.kind === 'keep'
					? kept !== undefined && outcome.line === kept.text && outcome.level === kept.as
					: kept === undefined)
		)
	);

/** A digest within both limits is allowed and its bytes counted; any other is refused for the limit it passes. */
export const digestBytesAreAllowedAndCounted = () =>
	DIGEST[place].every(({ used, bytes, answer }) =>
		sameCharge(
			chargeDigestBytes(
				used,
				bytes,
				GUEST_CRYPTO.maxDigestBytes,
				GUEST_CRYPTO.maxSessionDigestBytes
			),
			answer
		)
	);

/** Random bytes within both limits are given and counted; any other request is refused for the limit it passes. */
export const randomBytesAreAllowedAndCounted = () =>
	RANDOM[place].every(({ used, bytes, answer }) =>
		sameCharge(
			chargeRandomBytes(
				used,
				bytes,
				GUEST_CRYPTO.maxRandomCallBytes,
				GUEST_CRYPTO.maxSessionRandomBytes
			),
			answer
		)
	);

/** Lists nest 64 deep, each one level more than the one that holds it, and no deeper. */
export const nestingIsAllowedToItsLimit = () =>
	DEPTH[place].every(({ depth, answer }) => {
		const outcome = enterCrossingDepth(depth, MEMBRANE_CROSSING.maxDepth);
		return outcome.ok
			? answer.ok && outcome.nextDepth === answer.nextDepth
			: !answer.ok && outcome.reason === answer.reason;
	});

/** A node within both limits crosses and is counted, with its bytes; any other is refused for the limit it passes. */
export const crossingNodesAreAllowedAndCounted = () =>
	NODE[place].every(({ held, bytes, answer }) => {
		const outcome = chargeCrossingNode(held, bytes, MEMBRANE_CROSSING);
		return outcome.ok
			? answer.ok &&
					outcome.next.handles === answer.next.handles &&
					outcome.next.binaryBytes === answer.next.binaryBytes
			: !answer.ok && outcome.reason === answer.reason;
	});

/** A run is billed what it measured, one the watchdog stopped at least what was left, and the session ends at its limit. */
export const processorTimeIsBilledAsMeasured = () =>
	CPU[place].every(({ used, measured, timedOut, bill }) => {
		const billed = chargeSessionCpu(used, CPU_LIMIT, measured, timedOut);
		return (
			billed.billedNanos === bill.billedNanos &&
			billed.nextUsedNanos === bill.nextUsedNanos &&
			billed.exhausted === bill.exhausted
		);
	});
