// Direct-import formal verification of production `commit-lock.kernel.ts`.
// Exhaustively verifies `planCommitLock` across all combinations of base table locks,
// advisory locks, and read-guard fingerprint / inconsistency states: sorted deduplicated
// `SHARE ROW EXCLUSIVE` escalation on guarded or table-locked commits, advisory preservation,
// and zero spurious table locks on unfingerprinted write-only batches.
import { planCommitLock, type ReadGuardSummary } from './commit-lock.kernel.ts';

type BaseTablesMode = 'none' | 'single' | 'unsorted_dup';
type AdvisoryMode = 'none' | 'empty' | 'present';
type GuardsMode = 'none' | 'unfingerprinted' | 'fingerprinted' | 'inconsistent' | 'empty_tables';

let baseTablesMode: BaseTablesMode = 'none';
let advisoryMode: AdvisoryMode = 'none';
let guardsMode: GuardsMode = 'none';

const currentBaseLock = () => {
	const tables =
		baseTablesMode === 'none'
			? undefined
			: baseTablesMode === 'single'
				? ['orders']
				: ['orders', 'customers', 'orders'];
	const advisory =
		advisoryMode === 'none' ? undefined : advisoryMode === 'empty' ? [] : ['sys_user.admins'];
	if (tables === undefined && advisory === undefined) return undefined;
	return {
		...(tables === undefined ? {} : { tables }),
		...(advisory === undefined ? {} : { advisory })
	};
};

const currentGuards = (): ReadGuardSummary | undefined => {
	switch (guardsMode) {
		case 'none':
			return undefined;
		case 'unfingerprinted':
			return { tables: ['orders', 'customers'], fingerprintCount: 0 };
		case 'fingerprinted':
			return { tables: ['orders', 'customers'], fingerprintCount: 1 };
		case 'inconsistent':
			return { tables: ['orders', 'customers'], fingerprintCount: 0, inconsistent: true };
		case 'empty_tables':
			return { tables: [], fingerprintCount: 1 };
	}
};

export const setBaseTables = (next: BaseTablesMode) => {
	baseTablesMode = next;
};

export const setAdvisory = (next: AdvisoryMode) => {
	advisoryMode = next;
};

export const setGuards = (next: GuardsMode) => {
	guardsMode = next;
};

/** Every planned table list is strictly sorted, deduplicated, and paired with `SHARE ROW EXCLUSIVE`. */
export const lockTablesSortedAndUnique = () => {
	const plan = planCommitLock(currentBaseLock(), currentGuards());
	if (plan?.tables === undefined) return plan?.mode === undefined;
	if (plan.mode !== 'SHARE ROW EXCLUSIVE' || plan.tables.length === 0) return false;
	for (let i = 1; i < plan.tables.length; i += 1) {
		const prev = plan.tables[i - 1];
		const curr = plan.tables[i];
		if (prev === undefined || curr === undefined || !(prev < curr)) return false;
	}
	return true;
};

/** Fingerprinted or inconsistent read guards and base table locks always escalate to `SHARE ROW EXCLUSIVE` over every required table. */
export const readGuardLockEscalation = () => {
	const plan = planCommitLock(currentBaseLock(), currentGuards());
	const guardsActive = guardsMode === 'fingerprinted' || guardsMode === 'inconsistent';
	const hasTables = baseTablesMode !== 'none' || guardsActive;
	if (!hasTables) return plan?.tables === undefined && plan?.mode === undefined;
	if (plan === undefined || plan.mode !== 'SHARE ROW EXCLUSIVE' || plan.tables === undefined) {
		return false;
	}
	if (guardsActive || baseTablesMode === 'unsorted_dup') {
		return (
			plan.tables.length === 2 && plan.tables[0] === 'customers' && plan.tables[1] === 'orders'
		);
	}
	return plan.tables.length === 1 && plan.tables[0] === 'orders';
};

/** Non-empty advisory locks are always preserved, and unguarded empty batches emit no lock plan. */
export const advisoryLockPreservation = () => {
	const plan = planCommitLock(currentBaseLock(), currentGuards());
	const guardsActive = guardsMode === 'fingerprinted' || guardsMode === 'inconsistent';
	const hasTables = baseTablesMode !== 'none' || guardsActive;
	if (advisoryMode === 'present') {
		return (
			plan !== undefined &&
			plan.advisory !== undefined &&
			plan.advisory.length === 1 &&
			plan.advisory[0] === 'sys_user.admins'
		);
	}
	if (!hasTables) return plan === undefined;
	if (advisoryMode === 'empty') {
		return plan !== undefined && plan.advisory !== undefined && plan.advisory.length === 0;
	}
	return plan !== undefined && plan.advisory === undefined;
};
