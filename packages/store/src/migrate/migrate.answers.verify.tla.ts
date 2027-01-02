// Direct-import formal verification of production `migrate.kernel.ts` on the exact answer to each input: which file a
// refusal names and what it expected, which step a block is, what a lock that moved says, how a database got where it
// is, and which prefixes a release must prove. `migrate.verify.tla.ts` proves the walk; this one proves what each
// question answers, every field of it.
// Bounds: the tables below, read a row at a time.
import {
	STEP_CLASSES,
	classifyPhysicalState,
	parseMigrationBlocks,
	parseMigrationNumber,
	provedPrefixes,
	resolveAppliedPrefix,
	validateLockDigests,
	validateMigrationSequence,
	validateStepBlocks,
	type ChecksummedMigration,
	type SquashBaselineEntry
} from './migrate.kernel.ts';

type Row = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14;
type Case<I, O> = readonly [input: I, answer: O];

let row: Row = 0;

export function read(next: Row) {
	row = next;
}

const same = (a: unknown, b: unknown): boolean => {
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b;
	const left = Object.entries(a),
		right = new Map<string, unknown>(Object.entries(b));
	return (
		Array.isArray(a) === Array.isArray(b) &&
		left.length === right.size &&
		left.every(([key, value]) => right.has(key) && same(value, right.get(key)))
	);
};
/** Whether the table's row answers as written; a table with no such row has nothing to say. */
const answers = <I, O>(table: readonly Case<I, O>[], ask: (input: I) => O): boolean => {
	const one = table[row];
	return one === undefined || same(ask(one[0]), one[1]);
};

const NUMBERS: readonly Case<string, number | undefined>[] = [
	['0001_init.sql', 1],
	['0010_add_b2.sql', 10],
	['9999_last.sql', 9999],
	['0000_zero.sql', undefined],
	['1_init.sql', undefined],
	['00001_init.sql', undefined],
	['x0001_init.sql', undefined],
	['0001.sql', undefined],
	['0001_.sql', undefined],
	['0001_Init.sql', undefined],
	['0001_add-b.sql', undefined],
	['0001_init.sql.bak', undefined],
	['0001_init_sql', undefined],
	['a/0001_init.sql', undefined],
	['', undefined]
];
/** A file's number is its four digits, from 0001; any other name has none. */
export function aFileIsNumberedByItsFourDigits() {
	return answers(NUMBERS, parseMigrationNumber);
}

const [A1, B1, A2, A3, Z0] = [
	'0001_a.sql',
	'0001_b.sql',
	'0002_a.sql',
	'0003_a.sql',
	'0000_z.sql'
] as const;
const SEQUENCES: readonly Case<readonly string[], ReturnType<typeof validateMigrationSequence>>[] =
	[
		[[], { ok: true, ordered: [] }],
		[[A1], { ok: true, ordered: [A1] }],
		[[A1, A2, A3], { ok: true, ordered: [A1, A2, A3] }],
		[[A3, A2, A1], { ok: true, ordered: [A1, A2, A3] }],
		[[A2, A3, A1], { ok: true, ordered: [A1, A2, A3] }],
		[[A2], { ok: false, reason: 'gap_or_duplicate', name: A2, expected: 1 }],
		[[A3, A1], { ok: false, reason: 'gap_or_duplicate', name: A3, expected: 2 }],
		// of two files with one number, the later name is the one too many, in whatever order they were found
		[[A1, B1], { ok: false, reason: 'gap_or_duplicate', name: B1, expected: 2 }],
		[[B1, A1], { ok: false, reason: 'gap_or_duplicate', name: B1, expected: 2 }],
		[[A2, B1, A1], { ok: false, reason: 'gap_or_duplicate', name: B1, expected: 2 }],
		[[Z0], { ok: false, reason: 'invalid_name', name: Z0 }],
		[[A1, 'notes.md', Z0], { ok: false, reason: 'invalid_name', name: 'notes.md' }]
	];
