// Pure zero-dependency audit sequence ordering, retention/window pruning, and tenant lifecycle guard kernel.
// Directly imported by `audit/index.ts`, `audit/log/spec.ts`, `audit/log/statements.ts`, `host.ts`,
// and `audit/chain.verify.tla.ts`.

export type AuditCursor = Readonly<{
	readonly fingerprint: string;
	readonly at: string;
	readonly id: string;
}>;

export type LogQueryPlanInput = Readonly<{
	readonly scope: readonly string[];
	readonly expectedScopeLength: number;
	readonly limit: number;
	readonly order: 'newest' | 'oldest' | undefined;
	readonly pending: boolean;
	readonly after: Readonly<{ readonly at: string; readonly id: string }> | undefined;
	readonly since: string | undefined;
	readonly until: string | undefined;
	readonly exactPathKeys: readonly string[];
	readonly allowedPathKeys: ReadonlySet<string>;
}>;

export type LogQueryPlanResult =
	| Readonly<{ readonly ok: true; readonly sqlOrder: 'ASC' | 'DESC'; readonly cursorOp: '>' | '<' }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

export type TenantLifecycleOp = 'tenants' | 'is_retired' | 'retire' | 'purge' | 'expire';
export type AuditLifecyclePhase = 'open' | 'retired' | 'closed';
export type AuditOperation = 'append' | 'query' | 'detail' | 'pending' | 'retire' | 'purge';

const isFiniteInstant = (value: string): boolean => Number.isFinite(Date.parse(value));

/** Validates append-only audit log retention bounds: 1–3650 days and 1–1000 rows per expiry batch. */
export const validateRetentionPolicy = (days: number, batch: number): boolean =>
	Number.isInteger(days) &&
	days >= 1 &&
	days <= 3650 &&
	Number.isInteger(batch) &&
	batch >= 1 &&
	batch <= 1000;

/** Validates scope, limit, ordering, timestamps, cursor, and filter indexes for a log query and derives SQL direction. */
export const validateLogQueryPlan = (input: LogQueryPlanInput): LogQueryPlanResult => {
	if (input.scope.length !== input.expectedScopeLength || input.scope.some((value) => value === ''))
		return { ok: false, reason: 'scope does not match the declaration' };
	if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200)
		return { ok: false, reason: 'page limit must be 1–200' };
	if (input.order !== undefined && input.order !== 'newest' && input.order !== 'oldest')
		return { ok: false, reason: 'order must be newest or oldest' };
	if (
		(input.since !== undefined && !isFiniteInstant(input.since)) ||
		(input.until !== undefined && !isFiniteInstant(input.until)) ||
		(input.after !== undefined && !isFiniteInstant(input.after.at))
	)
		return { ok: false, reason: 'time filters and cursor positions must be finite timestamps' };
	if (input.after?.id === '') return { ok: false, reason: 'cursor id must be nonempty' };
	for (const key of input.exactPathKeys) {
		if (!input.allowedPathKeys.has(key))
			return { ok: false, reason: 'filter path has no declared log index' };
	}
	const ascending = input.pending || input.order === 'oldest';
	return { ok: true, sqlOrder: ascending ? 'ASC' : 'DESC', cursorOp: ascending ? '>' : '<' };
};

/** Verifies a continuation cursor belongs to the exact query/workspace fingerprint and carries a valid position. */
export const validateAuditCursor = (
	cursor: AuditCursor | undefined,
	expectedFingerprint: string
): boolean =>
	cursor !== undefined &&
	cursor.fingerprint === expectedFingerprint &&
	cursor.id !== '' &&
	isFiniteInstant(cursor.at);

/** Slices a `limit + 1` fetch into one bounded page and an exact continuation flag. */
export const sliceAuditPage = <T>(
	rows: readonly T[],
	limit: number
): Readonly<{ readonly page: readonly T[]; readonly hasMore: boolean }> => {
	const safeLimit = limit > 0 ? limit : 0;
	return {
		page: rows.slice(0, safeLimit),
		hasMore: rows.length > safeLimit
	};
};

/** Guards scoped tenant enumeration, retirement, purge, and expiry operations against policy misconfiguration. */
export const guardTenantLifecycleOp = (
	op: TenantLifecycleOp,
	retirementEnabled: boolean,
	scope: readonly string[]
): Readonly<{ readonly ok: true }> | Readonly<{ readonly ok: false; readonly reason: string }> => {
	switch (op) {
		case 'tenants':
			return retirementEnabled && scope.length === 1 && scope[0] !== ''
				? { ok: true }
				: { ok: false, reason: 'tenant enumeration needs a partitioned retirement policy' };
		case 'is_retired':
		case 'retire':
			return retirementEnabled && scope.length === 2 && scope.every((value) => value !== '')
				? { ok: true }
				: { ok: false, reason: 'retirement needs partition and tenant' };
		case 'purge':
			return retirementEnabled && scope.length === 2 && scope.every((value) => value !== '')
				? { ok: true }
				: { ok: false, reason: 'purge needs partition and retired tenant' };
		case 'expire':
			if (!retirementEnabled) return { ok: true };
			return scope.length === 1 && scope[0] !== ''
				? { ok: true }
				: { ok: false, reason: 'expiry needs a partition' };
	}
};

/** Enforces audit lifecycle phase transitions: closed rejects all ops, retired rejects appends/reads, open rejects purge. */
export const guardAuditLifecyclePhase = (
	phase: AuditLifecyclePhase,
	op: AuditOperation
): boolean => {
	switch (phase) {
		case 'closed':
			return false;
		case 'retired':
			return op === 'retire' || op === 'purge';
		case 'open':
			return op !== 'purge';
	}
};

/** Ensures the durable audit store directory never aliases the tenant PGlite database directory. */
export const guardAuditHostSeparation = (
	auditRealPath: string,
	tenantRealPath: string | undefined
): boolean =>
	auditRealPath !== '' && (tenantRealPath === undefined || auditRealPath !== tenantRealPath);
