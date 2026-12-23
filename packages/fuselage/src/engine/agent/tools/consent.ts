// Whose confirmation a call waits for: the card a person answers, or the refusal where no person attends.
import type { Json } from '../../../decl/values.ts';
import type { Authority } from '../../contracts.ts';
import type { ToolAnswer } from '../ai.ts';
import { TASK } from '../schema.ts';
import { err } from './helpers.ts';
import type { ToolContext } from './types.ts';

/** The signed-in member an authority acts as; none for an envoy's sender or a system agent. */
export const memberId = (a: Authority): string | null =>
	a.actor.kind === 'member' ? a.actor.id : null;

/** A member of the workspace's own staff, never an external one. */
export const internal = (a: Authority): boolean => a.actor.kind === 'member' && !a.actor.external;

/** The caller's authority as an approval or the audit trail records it: acting through this conversation. */
export const throughAgent = ({
	authority,
	conv
}: Pick<ToolContext, 'authority' | 'conv'>): Authority => ({
	...authority,
	agent: { conversation: conv.id }
});

/** Who answers a call's card, fixed for the step. */
type Attendance =
	/** The member in the app: what sweeps rows or changes the setup waits for them. */
	| 'person'
	/** The administrator of a host-started admin task, who holds its read and tool rights: every write waits for them. */
	| 'administrator'
	/** A member whose chat shows no card: their own writes, starts and decisions run, a contributed tool still asks. */
	| 'away'
	/** Nobody: a call that needs a card is refused. */
	| 'envoy'
	| 'system';

const attendanceOf = ({ authority: a, child, conv, inApp }: ToolContext): Attendance =>
	a.actor.kind === 'envoy'
		? 'envoy'
		: !child && a.admin && (a.actor.kind === 'system' || (conv.kind === TASK && internal(a)))
			? 'administrator'
			: a.actor.kind === 'system'
				? 'system'
				: inApp
					? 'person'
					: 'away';

/** The step's cards. Asking for one uses up an approval the person already gave this exact call. */
export const consentOf = (x: ToolContext) => {
	const attendance = attendanceOf(x);
	/** The refusal of `what` where nobody can confirm it. */
	const refused = (what: string): ToolAnswer | undefined =>
		attendance === 'envoy'
			? err(
					`An envoy cannot ${what}: that needs a person's confirmation in the app, and this chat has no card. Say so.`
				)
			: attendance === 'system'
				? err(
						`A system agent cannot ${what}: that needs a person's confirmation in the app, and no person attends this task. Say so.`
					)
				: undefined;
	/** The card of a call as the person reads it: `input` when it is not the call's own. */
	const card = (
		name: string,
		input: Json,
		shown: { readonly input?: Json } = {}
	): ToolAnswer | undefined => (x.approved(name, input) ? undefined : { confirm: true, ...shown });
	return {
		attendance,
		refused,
		card,
		/** A contributed tool, or a script that sends: always a person's to confirm. */
		hold: (name: string, input: Json, what: string) => refused(what) ?? card(name, input),
		/** A start or a decision, which a member no card reaches makes as themselves. */
		ask: (name: string, input: Json, what: string) =>
			refused(what) ?? (attendance === 'away' ? undefined : card(name, input, { input }))
	};
};

export type Consent = ReturnType<typeof consentOf>;
