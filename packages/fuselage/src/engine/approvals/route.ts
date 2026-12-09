import { actor_ref } from '../access/actor.ts';
// A request's flow snapshot and who may act on it: a step is decided by its gates' teams' members or users.
import { equal_json } from '@norbital-ai/store/kind';
import type { Authority, EngineActor } from '../contracts.ts';
import type { TeamGraph } from '../identity/graph.ts';

import type { ApprovalSnapshot, ApprovalStep } from '../../protocol/approval-flow.ts';
import type { ApprovalStatus } from '../../protocol/approval-view.ts';
import { OPEN, type ApprovalRole } from './machine.ts';
import { stepGates, type StoredSnapshot } from './snapshot.ts';

/** A team the snapshot names that the workspace does not have. */
export const unknownTeam = (graph: TeamGraph, s: ApprovalSnapshot): string | undefined =>
	[
		...s.steps.flatMap((step) => stepGates(step).flatMap((gate) => gate.teams)),
		...s.superseded_by
	].find((id) => !Object.hasOwn(graph.teams, id));
/** Two snapshots route alike: the same steps (names, gates, quorums) and distinct-approvers rule. */
export const sameFlow = (a: ApprovalSnapshot, b: ApprovalSnapshot): boolean =>
	equal_json(a.steps, b.steps) && (a.distinct_approvers === true) === (b.distinct_approvers === true);

/** The durable request as a decision reads it. */
export type Request = {
	status: ApprovalStatus;
	step: number;
	/** Who asked, as `<kind>:<id>`. */
	requester: string;
	/** The member behind them: themselves, or who previewed as them. */
	user: string | null;
	route: StoredSnapshot;
};

/** A member's direct teams: eligibility never walks the team tree; static identities have none. */
const member = (a: EngineActor) =>
	a.kind === 'member' ? { id: a.id, teams: a.teams } : undefined;
const requested_by = (r: Request, id: string): boolean =>
	r.requester === `member:${id}` || r.user === id;
/** Exact requester check: never matches under preview/impersonation (unified with lock.ts). */
export const isExactRequester = (r: Request, auth: Authority): boolean =>
	auth.preview === undefined && r.requester === actor_ref(auth.actor);
/** The requester cannot review their own request, including through a member preview or an override. */
const reviewer = (r: Request, auth: Authority) => {
	const m = member(auth.actor);
	return m === undefined ||
		requested_by(r, m.id) ||
		(auth.preview !== undefined && requested_by(r, auth.preview.by))
		? undefined
		: m;
};
/** Current step's per-gate recorded signer user ids, aligned to `stepGates(step)`. */
export const gateSigners = (r: Request): readonly (readonly string[])[] => {
	const step = r.route.steps[r.step];
	if (step === undefined) return [];
	const gates = stepGates(step);
	const stored = r.route.__fuselageGateSigners ?? [];
	return gates.map((_, i) => stored[i] ?? []);
};
/** Every member id who signed any earlier step of `r`. */
const allPriorSigners = (r: Request): ReadonlySet<string> =>
	new Set((r.route.__fuselagePriorSigners ?? []).flatMap((p) => p.signers));
/** Whether every gate of `step` has met its `required` signature quorum. */
export const stepSatisfied = (
	step: ApprovalStep,
	signers: readonly (readonly string[])[]
): boolean => stepGates(step).every((gate, i) => (signers[i]?.length ?? 0) >= gate.required);
/** Whether `auth` may sign `gateIndex` of the current step (enforcing quorum, no double-sign, and `distinct_approvers`). */
const canApproveGate = (r: Request, gateIndex: number, auth: Authority): boolean => {
	const step = r.route.steps[r.step],
		m = reviewer(r, auth);
	if (step === undefined || m === undefined) return false;
	const gate = stepGates(step)[gateIndex];
	if (gate === undefined) return false;
	if (!m.teams.some((team) => gate.teams.includes(team)) && !gate.users.includes(m.id)) return false;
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
export const firstEligibleGate = (r: Request, auth: Authority): number => {
	const step = r.route.steps[r.step];
	if (step === undefined) return -1;
	const count = stepGates(step).length;
	for (let i = 0; i < count; i++) if (canApproveGate(r, i, auth)) return i;
	return -1;
};
/** An approver of the current step: eligible to sign at least one unsatisfied gate. */
export const canApprove = (r: Request, auth: Authority): boolean =>
	firstEligibleGate(r, auth) >= 0;
/** An administrator or a member of a `supersededBy` team decides in any step's place. */
export const canSupersede = (r: Request, auth: Authority): boolean => {
	const m = reviewer(r, auth);
	return (
		m !== undefined &&
		(auth.admin || m.teams.some((team) => r.route.superseded_by.includes(team)))
	);
};
/** The caller's roles on a request (machine.ts): the current step's approver, the exact requester, a superseder. */
export const rolesOf = (r: Request, auth: Authority): ReadonlySet<ApprovalRole> =>
	new Set<ApprovalRole>([
		...(canApprove(r, auth) ? (['approver'] as const) : []),
		...(isExactRequester(r, auth) ? (['requester'] as const) : []),
		...(canSupersede(r, auth) ? (['superseder'] as const) : [])
	]);
/** Who participates in an open request: requester, current approver, superseder. */
export const participant = (r: Request, auth: Authority): boolean =>
	OPEN.includes(r.status) && rolesOf(r, auth).size > 0;
