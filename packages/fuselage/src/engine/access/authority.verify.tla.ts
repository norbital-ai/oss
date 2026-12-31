// Direct-import formal verification of production `authority.kernel.ts`.
// Proves strict subset containment of `intersectWriteColumns`, commutativity & absorption of `mergeStateMoveGrants`,
// fail-closed `admitStateMove`, protected-membership/identity write blocking in `canGrantModelWrites`,
// non-widening query lending (`computeNarrowerQueries` + `lendNarrowerReadArms`), rate-limit override precedence,
// sync-owned local column exclusion, and direct-only view query selection.
import {
	admitStateMove,
	appAdmits,
	appPageAdmits,
	canGrantModelWrites,
	computeNarrowerQueries,
	evalPolicyMatch,
	intersectWriteColumns,
	lendNarrowerReadArms,
	mergePolicyLimits,
	mergeStateMoveGrants,
	resolvePolicyExtends,
	resolvePreviewSession,
	resolveSyncOwnedLocalColumns,
	selectOwnQueries,
	type ColumnAllowlist,
	type StateMoveGrants,
	type SurfaceAppSpec
} from './authority.kernel.ts';

type MoveGrantChoice = 'none' | 'edge_ab' | 'edge_bc' | 'all';
type TargetModel = 'orders' | 'sys_team' | 'sys_user';

const SYSTEM_COLS: ReadonlySet<string> = new Set(['id', 'revision']);
const DECLARED_COLS: ColumnAllowlist = {
	orders: ['note', 'status'],
	'orders.lines': ['qty']
};

let p1Move: MoveGrantChoice = 'none';
let p2Move: MoveGrantChoice = 'none';
let isAdmin = false;

let columnEscalationDetected = false;
let moveOrderDependent = false;
let illegalMoveAdmitted = false;
let protectedWriteAdmitted = false;
let lendingOverwroteDirect = false;
let limitMergeBroken = false;
let extendsOrMatchBroken = false;
let previewBroken = false;

const moveInputOf = (
	choice: MoveGrantChoice
): 'all' | Readonly<Record<string, readonly string[]>> | undefined => {
	switch (choice) {
		case 'none':
			return undefined;
		case 'edge_ab':
			return { status: ['a->b'] };
		case 'edge_bc':
			return { status: ['b->c'] };
		case 'all':
			return 'all';
	}
};

export function setMovePolicies(first: MoveGrantChoice, second: MoveGrantChoice, admin: boolean) {
	p1Move = first;
	p2Move = second;
	isAdmin = admin;
	const fields = ['status'];
	const merged12 = mergeStateMoveGrants(
		mergeStateMoveGrants({}, moveInputOf(first), fields),
		moveInputOf(second),
		fields
	);
	const merged21 = mergeStateMoveGrants(
		mergeStateMoveGrants({}, moveInputOf(second), fields),
		moveInputOf(first),
		fields
	);
	for (const [from, to] of [
		['a', 'b'],
		['b', 'c'],
		['a', 'c'],
		['a', 'a']
	] as const) {
		const a12 = admitStateMove(merged12, 'status', from, to, admin);
		const a21 = admitStateMove(merged21, 'status', from, to, admin);
		if (a12 !== a21) moveOrderDependent = true;
		const hasAll = first === 'all' || second === 'all';
		const hasAb = first === 'edge_ab' || second === 'edge_ab';
		const hasBc = first === 'edge_bc' || second === 'edge_bc';
		const expected =
			admin ||
			from === to ||
			hasAll ||
			(from === 'a' && to === 'b' && hasAb) ||
			(from === 'b' && to === 'c' && hasBc);
		if (a12 !== expected) illegalMoveAdmitted = true;
	}
	const emptyMoves: StateMoveGrants = {};
	if (!admin && admitStateMove(emptyMoves, 'status', 'a', 'b', false)) {
		illegalMoveAdmitted = true;
	}
}

