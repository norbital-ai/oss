// Direct-import formal verification of production `policy.kernel.ts`.
// Proves order-independence and fail-closed fault absorption of `resolveVerdictJoin`, strict non-admin containment
// of `admitMove`, and non-widening write scoping in `writePredicates` (lent & non-writing queries excluded).
import {
	admitMove,
	grantedArms,
	readPredicates,
	resolveVerdictJoin,
	writable_columns,
	writePredicates,
	type ArmOutcome
} from './policy.kernel.ts';
import type { Authority } from '../contracts.ts';
import type { Pred } from '@norbital-ai/store';

type ArmKind = 'fault' | 'allow' | 'approve_small' | 'approve_large' | 'approve_unheld' | 'refuse';
type Flow = { readonly weight: 1 | 2; readonly held: boolean };

const toOutcome = (kind: ArmKind): ArmOutcome<Flow, string> => {
	switch (kind) {
		case 'fault':
			return { kind: 'fault', refusal: 'fault_err' };
		case 'allow':
			return { kind: 'allow' };
		case 'approve_small':
			return { kind: 'approve', flow: { weight: 1, held: true } };
		case 'approve_large':
			return { kind: 'approve', flow: { weight: 2, held: true } };
		case 'approve_unheld':
			return { kind: 'approve', flow: { weight: 1, held: false } };
		case 'refuse':
			return { kind: 'refuse', refusal: 'denied' };
	}
};

const joinOf = (arms: readonly ArmKind[]) =>
	resolveVerdictJoin(arms.map(toOutcome), {
		compareFlows: (a, b) => a.weight - b.weight,
		isHeld: (f) => f.held,
		ungranted: () => 'ungranted'
	});

const OWN_PRED: Pred = { t: 'cmp', field: 'owner', op: 'eq', arg: { _tag: 'Lit', value: 'self' } };
const WIDE_PRED: Pred = { t: 'const', value: true };

let arm1: ArmKind = 'refuse';
let arm2: ArmKind = 'refuse';
let isAdmin = false;
let grantEdge = false;
let hasDefaultRead = true;

const authorityOf = (): Authority => ({
	key: 'k',
	actor: {
		kind: 'member',
		id: 'u1',
		email: 'u1@example.test',
		phone: null,
		external: false,
		party: null,
		teams: [],
		team_path: [],
		admin: isAdmin
	},
	admin: isAdmin,
	policies: ['writer', 'public_viewer'],
	models: {
		order: {
			read: {
				...(hasDefaultRead
					? {
							default: {
								order: [
									{ policy: 'writer', where: OWN_PRED },
									{ policy: 'public_viewer', where: WIDE_PRED }
								]
							}
						}
					: {}),
				public_card: {
					order: [
						{ policy: 'writer', where: WIDE_PRED, lent: true },
						{ policy: 'public_viewer', where: WIDE_PRED }
					]
				}
			},
			create: [],
			update: [{ policy: 'writer', columns: { order: ['status'] }, check: false }],
			delete: [],
			erase: [],
			moves: { status: grantEdge ? ['draft->approved'] : [] }
		}
	},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: []
});

export function setArms(a: ArmKind, b: ArmKind) {
	arm1 = a;
	arm2 = b;
}

export function setAuthorityFlags(admin: boolean, edge: boolean, defRead: boolean) {
	isAdmin = admin;
	grantEdge = edge;
	hasDefaultRead = defRead;
}

export function faultAlwaysAbsorbsRegardlessOfOrder() {
	const fwd = joinOf([arm1, arm2]);
	const rev = joinOf([arm2, arm1]);
	if (arm1 === 'fault' || arm2 === 'fault') {
		return (
			fwd.kind === 'refuse' &&
			fwd.refusal === 'fault_err' &&
			rev.kind === 'refuse' &&
			rev.refusal === 'fault_err'
		);
	}
	return fwd.kind === rev.kind;
}

export function allowDominatesApproveAndRefuse() {
	if (arm1 === 'fault' || arm2 === 'fault') return true;
	const res = joinOf([arm1, arm2]);
	if (arm1 === 'allow' || arm2 === 'allow') return res.kind === 'allow';
	return true;
}

export function heldFlowPreferredOverUnheldFlow() {
	if (arm1 === 'approve_unheld' && arm2 === 'approve_large') {
		const res = joinOf([arm1, arm2]);
		return res.kind === 'approve' && res.flow.held === true;
	}
	return true;
}

export function nonAdminCannotBypassUngrantedMove() {
	const auth = authorityOf();
	const allowed = admitMove(auth, 'order', 'status', 'draft', 'approved');
	const ungranted = admitMove(auth, 'order', 'status', 'draft', 'paid');
	if (!isAdmin && ungranted) return false;
	if (!isAdmin && !grantEdge && allowed) return false;
	return true;
}

export function writePredicatesNeverWidenThroughPublicOrLentQueries() {
	const auth = authorityOf();
	const arms = grantedArms(auth, 'order', 'default');
	if (hasDefaultRead ? arms === undefined : arms !== undefined) return false;
	const readPreds = readPredicates(auth, 'order', 'default');
	if (isAdmin ? readPreds !== undefined : readPreds === undefined) return false;
	const cols = writable_columns(auth, 'order', 'update');
	if (isAdmin ? cols !== 'all' : cols === 'all' || !cols.has('status')) return false;
	const preds = writePredicates(auth, 'order', 'update');
	if (isAdmin) return preds === undefined;
	if (preds === undefined) return false;
	// Must never include WIDE_PRED (from public_viewer or lent arm)
	return preds.every((p) => p !== WIDE_PRED);
}
