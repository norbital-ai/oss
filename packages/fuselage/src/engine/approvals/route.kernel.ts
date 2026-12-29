// Pure zero-runtime-dep approval routing & eligibility kernel (`route.ts`, `snapshot.ts`, and `route.verify.tla.ts`).
import { actor_ref } from '../access/actor.ts';
import type { Authority, EngineActor } from '../contracts.ts';
import type {
	ApprovalGate,
	ApprovalSnapshot,
	ApprovalStep,
	RouteGate,
	RouteStep
} from '../../protocol/approval-flow.ts';
import type { ApprovalStatus } from '../../protocol/approval-view.ts';
import { OPEN, type ApprovalRole } from './machine.kernel.ts';

/** Stored prior-step signer record inside `StoredSnapshot`. */
export type PriorStepSignerRecord = {
	readonly step: number;
	readonly signers: readonly string[];
};

/** Pure structural shape of a stored approval route snapshot needed for routing & eligibility. */
export type StoredRouteShape = ApprovalSnapshot & {
	readonly __fuselageGateSigners?: readonly (readonly string[])[];
	readonly __fuselagePriorSigners?: readonly PriorStepSignerRecord[];
};

/** The durable request as a decision reads it. */
export type ApprovalRequestState = {
	readonly status: ApprovalStatus;
	readonly step: number;
	/** Who asked, as `<kind>:<id>`. */
	readonly requester: string;
	/** The member behind them: themselves, or who previewed as them. */
	readonly user: string | null;
	readonly route: StoredRouteShape;
};

/** A step's gates: `all` of them, or the one gate it is (`sql.ts` `gates_sql` reads the same off a stored step). */
export function stepGates(step: ApprovalStep): readonly ApprovalGate[];
export function stepGates(step: RouteStep): readonly RouteGate[];
export function stepGates(step: RouteStep): readonly RouteGate[] {
	if ('all' in step) return step.all;
	const { name: _, ...gate } = step;
	return [gate];
}

const member = (a: EngineActor) => (a.kind === 'member' ? { id: a.id, teams: a.teams } : undefined);

const requestedBy = (r: ApprovalRequestState, id: string): boolean =>
	r.requester === `member:${id}` || r.user === id;

/** Exact requester check: never matches under preview/impersonation (unified with `lock.ts`). */
export const isExactRequester = (r: ApprovalRequestState, auth: Authority): boolean =>
	auth.preview === undefined && r.requester === actor_ref(auth.actor);

/** The requester cannot review their own request, including through a member preview or an override. */
const reviewer = (r: ApprovalRequestState, auth: Authority) => {
	const m = member(auth.actor);
	return m === undefined ||
		requestedBy(r, m.id) ||
		(auth.preview !== undefined && requestedBy(r, auth.preview.by))
		? undefined
		: m;
};

/** Current step's per-gate recorded signer user ids, aligned to `stepGates(step)`. */
export const gateSigners = (r: ApprovalRequestState): readonly (readonly string[])[] => {
	const step = r.route.steps[r.step];
	if (step === undefined) return [];
	const gates = stepGates(step);
	const stored = r.route.__fuselageGateSigners ?? [];
	return gates.map((_, i) => stored[i] ?? []);
};

const allPriorSigners = (r: ApprovalRequestState): ReadonlySet<string> =>
	new Set((r.route.__fuselagePriorSigners ?? []).flatMap((p) => p.signers));

/** Whether every gate of `step` has met its `required` signature quorum. */
export const stepSatisfied = (
	step: ApprovalStep,
	signers: readonly (readonly string[])[]
): boolean => stepGates(step).every((gate, i) => (signers[i]?.length ?? 0) >= gate.required);

/** Whether `auth` may sign `gateIndex` of the current step (enforcing quorum, no double-sign, and `distinct_approvers`). */
const canApproveGate = (r: ApprovalRequestState, gateIndex: number, auth: Authority): boolean => {
	const step = r.route.steps[r.step],
		m = reviewer(r, auth);
	if (step === undefined || m === undefined) return false;
	const gate = stepGates(step)[gateIndex];
	if (gate === undefined) return false;
	if (!m.teams.some((team) => gate.teams.includes(team)) && !gate.users.includes(m.id))
		return false;
	const signers = gateSigners(r);
	const currentGate = signers[gateIndex] ?? [];
	if (currentGate.length >= gate.required) return false;
	if (currentGate.includes(m.id)) return false;
	if (
		r.route.distinct_approvers === true &&
		(allPriorSigners(r).has(m.id) || signers.some((gs) => gs.includes(m.id)))
	)
		return false;
	return true;
};

/** First unsatisfied gate of the current step that `auth` is eligible to sign, or `-1` if none. */
export const firstEligibleGate = (r: ApprovalRequestState, auth: Authority): number => {
	const step = r.route.steps[r.step];
	if (step === undefined) return -1;
	const count = stepGates(step).length;
	for (let i = 0; i < count; i++) if (canApproveGate(r, i, auth)) return i;
	return -1;
};

/** An approver of the current step: eligible to sign at least one unsatisfied gate. */
export const canApprove = (r: ApprovalRequestState, auth: Authority): boolean =>
	firstEligibleGate(r, auth) >= 0;

/** An administrator or a member of a `supersededBy` team decides in any step's place. */
export const canSupersede = (r: ApprovalRequestState, auth: Authority): boolean => {
	const m = reviewer(r, auth);
	return (
		m !== undefined && (auth.admin || m.teams.some((team) => r.route.superseded_by.includes(team)))
	);
};

/** The caller's roles on a request (`machine.ts`): the current step's approver, the exact requester, a superseder. */
export const rolesOf = (r: ApprovalRequestState, auth: Authority): ReadonlySet<ApprovalRole> =>
	new Set<ApprovalRole>([
		...(canApprove(r, auth) ? (['approver'] as const) : []),
		...(isExactRequester(r, auth) ? (['requester'] as const) : []),
		...(canSupersede(r, auth) ? (['superseder'] as const) : [])
	]);

/** Who participates in an open request: requester, current approver, superseder. */
export const participant = (r: ApprovalRequestState, auth: Authority): boolean =>
	OPEN.includes(r.status) && rolesOf(r, auth).size > 0;
