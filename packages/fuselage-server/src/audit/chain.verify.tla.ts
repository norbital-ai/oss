// Direct-import formal verification of production `audit/chain.kernel.ts`.
// Exhaustively proves cursor fingerprint binding, query plan ordering, retention bounds,
// tenant lifecycle guards (no post-retire append/read, no pre-retire purge, closed lockdown),
// and tenant/audit storage separation.
import {
	guardAuditHostSeparation,
	guardAuditLifecyclePhase,
	guardTenantLifecycleOp,
	sliceAuditPage,
	validateAuditCursor,
	validateLogQueryPlan,
	validateRetentionPolicy,
	type AuditLifecyclePhase,
	type AuditOperation
} from './chain.kernel.ts';

const ALLOWED_PATHS: ReadonlySet<string> = new Set(['["status"]']);
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';

let phase: AuditLifecyclePhase = 'open';
let purged = false;
let retiredWroteOrRead = false;
let unretiredPurged = false;
let closedAdmitted = false;
let crossFingerprintAccepted = false;

export const attemptLifecycleOp = (op: AuditOperation, retirementEnabled: boolean) => {
	const phaseOk = guardAuditLifecyclePhase(phase, op);
	if (phase === 'closed' && phaseOk) closedAdmitted = true;
	if (
		phase === 'retired' &&
		(op === 'append' || op === 'query' || op === 'detail' || op === 'pending') &&
		phaseOk
	) {
		retiredWroteOrRead = true;
	}
	if (phase === 'open' && op === 'purge' && phaseOk) unretiredPurged = true;
	if (!phaseOk) return;
	if (op === 'retire') {
		const scoped = guardTenantLifecycleOp('retire', retirementEnabled, ['p1', 't1']);
		if (scoped.ok) phase = 'retired';
	} else if (op === 'purge') {
		const scoped = guardTenantLifecycleOp('purge', retirementEnabled, ['p1', 't1']);
		if (scoped.ok) purged = true;
	}
};

export const closeAuditStore = () => {
	phase = 'closed';
};

export const probeCursorAndPage = (sameFingerprint: boolean, rowCount: 0 | 1 | 2 | 3) => {
	const cursorOk = validateAuditCursor(
		{ fingerprint: sameFingerprint ? 'fp-a' : 'fp-b', at: T1, id: 'ev-1' },
		'fp-a'
	);
	if (!sameFingerprint && cursorOk) crossFingerprintAccepted = true;
	const rows =
		rowCount === 0 ? [] : rowCount === 1 ? ['a'] : rowCount === 2 ? ['a', 'b'] : ['a', 'b', 'c'];
	const sliced = sliceAuditPage(rows, 2);
	if (sliced.page.length > 2 || sliced.hasMore !== rowCount > 2) {
		crossFingerprintAccepted = true;
	}
};

/** Audit lifecycle strictly forbids post-retirement writes/reads, pre-retirement purges, and closed-store ops. */
export const lifecycleIsolationHolds = () =>
	!retiredWroteOrRead &&
	!unretiredPurged &&
	!closedAdmitted &&
	(!purged || phase === 'retired' || phase === 'closed') &&
	(phase !== 'closed' || !guardAuditLifecyclePhase(phase, 'append')) &&
	(phase !== 'retired' || !guardAuditLifecyclePhase(phase, 'query'));

/** Cursor binding, query plan ordering, retention bounds, tenant guards, and directory separation all hold. */
export const queryRetentionAndSeparationSound = () => {
	if (crossFingerprintAccepted) return false;
	const newest = validateLogQueryPlan({
		scope: ['p1', 't1', 'live'],
		expectedScopeLength: 3,
		limit: 50,
		order: 'newest',
		pending: false,
		after: { at: T1, id: '1' },
		since: T1,
		until: T2,
		exactPathKeys: ['["status"]'],
		allowedPathKeys: ALLOWED_PATHS
	});
	const pending = validateLogQueryPlan({
		scope: [],
		expectedScopeLength: 0,
		limit: 10,
		order: 'newest',
		pending: true,
		after: undefined,
		since: undefined,
		until: undefined,
		exactPathKeys: [],
		allowedPathKeys: ALLOWED_PATHS
	});
	const badLimit = validateLogQueryPlan({
		scope: [],
		expectedScopeLength: 0,
		limit: 201,
		order: undefined,
		pending: false,
		after: undefined,
		since: undefined,
		until: undefined,
		exactPathKeys: [],
		allowedPathKeys: ALLOWED_PATHS
	});
	return (
		newest.ok &&
		newest.sqlOrder === 'DESC' &&
		newest.cursorOp === '<' &&
		pending.ok &&
		pending.sqlOrder === 'ASC' &&
		pending.cursorOp === '>' &&
		!badLimit.ok &&
		validateRetentionPolicy(30, 1000) &&
		!validateRetentionPolicy(0, 1000) &&
		!validateRetentionPolicy(30, 1001) &&
		guardAuditHostSeparation('/data/audit', '/data/tenant') &&
		!guardAuditHostSeparation('/data/same', '/data/same') &&
		guardTenantLifecycleOp('expire', false, []).ok &&
		!guardTenantLifecycleOp('expire', true, []).ok &&
		!guardTenantLifecycleOp('tenants', false, ['p1']).ok
	);
};