/** A history is taken in its own order, and a refusal names the file that breaks it and the number that belongs there. */
export function aHistoryIsReadInOrderAndItsFaultNamed() {
	return answers(SEQUENCES, validateMigrationSequence);
}

const BLOCKS: readonly Case<string, ReturnType<typeof parseMigrationBlocks>>[] = [
	['select 1;', []],
	['-- step drop:t (destructive)', [{ id: 'drop:t', klass: 'destructive', accepted: false }]],
	[
		'-- step drop:t (destructive)\n-- accept: drop:t\ndrop table t;',
		[{ id: 'drop:t', klass: 'destructive', accepted: true }]
	],
	[
		'-- step drop:t (destructive)  \ndrop table t;\n-- accept: drop:t  ',
		[{ id: 'drop:t', klass: 'destructive', accepted: true }]
	],
	['-- step a (data)\n-- accept: b', [{ id: 'a', klass: 'data', accepted: false }]],
	// an acceptance counts only inside its own step: not before it, and not once the next has begun
	['-- accept: a\n-- step a (data)', [{ id: 'a', klass: 'data', accepted: false }]],
	[
		'-- step a (destructive)\n-- step b (additive)\n-- accept: a',
		[
			{ id: 'a', klass: 'destructive', accepted: false },
			{ id: 'b', klass: 'additive', accepted: false }
		]
	],
	[
		'-- step a (destructive)\n-- accept: a\n-- step b (destructive)\n-- accept: b\n-- step c (rename)',
		[
			{ id: 'a', klass: 'destructive', accepted: true },
			{ id: 'b', klass: 'destructive', accepted: true },
			{ id: 'c', klass: 'rename', accepted: false }
		]
	],
	// nothing but the line itself accepts: not one indented, one quoted in another, or one that says more
	[
		'-- step a (destructive)\n -- accept: a\n-- see -- accept: a\n-- accept: a b\n-- accept:a',
		[{ id: 'a', klass: 'destructive', accepted: false }]
	],
	['-- step a destructive\n-- step (data)\n -- step a (data)\n--step a (data)', []],
	['-- step a (data) later\n-- step a b (data)', []]
];
/** A step begins at its own marker line and is accepted only by a line naming it before the next begins. */
export function aStepIsReadFromItsMarkerToTheNext() {
	return answers(BLOCKS, parseMigrationBlocks);
}

const block = (id: string, klass: string, accepted = false) => ({ id, klass, accepted });
const CHECKS: readonly Case<
	readonly ReturnType<typeof block>[],
	ReturnType<typeof validateStepBlocks>
>[] = [
	[[], { ok: true }],
	[[block('a', 'additive')], { ok: true }],
	[[block('a', 'rename')], { ok: true }],
	[[block('a', 'backfill')], { ok: true }],
	[[block('a', 'validating')], { ok: true }],
	[[block('a', 'data')], { ok: true }],
	[[block('a', 'destructive', true)], { ok: true }],
	[[block('a', 'destructive')], { ok: false, reason: 'unaccepted_destructive', ids: ['a'] }],
	[
		[block('a', 'destructive'), block('b', 'destructive', true), block('c', 'destructive')],
		{ ok: false, reason: 'unaccepted_destructive', ids: ['a', 'c'] }
	],
	[[block('a', 'bogus', true)], { ok: false, reason: 'unknown_class', klass: 'bogus' }],
	[
		[block('a', 'destructive'), block('b', ''), block('c', 'bogus')],
		{ ok: false, reason: 'unknown_class', klass: '' }
	]
];
/** Every class a step may have passes, a destructive one only accepted; a refusal names each step still to accept. */
export function onlyAnUnacceptedDestructionIsRefusedAmongKnownSteps() {
	return (
		answers(CHECKS, validateStepBlocks) &&
		STEP_CLASSES.join() === 'additive,rename,backfill,validating,destructive,data'
	);
}

const file = (name: string, checksum: string): ChecksummedMigration => ({ name, checksum });
const [F1, F2, F3] = [file(A1, 'c1'), file(A2, 'c2'), file(A3, 'c3')];
const LOCKED = { lockSnapshot: 's', files: [F1, F2], lockFiles: { [A1]: 'c1', [A2]: 'c2' } };
const LOCKS: readonly Case<
	Parameters<typeof validateLockDigests>[0],
	ReturnType<typeof validateLockDigests>
