// Direct-import formal verification of production `migrate.kernel.ts`.
// Proves strict contiguous 0001..N sequence enforcement, destructive `-- accept:` gating, fail-closed lock-digest
// validation and physical drift detection; and, over a history of up to three files a release squashes at any point and
// databases that follow it or stay behind:
// 1. A database that ran every file, or any baseline ever taken and the files after it, is accepted with nothing to run.
// 2. One at or past the newest baseline's cutoff is accepted; one short of it is refused, naming the first retired file
//    it lacks, with nothing to run.
// 3. An empty database runs the newest baseline, then the files after it.
// 4. What an accepted database still has to run makes every file's change once, in order, and names no retired file.
// 5. Every ledger an accepted database passes through ends at a prefix the release carries the definitions of.
// 6. A changed checksum, an unknown file, a gap or a second baseline is refused in every state.
import {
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

type SeqMode = 'valid2' | 'valid3' | 'gap' | 'bad_name' | 'dup';
type LockMode = 'clean' | 'snap_drift' | 'file_drift' | 'file_gone';
type PhysMode = 'unchecked' | 'unverified' | 'match' | 'drift';

const FILE1: ChecksummedMigration = { name: '0001_init.sql', checksum: 'c1' };
const FILE2: ChecksummedMigration = { name: '0002_alter.sql', checksum: 'c2' };
const FILE3: ChecksummedMigration = { name: '0003_drop.sql', checksum: 'c3' };
const FILES: readonly ChecksummedMigration[] = [FILE1, FILE2, FILE3];

/** The release's history: how many files it has, and where each baseline was taken, oldest first. */
let released = 1;
let cutoffs: readonly number[] = [];
/** One database's ledger, as `store_migration` holds it: empty until it first migrates, at whatever release that is. */
let ledger: readonly ChecksummedMigration[] = [];

let unacceptedDestructiveAdmitted = false;
let badSequenceAdmitted = false;
let tamperedLockAdmitted = false;
let driftClassifiedCurrent = false;

const history = () => FILES.slice(0, released);
/** Two baselines taken at one cutoff differ by name, as two squashes under different names do. */
const baselineAt = (at: number): SquashBaselineEntry => {
	const count = cutoffs[at] ?? 0;
	return { file: `000${count}_squash_${at}.sql`, checksum: `b${count}${at}`, replacesCount: count };
};
const baselines = () => cutoffs.map((_, at) => baselineAt(at));
const asApplied = (entry: SquashBaselineEntry): ChecksummedMigration => ({
	name: entry.file,
	checksum: entry.checksum
});
const resolve = (applied: readonly ChecksummedMigration[]) =>
	resolveAppliedPrefix({ ordered: history(), baselines: baselines(), applied });
/** The files whose change each name makes, in the order a database ran the names. */
const changes = (names: readonly string[]): readonly number[] =>
	names.flatMap((name) => {
		const squash = baselines().find((entry) => entry.file === name);
		return squash === undefined
			? [FILES.findIndex((file) => file.name === name) + 1]
			: FILES.slice(0, squash.replacesCount).map((_, i) => i + 1);
	});
const inOrderOnce = (made: readonly number[]) => made.every((file, i) => file === i + 1);
const namesOf = (applied: readonly ChecksummedMigration[]) => applied.map((entry) => entry.name);
/** The probes of steps, sequences and locks read no history: the first state asks them all. */
const atStart = () => released === 1 && cutoffs.length === 0 && ledger.length === 0;

export function checkStepBlocks(
	isDestructive: boolean,
	isAccepted: boolean,
	isClassValid: boolean
) {
	if (!atStart()) return;
	const klass = !isClassValid ? 'bogus' : isDestructive ? 'destructive' : 'additive';
	const sql = isAccepted
		? `-- step s1 (${klass})\n-- accept: s1\nselect 1;`
		: `-- step s1 (${klass})\n-- accept: other\nselect 1;`;
	const blocks = parseMigrationBlocks(sql);
	const res = validateStepBlocks(blocks);
	if (res.ok && (!isClassValid || (isDestructive && !isAccepted))) {
		unacceptedDestructiveAdmitted = true;
	}
	if (!res.ok && isClassValid && (!isDestructive || isAccepted)) {
		unacceptedDestructiveAdmitted = true;
	}
}

export function checkSequence(mode: SeqMode) {
	if (!atStart()) return;
	const names: readonly string[] =
		mode === 'valid2'
			? ['0002_alter.sql', '0001_init.sql']
			: mode === 'valid3'
				? ['0003_drop.sql', '0001_init.sql', '0002_alter.sql']
				: mode === 'gap'
					? ['0001_init.sql', '0003_drop.sql']
					: mode === 'dup'
						? ['0001_init.sql', '0001_other.sql']
						: ['0000_zero.sql'];
	const res = validateMigrationSequence(names);
	if (res.ok) {
		if (mode === 'gap' || mode === 'bad_name' || mode === 'dup') {
			badSequenceAdmitted = true;
		}
		for (let i = 0; i < res.ordered.length; i++) {
			const name = res.ordered[i];
			if (name === undefined || parseMigrationNumber(name) !== i + 1) {
				badSequenceAdmitted = true;
			}
		}
	} else if (mode === 'valid2' || mode === 'valid3') {
		badSequenceAdmitted = true;
	}
}

export function checkLock(mode: LockMode) {
	if (!atStart()) return;
	const lockFiles: Record<string, string> =
		mode === 'file_drift'
			? { '0001_init.sql': 'c1', '0002_alter.sql': 'WRONG', '0003_drop.sql': 'c3' }
			: mode === 'file_gone'
				? {
						'0001_init.sql': 'c1',
						'0002_alter.sql': 'c2',
						'0003_drop.sql': 'c3',
						'0004_gone.sql': 'c4'
					}
				: { '0001_init.sql': 'c1', '0002_alter.sql': 'c2', '0003_drop.sql': 'c3' };
	const res = validateLockDigests({
		snapshotHash: mode === 'snap_drift' ? 'snap_new' : 'snap_ok',
		lockSnapshot: 'snap_ok',
		files: [FILE1, FILE2, FILE3],
		lockFiles
	});
	if (res.ok !== (mode === 'clean')) {
		tamperedLockAdmitted = true;
	}
}

/** The release gains its next file. */
export function publish() {
	if (released < FILES.length) released += 1;
}

/** The release squashes its whole history: at most twice, both at one cutoff included. */
export function squash() {
	if (cutoffs.length < 2) cutoffs = [...cutoffs, released];
}

/** The database runs the next file the release has for it, if the release accepts it. */
export function migrate() {
	const plan = resolve(ledger);
	if (!plan.ok) return;
	const next = plan.pendingNames[0];
	if (next === undefined) return;
	const entry = [...history(), ...baselines().map(asApplied)].find((file) => file.name === next);
	if (entry !== undefined) ledger = [...ledger, entry];
}

export function checkPhysical(mode: PhysMode) {
	const plan = resolve(ledger);
	const covered = plan.ok ? plan.covered : 0;
	const status = classifyPhysicalState({
		actualPhysical: mode === 'unchecked' ? undefined : mode === 'drift' ? 'p_bad' : 'p_ok',
		expectedPhysical: mode === 'unverified' ? undefined : 'p_ok',
		covered,
		total: released
	});
	if (mode === 'drift' && status !== 'drift') {
		driftClassifiedCurrent = true;
	}
	if (mode === 'match' && status !== (covered === released ? 'current' : 'prefix')) {
		driftClassifiedCurrent = true;
	}
}

export function destructiveAcceptanceEnforced() {
	return !unacceptedDestructiveAdmitted;
}

export function sequenceStrictContiguousFromOne() {
	return !badSequenceAdmitted;
}

export function lockTamperAlwaysRejected() {
	return !tamperedLockAdmitted;
}

export function physicalDriftNeverMarkedHealthy() {
	return !driftClassifiedCurrent;
}

export function everyWholeHistoryIsAcceptedWithNothingToRun() {
	const whole = [
		history(),
		...baselines().map((entry) => [asApplied(entry), ...history().slice(entry.replacesCount)])
	];
	return whole.every((applied) => {
		const plan = resolve(applied);
		return plan.ok && plan.covered === released && plan.pendingNames.length === 0;
	});
}

export function acceptedExactlyWhenNoRetiredFileIsMissing() {
	const cutoff = cutoffs.at(-1) ?? 0;
	const covered = changes(namesOf(ledger)).length;
	const plan = resolve(ledger);
	if (ledger.length === 0 || covered >= cutoff) return plan.ok && plan.covered === covered;
	return !plan.ok && plan.reason === 'retired' && plan.name === FILES[covered]?.name;
}

export function emptyDatabaseRunsTheNewestBaselineThenTheRest() {
	const plan = resolve([]);
	const newest = baselines().at(-1);
	const first = newest === undefined ? [] : [newest.file];
	const expected = [...first, ...namesOf(history().slice(newest?.replacesCount ?? 0))];
	return (
		plan.ok &&
		plan.pendingNames.length === expected.length &&
		plan.pendingNames.every((name, i) => name === expected[i])
	);
}

export function whatIsLeftMakesEveryChangeOnceAndRunsNoRetiredFile() {
	const plan = resolve(ledger);
	if (!plan.ok) return true;
	const made = changes([...namesOf(ledger), ...plan.pendingNames]);
	const cutoff = cutoffs.at(-1) ?? 0;
	const live = [...namesOf(history().slice(cutoff)), baselines().at(-1)?.file];
	return (
		made.length === released &&
		inOrderOnce(made) &&
		plan.pendingNames.every((name) => live.includes(name))
	);
}

export function everyAcceptedLedgerEndsAtAProvedPrefix() {
	const plan = resolve(ledger);
	if (!plan.ok) return true;
	const proved = provedPrefixes({ ordered: namesOf(history()), baselines: baselines() });
	return (
		new Set(proved).size === proved.length &&
		[ledger.at(-1)?.name ?? '', ...plan.pendingNames].every((name) => proved.includes(name))
	);
}

export function tamperedLedgerAlwaysRefused() {
	const changed = ledger.map((_, at) =>
		ledger.map((entry, i) => (i === at ? { ...entry, checksum: 'other' } : entry))
	);
	const unknown = [[...ledger, { name: '0009_unknown.sql', checksum: 'c9' }]];
	const gapped = released < 2 ? [] : [history().slice(1)];
	const twice = cutoffs.length < 2 ? [] : [baselines().slice(0, 2).map(asApplied)];
	return [...changed, ...unknown, ...gapped, ...twice].every((applied) => !resolve(applied).ok);
}

export function baselinesOutOfOrderAreRefused() {
	const reversed = baselines().toReversed();
	const falls = reversed.some(
		(entry, i) => entry.replacesCount < (reversed[i - 1]?.replacesCount ?? 1)
	);
	const plan = resolveAppliedPrefix({ ordered: history(), baselines: reversed, applied: [] });
	return plan.ok === !falls;
}
