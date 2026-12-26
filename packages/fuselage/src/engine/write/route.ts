// Approval routing and resubmit re-evaluation for planned writes.
import { Effect, Option } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { reviewChanges } from '../approvals/review.ts';
import type { ApprovalRoute } from '../../protocol/approval-flow.ts';
import type { DeleteArm, Outcome, WriteArm } from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import { judgeVerb } from './admit.ts';
import type { CommitApproval, CommitResubmit, CommitSync } from './commit.ts';
import {
	APPROVED,
	carried,
	holdRefs,
	k,
	named,
	refused,
	type DraftPlan,
	type DraftWrite,
	type HeldRecord,
	type PlanInput,
	type PreparedPlan,
	type RoutedPlan,
	type StoppedPlan
} from './shared.ts';

export const routeChanges = Effect.fn('Fuselage.routeChanges')(function* (
	context: PlanInput,
	prepared: PreparedPlan,
	draft: DraftPlan
): Effect.fn.Return<RoutedPlan | StoppedPlan, EngineError> {
	const { e, r, cat, pre, own } = context;
	const m = e.manifest,
		auth = r.authority,
		b = r.bindings;
	const { submitted } = context,
		{ flow } = prepared,
		{ writes, unchanged } = draft;
	let guest = prepared.guest;
	const stop = (outcome: Outcome): StoppedPlan => ({ guest, outcome });
	// Inbound remote sync writes straight through without opening or blocking on local approvals;
	// commit rebases any open approvals holding the synced records atomically.
	if (r.mode.sync !== undefined) return { guest, mode: { kind: 'sync' } };
	let mode: CommitApproval | CommitResubmit | CommitSync | undefined;
	const records = (model: string): HeldRecord[] =>
		writes
			.filter(({ write }) => write.model === model)
			.map(({ write }) => ({
				id: write.id,
				action: write.op,
				values: {
					...pre.get(k(write.model, write.id)),
					...(write.op === 'create' ? write.values : write.op === 'update' ? write.set : {}),
					id: write.id
				}
			}));
	const checked: DraftWrite[] = [...writes];
	for (const item of submitted)
		if (
			!auth.admin &&
			item.parent === undefined &&
			item.change.op === 'update' &&
			!checked.some(({ write }) => write.model === item.change.model && write.id === item.change.id)
		) {
			const row = pre.get(k(item.change.model, item.change.id));
			if (row !== undefined)
				checked.push({
					item,
					write: {
						model: item.change.model,
						id: item.change.id,
						op: 'update',
						set: {},
						revision: Number(row['revision'])
					}
				});
		}
	const held = yield* context.held(
		holdRefs(
			m,
			cat,
			pre,
			checked.map(({ write }) => write)
		)
	);
	const idle = yield* context.held(unchanged.map(({ model, id }) => [model, id] as const));
	if (held.length > 0 || idle.length > 0)
		writes.splice(
			0,
			writes.length,
			...writes.filter(({ item }) => !item.change.path.includes(APPROVED))
		);
	if (r.readGuards !== undefined && held.length > 0)
		return stop(
			refused(
				'locked',
				'A guarded automation write cannot join or resubmit an existing approval request.'
			)
		);
	const saving = held.filter(
		(request) => request.status === 'ChangesRequested' && request.requester
	);
	if (saving.length > 1)
		return stop(refused('approval_split', 'One act cannot resubmit several approval requests.'));
	if (saving[0] !== undefined) {
		if (e.approval === undefined)
			return yield* FuselageError.make('no_approval', 'admission', 'No approval flow is wired.');
		const request = saving[0],
			own_refs = new Set(request.refs.map((ref) => k(...ref)));
		// the request's records are judged below: this flow is for another record the save writes, which no request would hold
		if (
			flow !== undefined &&
			checked.some(
				({ write, item }) =>
					item.parent === undefined &&
					!carried(r, item) &&
					!holdRefs(m, cat, pre, [write]).some((ref) => own_refs.has(k(...ref)))
			)
		)
			return stop(
				refused(
					'approval_split',
					'Another record in this change needs its own approval. Save it separately.'
				)
			);
		if (
			request.action !== 'delete' &&
			writes.some(
				({ write }) =>
					write.op === 'delete' && write.model === request.model && write.id === request.record
			)
		)
			return stop(refused('not_found', 'The approval record does not exist.'));
		// the act row naming each record
		const rows = new Map(
			submitted.flatMap(({ change, parent }) =>
				parent === undefined ? [[k(change.model, named(change)), change.path[0]] as const] : []
			)
		);
		let asked: ApprovalRoute | undefined;
		for (const verb of ['create', 'update', 'delete'] as const) {
			const reviewed = yield* reviewChanges(
				m,
				cat,
				own,
				b,
				request,
				rows,
				verb,
				writes,
				prepared
			).pipe(
				Effect.map(Option.some),
				Effect.catchIf(
					(error) => error instanceof FuselageError && error.code === 'conflict',
					() => Effect.succeedNone
				)
			);
			if (Option.isNone(reviewed))
				return stop({ kind: 'conflict', records: [{ model: request.model, id: request.record }] });
			const { ids, changes, needs } = reviewed.value;
			if (ids.length === 0 || auth.admin) continue;
			const admits = (arm: WriteArm | DeleteArm) =>
				!('columns' in arm) ||
				needs.every((need) =>
					need.field === undefined
						? Object.hasOwn(arm.columns, need.path)
						: arm.columns[need.path]?.includes(need.field) === true
				);
			const judged = yield* judgeVerb(
				context,
				`${r.invocationId}:resubmit:${request.id}`,
				request.model,
				verb,
				(auth.models[request.model]?.[verb] ?? []).filter(admits),
				changes,
				(row) => rows.get(k(request.model, ids[row] ?? '')),
				asked,
				prepared
			);
			guest ||= judged.guest;
			if ('outcome' in judged) return stop(judged.outcome);
			asked = judged.flow;
		}
		guest = true;
		const resubmitted = yield* e.approval.resubmit({
			request: request.id,
			authority: auth,
			bindings: b,
			flow: asked ?? null,
			changed: writes.map(({ write }) => ({
				model: write.model,
				id: write.id,
				fields:
					write.op === 'delete' ? [] : Object.keys(write.op === 'create' ? write.values : write.set)
			}))
		});
		if ('kind' in resubmitted) return stop(resubmitted);
		mode = { kind: 'resubmit', ...resubmitted };
	} else if (flow !== undefined && held[0] !== undefined) {
		return stop({
			kind: 'refused',
			code: 'locked',
			message: 'Under approval: your change needs its own approval. Decide this request first.',
			data: { request_id: held[0].id }
		});
	} else if (flow !== undefined) {
		if (e.approval === undefined)
			return yield* FuselageError.make('no_approval', 'admission', 'No approval flow is wired.');
		// a change's path starts at its act row: the request holds each root the act writes, or writes rows under
		const under = new Set(writes.map(({ item }) => item.change.path[0])),
			written = new Set(writes.map(({ item }) => item));
		const roots = prepared.items.filter(
			({ change, parent }) =>
				parent === undefined && change.model === r.model && under.has(change.path[0])
		);
		const root = roots[0]?.change;
		const judged = new Set(
			prepared.items.flatMap((item) =>
				item.parent === undefined && !carried(r, item) ? [item.change.id] : []
			)
		);
		if (root === undefined || root.op === 'upsert')
			return stop(refused('forbidden', 'No root record admits this approval.'));
		const route = yield* e.approval.route({
			model: r.model,
			record: root.id,
			action: root.op,
			verb: r.verb === 'upsert' || r.verb === 'import' ? r.verb : root.op,
			authority: auth,
			bindings: b,
			seed: `${r.invocationId}:${r.key}`,
			flow,
			records: records(r.model),
			unwritten: roots.filter((item) => !written.has(item)).map(({ change }) => change.id),
			unnamed: prepared.items.flatMap(({ change }) =>
				change.model === r.model && !judged.has(change.id) ? [change.id] : []
			)
		});
		if ('kind' in route) return stop(route);
		mode = { kind: 'approval', ...route };
	}
	return mode === undefined ? { guest } : { guest, mode };
});