>[] = [
	[{ ...LOCKED, snapshotHash: 's' }, { ok: true }],
	// a caller that holds no snapshot asks about the files alone
	[LOCKED, { ok: true }],
	[{ ...LOCKED, files: [], lockFiles: {} }, { ok: true }],
	[
		{ ...LOCKED, snapshotHash: 'other' },
		{ ok: false, reason: 'snapshot_changed' }
	],
	[
		{ ...LOCKED, files: [F1, file(A2, 'x')] },
		{ ok: false, reason: 'file_changed', name: A2 }
	],
	[
		{ ...LOCKED, files: [F1, F2, F3] },
		{ ok: false, reason: 'file_changed', name: A3 }
	],
	[
		{ ...LOCKED, files: [F1] },
		{ ok: false, reason: 'file_missing', name: A2 }
	],
	[
		{ ...LOCKED, files: [] },
		{ ok: false, reason: 'file_missing', name: A1 }
	]
];
/** A lock holds exactly when every digest in it is the file's and every file is in it; else the first that moved is named. */
export function aLockNamesWhatMoved() {
	return answers(LOCKS, validateLockDigests);
}

const squash = (name: string, replacesCount: number): SquashBaselineEntry => ({
	file: `000${replacesCount}_${name}.sql`,
	checksum: name,
	replacesCount
});
const ran = (entry: SquashBaselineEntry): ChecksummedMigration => file(entry.file, entry.checksum);
const [S1, S2, S3, T3] = [squash('s', 1), squash('s', 2), squash('s', 3), squash('t', 3)];
const ordered = [F1, F2, F3];
type Resolve = Parameters<typeof resolveAppliedPrefix>[0];
type Resolved = ReturnType<typeof resolveAppliedPrefix>;
const ACCEPTED: readonly Case<Resolve, Resolved>[] = [
	[
		{ ordered, baselines: [], applied: [] },
		{ ok: true, covered: 0, strategy: 'original', pendingNames: [A1, A2, A3] }
	],
	[
		{ ordered, baselines: [], applied: [F1] },
		{ ok: true, covered: 1, strategy: 'original', pendingNames: [A2, A3] }
	],
	[
		{ ordered, baselines: [], applied: [F3, F1, F2] },
		{ ok: true, covered: 3, strategy: 'original', pendingNames: [] }
	],
	// a database that ran the files stays on them after a squash; only one that ran a baseline, or nothing, is on it
	[
		{ ordered, baselines: [S2], applied: [F1, F2] },
		{ ok: true, covered: 2, strategy: 'original', pendingNames: [A3] }
	],
	[
		{ ordered, baselines: [S2], applied: [] },
		{ ok: true, covered: 0, strategy: 'squash', pendingNames: [S2.file, A3] }
	],
	[
		{ ordered, baselines: [S2], applied: [ran(S2)] },
		{ ok: true, covered: 2, strategy: 'squash', pendingNames: [A3] }
	],
	[
		{ ordered, baselines: [S1, S3], applied: [F2, ran(S1), F3] },
		{ ok: true, covered: 3, strategy: 'squash', pendingNames: [] }
	],
	[
		{ ordered, baselines: [S3, T3], applied: [ran(S3)] },
		{ ok: true, covered: 3, strategy: 'squash', pendingNames: [] }
	],
	[
		{ ordered: [], baselines: [], applied: [] },
		{ ok: true, covered: 0, strategy: 'original', pendingNames: [] }
	]
];
/** An accepted database is told how far it is, by which road, and what it still runs. */
export function anAcceptedDatabaseKnowsItsRoadAndItsRest() {
	return answers(ACCEPTED, resolveAppliedPrefix);
}

