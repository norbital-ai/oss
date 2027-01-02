// A request's flow snapshot and who may act on it: delegates routing & eligibility to pure `route.kernel.ts`.
import type { TeamGraph } from '../identity/graph.ts';
import type { ApprovalSnapshot } from '../../protocol/approval-flow.ts';
import { stepGates, type ApprovalRequestState } from './route.kernel.ts';

export {
	answerable,
	canApprove,
	canSupersede,
	firstEligibleGate,
	gateSigners,
	isExactRequester,
	participant,
	rolesOf,
	seesHeld,
	stepSatisfied,
	tookPart
} from './route.kernel.ts';

/** A team the snapshot names that the workspace does not have. */
export const unknownTeam = (graph: TeamGraph, s: ApprovalSnapshot): string | undefined =>
	[
		...s.steps.flatMap((step) => stepGates(step).flatMap((gate) => gate.teams)),
		...s.superseded_by
	].find((id) => !Object.hasOwn(graph.teams, id));

/** The durable request as a decision reads it. */
export type Request = ApprovalRequestState;
