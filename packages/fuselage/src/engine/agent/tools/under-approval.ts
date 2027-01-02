// A record an open approval holds, as the model meets one: nobody changes it while it waits, and which decisions on it
// are this person's own (`approvals/machine.kernel.ts`). A write its lock would refuse is refused before anyone is asked.
import { isJsonList, isJsonObject } from '@norbital-ai/store';
import { Effect } from 'effect';
import type { Json } from '../../../decl/values.ts';
import type { ApprovalView } from '../../../protocol/approval-view.ts';
import { holders } from '../../approvals/lock.ts';
import { stepGates } from '../../approvals/route.kernel.ts';
import { readableBy } from '../../query/engine.ts';
import type { ToolContext } from './types.ts';

const DECISIONS = {
	approve: 'approve',
	reject: 'reject',
	request_changes: 'request changes',
	withdraw: 'withdraw'
} as const;

/** Who decides the step a request waits on, by name. */
const decidersOf = ({ step, steps, team_names, user_names }: ApprovalView): string => {
	const at = steps[step],
		names = (at === undefined ? [] : stepGates(at)).flatMap(({ teams, users }) => [
			...teams.map((id) => team_names[id] ?? id),
			...users.map((id) => user_names[id] ?? id)
		]);
	return [...new Set(names)].join(' or ') || 'Its approvers';
};
/** What an open request means for its records and for the person it is read for. */
const standing = (view: ApprovalView): string => {
	const { mine, moves, requester, status } = view,
		own = moves.map(({ decision }) => DECISIONS[decision]),
		last = own.at(-1);
	const may =
		last === undefined
			? ''
			: ` This person may ${own.length === 1 ? last : `${own.slice(0, -1).join(', ')} or ${last}`}: ctx.approvals.decide.`;
	if (status === 'Pending')
		return `Under approval: nobody may change it until it is decided.${may === '' ? ` ${decidersOf(view)} may request changes.` : may}`;
	return mine
		? `Under approval: changes were requested of this person, whose next change sends it again.${may}`
		: `Under approval: changes were requested, and only ${requester.name ?? 'its requester'} may make them.${may}`;
};

/** What each of these open requests the person may see means, by its id. */
export const standings = Effect.fn('AgentTool.standings')(function* (
	{ engine: { approvals, manifest, read }, authority, bindings }: ToolContext,
	ids: readonly string[]
) {
	if (ids.length === 0) return new Map<string, string>();
	const views = yield* approvals.list(
		{ ids: [...ids] },
		authority,
		readableBy(read, manifest, authority, bindings)
	);
	return new Map(views.map((view) => [view.id, standing(view)]));
});

/** The open request that holds a row a read answered, if it waits for a decision. */
export const waitingOn = (row: Json | undefined): string | undefined => {
	const approval = isJsonObject(row) ? row['$approval'] : undefined;
	if (!isJsonObject(approval) || approval['status'] !== 'Pending') return undefined;
	return typeof approval['request_id'] === 'string' ? approval['request_id'] : undefined;
};
/** What a read that answered a waiting row says beside it. */
export const WAITING =
	'A row whose $approval is Pending is locked: nobody may change it until that is decided. ctx.approvals.get(request_id) names the moves this person has.';

/** The stored records a write map changes or deletes. */
const changedBy = (acts: Readonly<Record<string, Json>>): readonly (readonly [string, string])[] =>
	Object.entries(acts).flatMap(([callable, rows]) => {
		const [model = '', verb = ''] = callable.split('.');
		if (!['update', 'delete'].includes(verb) || !isJsonList(rows)) return [];
		return rows.flatMap((row) => {
			const target = isJsonObject(row) ? row['target'] : undefined,
				id = isJsonObject(target) ? target['id'] : undefined;
			return typeof id === 'string' ? [[model, id] as const] : [];
		});
	});
/** Why the approval lock refuses a write map, where this person sees the request; nothing where it does not. */
export const lockedBy = Effect.fn('AgentTool.lockedBy')(function* (
	x: ToolContext,
	acts: Readonly<Record<string, Json>>
) {
	const { actor, preview } = x.authority,
		held = yield* holders(x.engine.db, changedBy(acts), actor, preview?.by),
		locking = held.filter(({ eligible }) => !eligible).map(({ id }) => id);
	const [says] = (yield* standings(x, locking)).values();
	return says;
});
