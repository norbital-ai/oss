// Direct-import formal verification of production `audit/chain.kernel.ts`: each rule as a table of inputs and answers.
// The tables are written from the audit log's own limits (retention, page size, scope, lifecycle), with every limit, the
// value one past it, and what must be accepted beside what must be refused. A refused plan has one fault only, so the
// check that looks for that fault cannot be dropped.
import {
	guardAuditHostSeparation,
	guardAuditLifecyclePhase,
	guardTenantLifecycleOp,
	sliceAuditPage,
	validateAuditCursor,
	validateLogQueryPlan,
	validateRetentionPolicy,
	type AuditCursor,
	type AuditLifecyclePhase,
	type AuditOperation,
	type LogQueryPlanInput,
	type TenantLifecycleOp
} from './chain.kernel.ts';

type Rule =
	| 'none'
	| 'retention'
	| 'plan'
	| 'cursor'
	| 'page'
	| 'tenant_operation'
	| 'lifecycle'
	| 'separation';

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
// ISO text with an impossible month, day or hour. ECMAScript fixes the answer for these (`NaN`), but the checker stops on any
// date it cannot read itself, so the rule is stated here; every other text goes to the checker's own reader.
const NOT_A_TIME: readonly string[] = [
	'2026-13-01T00:00:00.000Z',
	'2026-01-32T00:00:00.000Z',
	'2026-01-01T25:00:00.000Z'
];
const readTime = Date.parse;
Date.parse = (text) => (NOT_A_TIME.includes(text) ? Number.NaN : readTime(text));

const RETENTION: readonly (readonly [days: number, batch: number, accepted: boolean])[] = [
	[1, 1, true],
	[3650, 1000, true],
	[1, 1000, true],
	[3650, 1, true],
	[30, 500, true],
	[0, 500, false],
	[-1, 500, false],
	[3651, 500, false],
	[1.5, 500, false],
	[Number.NaN, 500, false],
	[Number.POSITIVE_INFINITY, 500, false],
	[30, 0, false],
	[30, -1, false],
	[30, 1001, false],
	[30, 1.5, false],
	[30, Number.NaN, false]
];

const PLAN: LogQueryPlanInput = {
	scope: ['p1', 't1'],
	expectedScopeLength: 2,
	limit: 50,
	order: undefined,
	pending: false,
	after: undefined,
	since: undefined,
	until: undefined,
	exactPathKeys: [],
	allowedPathKeys: new Set(['["status"]', '["actor","id"]'])
};
/** Newest first reads down from the cursor; oldest first, and anything pending, reads up from it. */
const ACCEPTED_PLANS: readonly (readonly [plan: LogQueryPlanInput, order: 'ASC' | 'DESC'])[] = [
	[PLAN, 'DESC'],
	[{ ...PLAN, order: 'newest' }, 'DESC'],
	[{ ...PLAN, order: 'oldest' }, 'ASC'],
	[{ ...PLAN, pending: true }, 'ASC'],
	[{ ...PLAN, pending: true, order: 'newest' }, 'ASC'],
	[{ ...PLAN, pending: true, order: 'oldest' }, 'ASC'],
	[{ ...PLAN, scope: [], expectedScopeLength: 0 }, 'DESC'],
	[{ ...PLAN, limit: 1 }, 'DESC'],
	[{ ...PLAN, limit: 200 }, 'DESC'],
	[{ ...PLAN, since: T1 }, 'DESC'],
	[{ ...PLAN, until: T2 }, 'DESC'],
	[{ ...PLAN, since: T1, until: T2, after: { at: T1, id: 'ev-1' } }, 'DESC'],
	[{ ...PLAN, exactPathKeys: ['["status"]'] }, 'DESC'],
	[{ ...PLAN, exactPathKeys: ['["status"]', '["actor","id"]'] }, 'DESC']
];
const REFUSED_PLANS: readonly LogQueryPlanInput[] = [
	{ ...PLAN, scope: [] },
	{ ...PLAN, scope: ['p1'] },
	{ ...PLAN, scope: ['p1', 't1', 'live'] },
	{ ...PLAN, scope: ['', 't1'] },
	{ ...PLAN, scope: ['p1', ''] },
	{ ...PLAN, limit: 0 },
	{ ...PLAN, limit: -1 },
	{ ...PLAN, limit: 201 },
	{ ...PLAN, limit: 1.5 },
	{ ...PLAN, limit: Number.NaN },
	...NOT_A_TIME.flatMap((time): readonly LogQueryPlanInput[] => [
		{ ...PLAN, since: time },
		{ ...PLAN, since: time, until: T2 },
		{ ...PLAN, until: time },
		{ ...PLAN, since: T1, until: time },
		{ ...PLAN, after: { at: time, id: 'ev-1' } }
	]),
	{ ...PLAN, after: { at: T1, id: '' } },
	{ ...PLAN, exactPathKeys: ['["action"]'] },
	{ ...PLAN, exactPathKeys: ['["status"]', '["action"]'] },
	{ ...PLAN, exactPathKeys: ['["status"]'], allowedPathKeys: new Set() }
];

const CURSOR: AuditCursor = { fingerprint: 'fp-a', at: T1, id: 'ev-1' };
const FOREIGN_CURSORS: readonly (AuditCursor | undefined)[] = [
	undefined,
	{ ...CURSOR, fingerprint: 'fp-b' },
	{ ...CURSOR, fingerprint: '' },
	{ ...CURSOR, id: '' },
	...NOT_A_TIME.map((time) => ({ ...CURSOR, at: time }))
];

