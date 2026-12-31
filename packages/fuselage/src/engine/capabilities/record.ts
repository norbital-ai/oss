// Record capabilities: current-row advice from the act's own admission. Locks, state moves and owned-parent locks are
// enforced by the native rules at commit; this module evaluates them in memory only to advise what a change may touch.
import { Effect } from 'effect';
import type {
	RecordCapabilities,
	RecordParentContext,
	RecordRestriction
} from '../../protocol/record-contracts.ts';
import type { Authority, Bindings, RowData } from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import { FuselageError, from_store } from '../../protocol/errors.ts';
import { layered, type EngineManifest } from '../manifest.ts';
import { SYSTEM } from '../../system/index.ts';
import { grant_sql, type Catalog, type JudgeEnv, type Pred } from '@norbital-ai/store';
import { admitMove, readPredicates, sync_owned } from '../access/authority.ts';
import { catalog_of, toPred } from '../access/pred.ts';
import { evaluate, judging } from '../query/eval.ts';
import { resolverOf } from '../query/reader.ts';
import { holders } from '../approvals/lock.ts';
import type { Write } from '../write/commit.ts';
import { k, opened, readRows, stateField, type Probe } from '../write/act.ts';

/** Whether a lock holds the row: without fields, for deletion; an update, for the fields it changes. */
const modelLock = Effect.fnUntraced(function* (
	env: JudgeEnv,
	m: EngineManifest,
	model: string,
	row: RowData,
	fields?: readonly string[]
): Effect.fn.Return<{ code: 'locked'; message: string; field: string } | null, FuselageError> {
	for (const { where, except } of Object.values(m.models[model]?.locks ?? {})) {
		const field =
			fields === undefined || (except?.length ?? 0) === 0
				? 'id'
				: fields.find((name) => !except?.includes(name));
		if (field !== undefined && evaluate(env, model, yield* toPred(m, model, where), row))
			return { code: 'locked', message: 'This record is locked and cannot be changed.', field };
	}
	return null;
});
/** The owned parents a child write would hold in their admitting states, and the predicate each must still meet. */
const ownedLocks = Effect.fnUntraced(function* (
	m: EngineManifest,
	cat: Catalog,
	writes: readonly Write[],
	pre: Map<string, RowData>
): Effect.fn.Return<
	{ child: string; parent: string; where: Pred; ids: string[] }[],
	FuselageError
> {
	const created = new Set(
		writes.filter((write) => write.op === 'create').map((write) => k(write.model, write.id))
	);
	const locks = new Map<string, { child: string; parent: string; where: Pred; ids: Set<string> }>();
	for (const write of writes)
		for (const [fk, one] of cat.models.get(write.model)?.one ?? []) {
			const relation = m.relationships[`${write.model}.${fk}`];
			const parent = one.targets[0];
			if (!relation?.owned || relation.inverse === undefined || parent === undefined) continue;
			const id = write.op === 'create' ? write.values[fk] : pre.get(k(write.model, write.id))?.[fk];
			if (typeof id !== 'string' || created.has(k(parent, id))) continue;
			const blocked = Object.values(m.models[parent]?.locks ?? {}).filter(
				(rule) => !rule.except?.includes(relation.inverse ?? '')
			);
			if (blocked.length === 0) continue;
			const key = `${parent}.${relation.inverse}`;
			const lock = locks.get(key) ?? {
				child: write.model,
				parent,
				where: {
					t: 'not' as const,
					of: {
						t: 'or' as const,
						of: yield* Effect.forEach(blocked, (rule) => toPred(m, parent, rule.where))
					}
				},
				ids: new Set<string>()
			};
			lock.ids.add(id);
			locks.set(key, lock);
		}
	return [...locks.values()].map((lock) => ({ ...lock, ids: [...lock.ids] }));
});

/**
 * Current-row advice from the act's own admission, for each of `ids` in order (`null`: absent or not readable): the
 * columns the caller's update arms name at the record's write path, its checks' verdict on the unchanged record (allow:
 * writable; approve: a proposal), and the model rules. A child opened under its parent is edited through the parent's
 * access point: the parent's permission on that relation gates it, judged once for every child. The rows, their scope,
 * their owned parents and the approvals holding them are each read once for all of `ids`.
 */