export function probeColumnsLendingAndLimits(
	targetModel: TargetModel,
	grantSummaryDirect: boolean,
	overrideActLimit: boolean,
	includeSecretCol: boolean
) {
	const requested: ColumnAllowlist = includeSecretCol
		? { orders: ['note', 'secret_col', 'note'], 'orders.ghost': ['x'] }
		: { orders: ['note'] };
	const allowed = intersectWriteColumns(DECLARED_COLS, requested);
	if ((allowed['orders'] ?? []).includes('secret_col') || 'orders.ghost' in allowed) {
		columnEscalationDetected = true;
	}
	if ((allowed['orders'] ?? []).length !== 1 || allowed['orders']?.[0] !== 'note') {
		columnEscalationDetected = true;
	}
	const localCols = resolveSyncOwnedLocalColumns(['status', 'region'], ['status', 'note']);
	if (localCols.length !== 1 || localCols[0] !== 'note') {
		columnEscalationDetected = true;
	}

	const canWrite = canGrantModelWrites(
		targetModel,
		['sys_team'],
		isAdmin,
		targetModel === 'sys_user'
	);
	if (targetModel === 'sys_user' && isAdmin && canWrite) protectedWriteAdmitted = true;
	if (targetModel === 'sys_team' && !isAdmin && canWrite) protectedWriteAdmitted = true;

	const shows = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>([
		['default', new Map([['orders', new Set(['status', 'region', 'amount'])]])],
		['summary', new Map([['orders', new Set(['status', 'id'])]])],
		['wide_extra', new Map([['orders', new Set(['status', 'secret'])]])]
	]);
	const narrower = computeNarrowerQueries(shows, SYSTEM_COLS);
	const baseRead: Record<
		string,
		Record<string, readonly { readonly p: string; readonly lent?: true }[]>
	> = {
		default: { orders: [{ p: 'rep' }] },
		...(grantSummaryDirect ? { summary: { orders: [{ p: 'clerk' }] } } : {})
	};
	const lent = lendNarrowerReadArms(baseRead, narrower, () => ['orders']);
	if (grantSummaryDirect) {
		const summaryArms = lent['summary']?.['orders'] ?? [];
		if (
			summaryArms.length !== 1 ||
			summaryArms[0]?.p !== 'clerk' ||
			summaryArms[0]?.lent === true
		) {
			lendingOverwroteDirect = true;
		}
	} else {
		const summaryArms = lent['summary']?.['orders'] ?? [];
		if (summaryArms.length !== 1 || summaryArms[0]?.lent !== true) {
			lendingOverwroteDirect = true;
		}
	}
	if ('wide_extra' in lent) lendingOverwroteDirect = true;
	const ownViews = selectOwnQueries(['default', 'summary'], isAdmin, 'default', (q) =>
		(lent[q]?.['orders'] ?? []).some((arm) => arm.lent !== true)
	);
	if (!isAdmin && !grantSummaryDirect && ownViews.includes('summary')) {
		lendingOverwroteDirect = true;
	}

	const declared = overrideActLimit ? [{ key: 'act', rate: '10/min' }] : [];
	const defaults = [
		{ key: 'act', rate: '600/min' },
		{ key: 'read', rate: '3000/min' }
	];
	const mergedLimits = mergePolicyLimits(declared, defaults);
	const actRules = mergedLimits.filter((r) => r.key === 'act');
	if (actRules.length !== 1) limitMergeBroken = true;
	if (overrideActLimit && actRules[0]?.rate !== '10/min') limitMergeBroken = true;
	if (!overrideActLimit && actRules[0]?.rate !== '600/min') limitMergeBroken = true;
}

export function columnAllowlistsNeverEscalate() {
	return (
		!columnEscalationDetected &&
		!protectedWriteAdmitted &&
		(isAdmin ? !protectedWriteAdmitted : p1Move.length > 0)
	);
}

export function stateMoveMergingCommutativeAndFailClosed() {
	return !moveOrderDependent && !illegalMoveAdmitted && p1Move.length > 0 && p2Move.length > 0;
}

export function queryLendingAndLimitPrecedenceSound() {
	return !lendingOverwroteDirect && !limitMergeBroken && p2Move.length > 0;
}

