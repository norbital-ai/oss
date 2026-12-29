// Direct-import formal verification of production `migrate.kernel.ts`.
// Proves strict contiguous 0001..N sequence enforcement, destructive `-- accept:` gating, fail-closed lock-digest
// validation, squash-baseline-only-on-empty-ledger prefix progression, and physical drift detection.
import {
	classifyPhysicalState,
	parseMigrationBlocks,
	parseMigrationNumber,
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
type LedgerState = 'empty' | 'p1' | 'p12' | 'p123' | 'base2' | 'base2_3';

const FILE1: ChecksummedMigration = { name: '0001_init.sql', checksum: 'c1' };
const FILE2: ChecksummedMigration = { name: '0002_alter.sql', checksum: 'c2' };
const FILE3: ChecksummedMigration = { name: '0003_drop.sql', checksum: 'c3' };
const BASE2: SquashBaselineEntry = { file: '0002_base.sql', checksum: 'b2', replacesCount: 2 };

let squashEnabled = true;
let ledger: LedgerState = 'empty';
let coveredCount = 0;

let unacceptedDestructiveAdmitted = false;
let badSequenceAdmitted = false;
let tamperedLockAdmitted = false;
let partialUsedSquash = false;
let tamperedAppliedAdmitted = false;
let dualBaselineAdmitted = false;
let driftClassifiedCurrent = false;

const appliedOf = (state: LedgerState): readonly ChecksummedMigration[] => {
	switch (state) {
		case 'empty':
			return [];
		case 'p1':
			return [FILE1];
		case 'p12':
			return [FILE1, FILE2];
		case 'p123':
			return [FILE1, FILE2, FILE3];
		case 'base2':
			return [{ name: BASE2.file, checksum: BASE2.checksum }];
		case 'base2_3':
			return [{ name: BASE2.file, checksum: BASE2.checksum }, FILE3];
	}
};

export function checkStepBlocks(
	isDestructive: boolean,
	isAccepted: boolean,
	isClassValid: boolean
) {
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

export function toggleSquash() {
	squashEnabled = !squashEnabled;
}

export function applyNextStep() {
	const baselines = squashEnabled ? [BASE2] : [];
	const applied = appliedOf(ledger);
	const plan = resolveAppliedPrefix({
		ordered: [FILE1, FILE2, FILE3],
		baselines,
		applied
	});
	if (!plan.ok) return;
	if (ledger === 'p1' && plan.strategy === 'squash') {
		partialUsedSquash = true;
	}
	if (plan.covered < coveredCount) {
		tamperedAppliedAdmitted = true;
	}
	coveredCount = plan.covered;
	const next = plan.pendingNames[0];
	if (next === undefined) return;
	if (next === BASE2.file && ledger === 'empty') {
		ledger = 'base2';
		coveredCount = 2;
	} else if (next === FILE1.name && ledger === 'empty') {
		ledger = 'p1';
		coveredCount = 1;
	} else if (next === FILE2.name && ledger === 'p1') {
		ledger = 'p12';
		coveredCount = 2;
	} else if (next === FILE3.name && ledger === 'p12') {
		ledger = 'p123';
		coveredCount = 3;
	} else if (next === FILE3.name && ledger === 'base2') {
		ledger = 'base2_3';
		coveredCount = 3;
	}
}

export function probeTamperedLedger(kind: 'bad_checksum' | 'gap_applied' | 'dual_base') {
	const baselines = [BASE2, { file: '0001_base.sql', checksum: 'b1', replacesCount: 1 }];
	const applied: readonly ChecksummedMigration[] =
		kind === 'bad_checksum'
			? [{ name: FILE1.name, checksum: 'TAMPERED' }]
			: kind === 'gap_applied'
				? [FILE2]
				: [
						{ name: '0001_base.sql', checksum: 'b1' },
						{ name: BASE2.file, checksum: BASE2.checksum }
					];
	const res = resolveAppliedPrefix({
		ordered: [FILE1, FILE2, FILE3],
		baselines,
		applied
	});
	if (res.ok) {
		if (kind === 'dual_base') dualBaselineAdmitted = true;
		else tamperedAppliedAdmitted = true;
	}
}

export function checkPhysical(mode: PhysMode) {
	const status = classifyPhysicalState({
		actualPhysical: mode === 'unchecked' ? undefined : mode === 'drift' ? 'p_bad' : 'p_ok',
		expectedPhysical: mode === 'unverified' ? undefined : 'p_ok',
		covered: coveredCount,
		total: 3
	});
	if (mode === 'drift' && status !== 'drift') {
		driftClassifiedCurrent = true;
	}
	if (mode === 'match' && status !== (coveredCount === 3 ? 'current' : 'prefix')) {
		driftClassifiedCurrent = true;
	}
}

export function destructiveAcceptanceEnforced() {
	return !unacceptedDestructiveAdmitted && coveredCount >= 0;
}

export function sequenceStrictContiguousFromOne() {
	return !badSequenceAdmitted && coveredCount <= 3;
}

export function lockTamperAlwaysRejected() {
	return !tamperedLockAdmitted && (squashEnabled || !squashEnabled);
}

export function appliedPrefixAndSquashSoundness() {
	return (
		!partialUsedSquash &&
		!tamperedAppliedAdmitted &&
		!dualBaselineAdmitted &&
		(ledger === 'empty' ? coveredCount === 0 : coveredCount >= 1)
	);
}

export function physicalDriftNeverMarkedHealthy() {
	return !driftClassifiedCurrent && coveredCount <= 3;
}