export const record_capabilities = Effect.fn('Fuselage.recordCapabilities')(function* (
	e: Probe,
	model: string,
	ids: readonly string[],
	authority: Authority,
	bindings: Bindings,
	/** The caller's read of each record (`viewRows`): the row as its generic views show it, or `null`. */
	viewed: (
		refs: readonly (readonly [model: string, id: string])[]
	) => Effect.Effect<readonly (RowData | null)[], EngineError>,
	parent?: RecordParentContext
): Effect.fn.Return<readonly (RecordCapabilities | null)[], EngineError> {
	const m = Object.hasOwn(SYSTEM.exposures, model) ? layered(e.manifest) : e.manifest,
		spec = m.exposures[model],
		stored = m.models[model],
		none = ids.map(() => null);
	if (stored === undefined || (spec === undefined && parent === undefined) || ids.length === 0)
		return none;
	const visible = yield* viewed(ids.map((id) => [model, id] as const));
	const seen = ids.flatMap((id, index) => {
		const row = visible[index];
		return row === null || row === undefined ? [] : [{ id, visible: row }];
	});
	if (seen.length === 0) return none;
	const cat = catalog_of(m),
		pre = yield* readRows(
			e.db,
			cat,
			seen.map(({ id }) => [model, id] as const)
		);
	// the stored row must be the revision the caller just read: a change between them may move it out of scope
	let current = seen.flatMap(({ id, visible }) => {
		const row = pre.get(k(model, id));
		return row === undefined ||
			typeof row['revision'] !== 'number' ||
			visible['revision'] !== row['revision']
			? []
			: [{ id, visible, row, revision: row['revision'] }];
	});
	const probe = { ...e, manifest: m };
	// the write path the record's fields sit at, the root whose arms and checks judge it, and under a parent its
	// relation's foreign key and the parent's permission on it
	let path = model,
		owner = model,
		nested:
			| {
					fk: string;
					owned: boolean;
					unlink: boolean;
					gate: 'allow' | 'approve' | 'refuse';
					reasons: readonly RecordRestriction[];
			  }
			| undefined;
	if (parent !== undefined) {
		const relation = cat.models.get(parent.model)?.many.get(parent.relation);
		if (relation?.child !== model) return none;
		const [parentCaps] = yield* record_capabilities(
			e,
			parent.model,
			[parent.id],
			authority,
			bindings,
			viewed
		);
		if (parentCaps === null || parentCaps === undefined) return none;
		const permission = parentCaps.fields[parent.relation];
		if (permission === undefined) return none;
		path = `${parent.model}.${parent.relation}`;
		// the child is read through the root's layer: that layer's scope in any query the caller holds (absent =
		// unscoped), never the child's own grant
		const predicates = readPredicates(authority, path);
		if (predicates !== undefined && predicates.length > 0 && current.length > 0) {
			const statement = yield* grant_sql(
				cat,
				model,
				{
					t: 'and',
					of: [
						{
							t: 'or',
							of: current.map(({ id, revision }): Pred => ({
								t: 'and',
								of: [
									{ t: 'cmp', field: 'id', op: 'eq', arg: { _tag: 'Lit', value: id } },
									{ t: 'cmp', field: 'revision', op: 'eq', arg: { _tag: 'Lit', value: revision } }
								]
							}))
						},
						{ t: 'or', of: predicates }
					]
				},
				{ resolve: resolverOf(bindings, authority), tz: bindings.tz }
			).pipe(Effect.mapError(from_store));
			const [admitted] = yield* e.db.read([statement]);
			const scoped = new Set(admitted?.rows.map((row) => row['id']));
			current = current.filter(({ id }) => scoped.has(id));
		}
		owner = parent.model;
		const relationship = m.relationships[`${model}.${relation.column}`];
		nested = {
			fk: relation.column,
			owned: relationship?.owned === true,
			unlink: relationship?.owned !== true && relationship?.optional === true,
			gate: permission.writable ? 'allow' : permission.proposal ? 'approve' : 'refuse',
			reasons: permission.reasons.filter((reason) => reason !== 'no_grant')
		};
		const { fk, owned } = nested;
		// a child of another parent is out of this path; an unowned free one may be linked
		current = current.filter(({ row }) => row[fk] === parent.id || (row[fk] == null && !owned));
	}
	const declared = m.exposures[owner]?.update?.columns ?? {};
	const arms = authority.models[owner]?.update ?? [];
	const covered = (at: string, field?: string) =>
		Object.hasOwn(declared, at) &&
		(authority.admin ||
			arms.some(
				(arm) =>
					Object.hasOwn(arm.columns, at) &&
					(field === undefined || (arm.columns[at]?.includes(field) ?? false))
			));
	// each record's owned-parent locks and the refs an approval may hold it by: the record and its owned parents
	const rows = yield* Effect.forEach(current, (entry) =>
		Effect.gen(function* () {
			const refs: (readonly [string, string])[] = [[model, entry.id]];
			for (const [fk, one] of cat.models.get(model)?.one ?? []) {
				const value = entry.row[fk];
				if (!m.relationships[`${model}.${fk}`]?.owned || typeof value !== 'string') continue;
				const target = one.targets[0];
				if (target === undefined)
					return yield* FuselageError.make(
						'invalid_spec',
						'admission',
						`The owned reference ${model}.${fk} has no target.`
					);
				refs.push([target, value]);
			}
			const locks = yield* ownedLocks(
				m,
				cat,
				[{ model, id: entry.id, op: 'update', set: {}, revision: entry.revision }],
				pre
			);
			return { ...entry, refs, locks };
		})
	);
	const parents = rows.flatMap(({ locks }) =>
		locks.flatMap((lock) => lock.ids.map((parent) => [lock.parent, parent] as const))
	);
	for (const [key, value] of yield* readRows(e.db, cat, parents)) pre.set(key, value);
	// the approval lock (lock.ts): an open request holding a record, or its owned parent, that the caller may not change
	const holding = (yield* holders(
		e.db,
		rows.flatMap(({ refs }) => refs),
		authority.actor,
		authority.preview?.by
	)).filter((h) => !h.eligible || h.readGuarded);
	const synced = sync_owned(m, model);
	const remote =
		synced === undefined
			? []
			: Object.keys(stored.fields).filter((field) => !synced.local.includes(field));
	// what the checks answer for each unchanged record, every record read and judged at once
	const verdicts = Effect.fnUntraced(function* (verb: 'update' | 'delete') {
		const of = rows.map(({ id }) => [id]);
		const kinds = yield* opened(probe, authority, bindings, model, verb, of);
		return new Map(of.map(([id], index) => [id, kinds[index]]));
	});
	const updates =
		nested === undefined && spec?.update !== undefined ? yield* verdicts('update') : undefined;
	const deletes =
		nested === undefined && spec?.delete !== undefined ? yield* verdicts('delete') : undefined;
	const env = judging(cat, bindings, authority),
		callerless = judging(cat, bindings);
	const state = stateField(m, model);
	const stateKind = state === undefined ? undefined : stored.fields[state];
	const advised = yield* Effect.forEach(rows, ({ id, visible, row, revision, refs, locks }) =>
		Effect.gen(function* () {
			const fk = nested?.fk;
			const freeLink = nested !== undefined && row[nested.fk] == null && !nested.owned;
			const deleteDeclared = nested === undefined ? spec?.delete !== undefined : !freeLink;
			const gate = nested?.gate ?? updates?.get(id) ?? 'refuse';
			const parentReasons = nested?.reasons ?? [];
			const granted = (field: string) =>
				freeLink
					? field === fk && covered(path)
					: field === fk
						? (nested?.unlink ?? false) && covered(path)
						: (declared[path]?.includes(field) ?? false) && covered(path, field);
			const restrictions: RecordRestriction[] = [];
			if (
				locks.some((lock) =>
					lock.ids.some((parent) => {
						const held = pre.get(k(lock.parent, parent));
						return held === undefined || !evaluate(callerless, lock.parent, lock.where, held);
					})
				)
			)
				restrictions.push('owned_parent_locked');
			if (
				holding.some((h) =>
					h.refs.some(([c, held]) => refs.some(([at, ref]) => at === c && ref === held))
				)
			)
				restrictions.push('under_approval');
			const transitions =
				stateKind?.kind === 'state' ? (stateKind.states[String(row[state ?? ''])]?.to ?? []) : [];
			const moves =
				state === undefined
					? []
					: transitions.filter((next) =>
							admitMove(authority, model, state, String(row[state]), next)
						);
			/** A field's or relation's advice: its own reasons, then the checks' verdict on the record. */
			const advise = (reasons: RecordRestriction[]) => ({
				writable: reasons.length === 0 && gate === 'allow',
				proposal: reasons.length === 0 && gate === 'approve',
				reasons: [...new Set(gate === 'allow' ? reasons : [...reasons, 'no_grant' as const])]
			});
			const fields: Record<string, ReturnType<typeof advise>> = {};
			for (const field of Object.keys(visible)) {
				if (
					stored.fields[field] === undefined &&
					stored.computed?.[field] === undefined &&
					m.relationships[`${model}.${field}`] === undefined
				)
					continue;
				const reasons = [...restrictions, ...parentReasons];
				if (!granted(field)) reasons.push('no_grant');
				if (remote.includes(field)) reasons.push('sync_owned');
				if (field !== fk && m.relationships[`${model}.${field}`]?.owned)
					reasons.push('owned_parent');
				if (field === state) {
					if ((yield* modelLock(env, m, model, row, [field])) !== null)
						reasons.push('state_locked');
					if (moves.length === 0)
						reasons.push(transitions.length === 0 ? 'state_locked' : 'no_grant');
				} else if ((yield* modelLock(env, m, model, row, [field])) !== null)
					reasons.push('state_locked');
				fields[field] = advise(reasons);
			}
			// the child layers declared under this path: each relation a change of the record may act on
			for (const at of Object.keys(declared)) {
				const relation = at.startsWith(`${path}.`) ? at.slice(path.length + 1) : '';
				if (relation === '' || relation.includes('.') || !cat.models.get(model)?.many.has(relation))
					continue;
				const reasons = [...restrictions, ...parentReasons];
				if (!covered(at)) reasons.push('no_grant');
				if ((yield* modelLock(env, m, model, row, [relation])) !== null)
					reasons.push('state_locked');
				fields[relation] = advise(reasons);
			}
			const advice = Object.values(fields);
			const updateReasons = [...restrictions, ...parentReasons];
			if (!advice.some((field) => field.writable)) updateReasons.push('no_grant');
			const deleteGate = nested?.gate ?? deletes?.get(id) ?? 'refuse';
			const deleteReasons = [...restrictions, ...parentReasons];
			if ((yield* modelLock(env, m, model, row)) !== null) deleteReasons.push('state_locked');
			if (!deleteDeclared || deleteGate !== 'allow') deleteReasons.push('no_grant');
			return {
				model,
				id,
				revision,
				fields,
				update: {
					allowed: updateReasons.length === 0,
					proposal: restrictions.length === 0 && advice.some((field) => field.proposal),
					reasons: [...new Set(updateReasons)]
				},
				delete: {
					allowed: deleteReasons.length === 0,
					proposal:
						deleteDeclared &&
						deleteGate === 'approve' &&
						deleteReasons.every((reason) => reason === 'no_grant'),
					reasons: [...new Set(deleteReasons)]
				},
				moves: state !== undefined && fields[state]?.writable ? { [state]: moves } : {},
				proposal_moves:
					state !== undefined && fields[state]?.proposal ? { [state]: transitions } : {}
			};
		})
	);
	const byId = new Map(advised.map((capabilities) => [capabilities.id, capabilities]));
	return ids.map((id) => byId.get(id) ?? null);
});