export function probeExtendsMatchAndPreview(realAdmin: boolean, previewLogistics: boolean) {
	// 1. Cycle-safe, audience-preserving transitive extends
	const noExtends: readonly string[] = [];
	const graph: Readonly<
		Record<string, { readonly audience: string; readonly extends?: readonly string[] }>
	> = {
		sales: { audience: 'member', extends: noExtends },
		manager: { audience: 'member', extends: ['sales', 'sys_leak'] },
		sys_leak: { audience: 'system', extends: noExtends },
		filing: { audience: 'system', extends: ['manager'] },
		portal: { audience: 'external', extends: ['sales'] },
		cyc_a: { audience: 'member', extends: ['cyc_b'] },
		cyc_b: { audience: 'member', extends: ['cyc_a'] }
	};
	const effMgr = resolvePolicyExtends(['manager'], graph);
	if (!effMgr.includes('manager') || !effMgr.includes('sales') || effMgr.includes('sys_leak')) {
		extendsOrMatchBroken = true;
	}
	// A system policy takes its member parents' grants; what a member may not reach stays out, and no
	// other audience crosses.
	const effFiling = resolvePolicyExtends(['filing'], graph);
	if (
		!effFiling.includes('manager') ||
		!effFiling.includes('sales') ||
		effFiling.includes('sys_leak') ||
		resolvePolicyExtends(['portal'], graph).includes('sales')
	) {
		extendsOrMatchBroken = true;
	}
	const effCyc = resolvePolicyExtends(['cyc_a'], graph);
	if (effCyc.length !== 2 || !effCyc.includes('cyc_a') || !effCyc.includes('cyc_b')) {
		extendsOrMatchBroken = true;
	}

	// 2. Order-independent explicit-admin ctx.match + fail-closed revocation
	const bucketsA = { logistics: ['logistics'], commercial: ['admin', 'manager', 'sales'] } as const;
	const bucketsB = { commercial: ['admin', 'manager', 'sales'], logistics: ['logistics'] } as const;
	if (
		evalPolicyMatch([], true, bucketsA) !== 'commercial' ||
		evalPolicyMatch([], true, bucketsB) !== 'commercial' ||
		evalPolicyMatch(['logistics'], false, bucketsA) !== 'logistics' ||
		evalPolicyMatch(['revoked_role'], false, bucketsA) !== 'revoked'
	) {
		extendsOrMatchBroken = true;
	}

	// 3. Surface page admission & admin bypass
	const salesApp: SurfaceAppSpec = {
		policies: ['manager', 'sales', 'logistics'],
		pages: {
			orders: {},
			payments: { policies: ['manager', 'sales'] },
			audit: { policies: 'admin' }
		}
	};
	if (
		!appAdmits(salesApp, new Set(['logistics']), false) ||
		appAdmits(salesApp, new Set(['nobody']), false) ||
		!appPageAdmits(salesApp, 'audit', new Set(), true) ||
		appPageAdmits(salesApp, 'audit', new Set(['manager']), false) ||
		appPageAdmits(salesApp, 'payments', new Set(['logistics']), false) ||
		!appPageAdmits(salesApp, 'orders', new Set(['logistics']), false)
	) {
		extendsOrMatchBroken = true;
	}

	// 4. Admin Policy Preview: non-admin rejected, preview drops effectiveAdmin, exit always restores admin
	const enter = resolvePreviewSession(realAdmin, previewLogistics ? 'logistics' : null);
	if (!realAdmin && (enter.allowed || enter.effectiveAdmin)) previewBroken = true;
	if (
		realAdmin &&
		previewLogistics &&
		(!enter.allowed || enter.effectiveAdmin || enter.policy !== 'logistics')
	)
		previewBroken = true;
	if (
		realAdmin &&
		!previewLogistics &&
		(!enter.allowed || !enter.effectiveAdmin || enter.policy !== null)
	)
		previewBroken = true;
}

export function extendsMatchAndPreviewSound() {
	return !extendsOrMatchBroken && !previewBroken;
}
