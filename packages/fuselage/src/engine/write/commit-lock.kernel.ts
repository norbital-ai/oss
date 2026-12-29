// Pure zero-dependency write commit lock planning kernel.
// Directly imported by `commit.ts` and `commit-lock.verify.tla.ts`.

export type TableLockPlan = Readonly<{
	readonly tables?: readonly string[];
	readonly advisory?: readonly string[];
	readonly mode?: 'SHARE ROW EXCLUSIVE';
}>;

export type ReadGuardSummary = Readonly<{
	readonly tables: readonly string[];
	readonly fingerprintCount: number;
	readonly inconsistent?: boolean;
}>;

/**
 * Computes the exact PostgreSQL transaction lock specification for a commit batch (`executeCommit`):
 * - Any table participating in read fingerprints or declared `baseLock.tables` gets sorted, deduplicated
 *   `SHARE ROW EXCLUSIVE` (preventing phantom/point-read races against concurrent writers).
 * - Unfingerprinted write-only batches keep advisory locks alone (or no table lock).
 */
export const planCommitLock = (
	baseLock:
		| Readonly<{
				readonly tables?: readonly string[] | undefined;
				readonly advisory?: readonly string[] | undefined;
		  }>
		| undefined,
	guards: ReadGuardSummary | undefined
): TableLockPlan | undefined => {
	const guarded =
		guards !== undefined && (guards.fingerprintCount > 0 || guards.inconsistent === true);
	const tables = [
		...new Set([...(baseLock?.tables ?? []), ...(guarded ? guards.tables : [])])
	].sort();
	if (tables.length > 0) {
		return {
			...(baseLock?.advisory === undefined ? {} : { advisory: baseLock.advisory }),
			tables,
			mode: 'SHARE ROW EXCLUSIVE'
		};
	}
	if (baseLock?.advisory !== undefined && baseLock.advisory.length > 0) {
		return { advisory: baseLock.advisory };
	}
	return undefined;
};