const REFUSED: readonly Case<Resolve, Resolved>[] = [
	[
		{ ordered, baselines: [S2, S1], applied: [] },
		{ ok: false, reason: 'baseline_order', name: S1.file }
	],
	[
		{ ordered, baselines: [squash('s', 0)], applied: [] },
		{ ok: false, reason: 'baseline_order', name: '0000_s.sql' }
	],
	[
		{ ordered: [F1, F2], baselines: [S3], applied: [] },
		{ ok: false, reason: 'baseline_order', name: S3.file }
	],
	[
		{ ordered, baselines: [S1, S2], applied: [ran(S1), ran(S2)] },
		{ ok: false, reason: 'multiple_baselines' }
	],
	[
		{ ordered, baselines: [], applied: [F1, file('0002_gone.sql', 'c2')] },
		{ ok: false, reason: 'applied_missing', name: '0002_gone.sql' }
	],
	[
		{ ordered, baselines: [], applied: [F1, file(A2, 'x')] },
		{ ok: false, reason: 'applied_checksum_mismatch', name: A2 }
	],
	[
		{ ordered, baselines: [S2], applied: [file(S2.file, 'x')] },
		{ ok: false, reason: 'applied_checksum_mismatch', name: S2.file }
	],
	[
		{ ordered, baselines: [], applied: [F1, F3] },
		{ ok: false, reason: 'prefix_mismatch', name: A3 }
	],
	[
		{ ordered, baselines: [S2], applied: [ran(S2), F2] },
		{ ok: false, reason: 'prefix_mismatch', name: A2 }
	],
	[
		{ ordered, baselines: [S3], applied: [F1] },
		{ ok: false, reason: 'retired', name: A2 }
	],
	[
		{ ordered, baselines: [S1, S3], applied: [ran(S1)] },
		{ ok: false, reason: 'retired', name: A2 }
	]
];
/** A database that may not go on is told why, by the file that stops it. */
export function aRefusedDatabaseIsToldWhichFileStopsIt() {
	return answers(REFUSED, resolveAppliedPrefix);
}

const PREFIXES: readonly Case<Parameters<typeof provedPrefixes>[0], readonly string[]>[] = [
	[{ ordered: [], baselines: [] }, ['']],
	[{ ordered: [A1, A2, A3], baselines: [] }, ['', A1, A2, A3]],
	[{ ordered: [A1, A2, A3], baselines: [S1] }, ['', A1, A2, A3, S1.file]],
	[{ ordered: [A1, A2, A3], baselines: [S2] }, ['', A2, A3, S2.file]],
	[{ ordered: [A1, A2, A3], baselines: [S1, S3] }, ['', A3, S3.file]],
	[{ ordered: [A1, A2, A3], baselines: [S3, T3] }, ['', A3, S3.file, T3.file]]
];
/** A release proves the prefixes a database can still be at, and none that only a retired file leads to. */
export function onlyPrefixesStillReachedAreProved() {
	return answers(PREFIXES, provedPrefixes);
}

const PHYSICAL: readonly Case<
	Parameters<typeof classifyPhysicalState>[0],
	ReturnType<typeof classifyPhysicalState>
>[] = [
	[{ covered: 2, total: 2 }, 'unchecked'],
	[{ expectedPhysical: 'p', covered: 2, total: 2 }, 'unchecked'],
	[{ actualPhysical: 'p', covered: 2, total: 2 }, 'unverified'],
	[{ actualPhysical: 'q', expectedPhysical: 'p', covered: 2, total: 2 }, 'drift'],
	[{ actualPhysical: 'q', expectedPhysical: 'p', covered: 1, total: 2 }, 'drift'],
	[{ actualPhysical: 'p', expectedPhysical: 'p', covered: 2, total: 2 }, 'current'],
	[{ actualPhysical: 'p', expectedPhysical: 'p', covered: 1, total: 2 }, 'prefix'],
	[{ actualPhysical: 'p', expectedPhysical: 'p', covered: 0, total: 0 }, 'current']
];
/** A schema nobody read, or nobody proved, is never called drift: that word is kept for one that differs. */
export function driftIsSaidOnlyOfASchemaThatDiffers() {
	return answers(PHYSICAL, classifyPhysicalState);
}