/** A read takes one row more than the page, which says only that another page follows. */
const PAGES: readonly (readonly [
	rows: readonly string[],
	limit: number,
	page: readonly string[],
	hasMore: boolean
])[] = [
	[[], 1, [], false],
	[['a'], 1, ['a'], false],
	[['a', 'b'], 1, ['a'], true],
	[['a'], 2, ['a'], false],
	[['a', 'b'], 2, ['a', 'b'], false],
	[['a', 'b', 'c'], 2, ['a', 'b'], true]
];

const SCOPES: readonly (readonly string[])[] = [
	[],
	['p1'],
	[''],
	['p1', 't1'],
	['', 't1'],
	['p1', ''],
	['', ''],
	['p1', 't1', 'live']
];
/** The one scope each operation takes: a partition, or a partition and a tenant. */
const TENANT_SCOPE: Readonly<Record<TenantLifecycleOp, readonly string[]>> = {
	tenants: ['p1'],
	expire: ['p1'],
	is_retired: ['p1', 't1'],
	retire: ['p1', 't1'],
	purge: ['p1', 't1']
};
const TENANT_OPS: readonly TenantLifecycleOp[] = [
	'tenants',
	'is_retired',
	'retire',
	'purge',
	'expire'
];

const OPERATIONS: readonly AuditOperation[] = [
	'append',
	'query',
	'detail',
	'pending',
	'retire',
	'purge'
];
/** A live log takes all but a purge, a retired one is only retired again or purged, a closed one takes nothing. */
const PERMITTED: Readonly<Record<AuditLifecyclePhase, readonly AuditOperation[]>> = {
	open: ['append', 'query', 'detail', 'pending', 'retire'],
	retired: ['retire', 'purge'],
	closed: []
};

const DIRECTORIES: readonly (readonly [
	audit: string,
	tenant: string | undefined,
	accepted: boolean
])[] = [
	['/data/audit', '/data/tenant', true],
	// a host whose tenant database is not on disk
	['/data/audit', undefined, true],
	['/data/same', '/data/same', false],
	['', '/data/tenant', false],
	['', undefined, false],
	['', '', false]
];

let rule: Rule = 'none';
let phase: AuditLifecyclePhase = 'open';
let retirement = false;

const sameTexts = (a: readonly string[], b: readonly string[]): boolean =>
	a.length === b.length && a.every((text, at) => text === b[at]);

const saysWhy = (
	answer: Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>
): boolean => !answer.ok && answer.reason.length > 0;

export const readRule = (next: Exclude<Rule, 'none' | 'lifecycle' | 'tenant_operation'>) => {
	rule = next;
};

export const readLifecycle = (next: AuditLifecyclePhase) => {
	rule = 'lifecycle';
	phase = next;
};

export const readTenantOperations = (next: boolean) => {
	rule = 'tenant_operation';
	retirement = next;
};

/** Rows are kept 1 to 3650 whole days and expire 1 to 1000 at a time. */
export const retentionHoldsItsLimits = () =>
	rule !== 'retention' ||
	RETENTION.every(([days, batch, accepted]) => validateRetentionPolicy(days, batch) === accepted);

/** A sound query is planned, in the order asked for and reading on from the cursor in that order. */
export const soundPlansAreAcceptedInOrder = () =>
	rule !== 'plan' ||
	ACCEPTED_PLANS.every(([plan, order]) => {
		const answer = validateLogQueryPlan(plan);
		return (
			answer.ok && answer.sqlOrder === order && answer.cursorOp === (order === 'ASC' ? '>' : '<')
		);
	});

/** One fault in the scope, the page size, a time, the cursor or a filter refuses the whole query and says why. */
export const everyFaultyPlanIsRefused = () =>
	rule !== 'plan' || REFUSED_PLANS.every((plan) => saysWhy(validateLogQueryPlan(plan)));

/** A cursor goes on only with the query that made it. */
export const aCursorBelongsToItsQuery = () =>
	rule !== 'cursor' ||
	(validateAuditCursor(CURSOR, 'fp-a') &&
		FOREIGN_CURSORS.every((cursor) => !validateAuditCursor(cursor, 'fp-a')));

/** A page is the first rows in their order, and says whether more follow. */
export const aPageIsTheFirstRowsInOrder = () =>
	rule !== 'page' ||
	PAGES.every(([rows, limit, page, hasMore]) => {
		const cut = sliceAuditPage(rows, limit);
		return sameTexts(cut.page, page) && cut.hasMore === hasMore;
	});

/** An operation on tenants needs retirement and its exact scope; without retirement only the whole log expires. */
export const tenantOperationsNeedTheirExactScope = () =>
	rule !== 'tenant_operation' ||
	TENANT_OPS.every((op) =>
		SCOPES.every((scope) => {
			const accepted = retirement ? sameTexts(scope, TENANT_SCOPE[op]) : op === 'expire';
			const answer = guardTenantLifecycleOp(op, retirement, scope);
			return accepted ? answer.ok : saysWhy(answer);
		})
	);

/** Each phase permits its own operations and no other. */
export const eachPhasePermitsItsOwnOperations = () =>
	rule !== 'lifecycle' ||
	OPERATIONS.every((op) => guardAuditLifecyclePhase(phase, op) === PERMITTED[phase].includes(op));

/** The audit log never lives in the directory of the tenant's database. */
export const theAuditLogHasItsOwnDirectory = () =>
	rule !== 'separation' ||
	DIRECTORIES.every(
		([audit, tenant, accepted]) => guardAuditHostSeparation(audit, tenant) === accepted
	);
