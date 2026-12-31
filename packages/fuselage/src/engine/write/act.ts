// The act planner, in rule order: decode → the records named and the columns admitted per write path → observed-revision
// checks → the policies' checks on the submitted trees → the staged rows (every act of a batch stages before any plans
// on) → batched per-verb callbacks → defaults and model rules → the approval route → the planned commit, which
// `Callables.acts` commits in one statement.
// sql-inline: the act statement is built from what a workspace declares; nothing describes it against a schema yet
import { Effect, Predicate, Schema } from 'effect';
import { type Catalog } from '@norbital-ai/store';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import { message_text } from '../../decl/errors/refusal.ts';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { SYSTEM } from '../../system/index.ts';
import { admitMove } from '../access/authority.ts';
import { catalog_of } from '../access/pred.ts';
import { LIMITS, utf8Bytes, type InputPath, type Outcome, type RowData } from '../contracts.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import { unwritableFile } from '../decision.ts';
import { cyclic, teamGraph } from '../identity/graph.ts';
import { membershipModels, membershipWriter } from '../identity/teams.ts';
import type { EngineError } from '../errors.ts';
import { embedQueued, embedWrites } from '../integrations/embed.ts';
import { layered } from '../manifest.ts';
import { coalescing, memo_reads } from '../query/engine.ts';
import { writerOf } from '../runs/queue.ts';
import type { ActRequest, PlannedCommit } from '../services.ts';
import { approvable } from '../approvals/lock.ts';
import { admit, heldBy } from './admit.ts';
import { erase } from './erase.ts';
import { Flattener, layerSel, modelKey, type Item, type Sel } from './flatten.ts';
import { importPlan, importRefs, type ImportPlan } from './import.ts';
import { prepareChanges } from './prepare.ts';
import { routeChanges } from './route.ts';
import { readableBy, readHeldBases, readRows, resolveUpserts, writableBy } from './rows.ts';
import {
	actionOf,
	carried,
	jsonArray,
	k,
	missing_record,
	named,
	refused,
	stateField,
	syncOwnership,
	type ActRows,
	type Admitted,
	type PlanInput,
	type Planned,
	type ReadVisibility,
	type Staging,
	type StoppedPlan,
	type Taker,
	type WriteEngine
} from './shared.ts';
import { capturePiece } from '../db/captured.ts';
import { EMAIL_CHANGE_PREFIX } from '../identity/members.ts';
import { type Chain, GATED, minter, type Fingerprint } from './sql.ts';
import { indexChanges, materializeChanges } from './validate.ts';

export type { ActRequest } from '../services.ts';
export {
	answerOf,
	guestFailure,
	hasCallback,
	k,
	refused,
	stateField,
	treeSelect,
	writeTree,
	type Admitted,
	type ApprovalHook,
	type CarriedWrite,
	type HeldRecord,
	type Need,
	type Probe,
	type Staging,
	type Taker,
	type Verb,
	type WriteEngine
} from './shared.ts';
export { dry_run, readRows, storedTrees, transformBridge, wireRows } from './rows.ts';
export { delete_verdict, judge, mayUpdate, opened } from './admit.ts';
export { pureVectors } from './validate.ts';

const Rows = Schema.Array(Schema.Json);

/**
 * Stages one act (a generated verb), or answers the outcome that stops it; its `plan` plans the rest into its mode's
 * sink. `Callables.acts` stages every act of a batch before planning any, and commits what they plan, so a verb answers
 * alike whoever calls it.
 */
export const stage = Effect.fn('Fuselage.stage')(function* (
	e: WriteEngine,
	r: ActRequest
): Effect.fn.Return<Outcome | Staging<Outcome>, EngineError> {
	let took = false;
	const take: Taker = (severity, event, attributes) =>
		Effect.gen(function* () {
			took = true;
			if (e.log === undefined) return;
			yield* e.log.emit(severity, event, { callable: `${r.model}.${r.verb}`, ...attributes });
		});
	const settled = Effect.fnUntraced(function* (o: Outcome) {
		if (took || e.log === undefined || (o.kind !== 'refused' && o.kind !== 'conflict')) return o;
		const code = o.kind === 'refused' ? o.code : 'conflict',
			// nobody refused it: the workspace's own code threw
			threw = o.kind === 'refused' && o.code === 'internal';
		yield* e.log.emit(threw ? 'error' : 'warn', 'act.refused', {
			callable: `${r.model}.${r.verb}`,
			code,
			...(threw ? { message: o.message.slice(0, 500) } : {})
		});
		return o;
	});
	const staged = yield* r.verb === 'erase' ? erase(e, r, take) : pipeline(e, r);
	if ('kind' in staged) return yield* settled(staged);
	return {
		rows: staged.rows,
		...(staged.plannedRows === undefined ? {} : { plannedRows: staged.plannedRows }),
		plan: (siblings) => Effect.flatMap(staged.plan(siblings), settled)
	};
});

/** Plans one act alone into its mode's sink, or answers the outcome that stops it. */
export const act = Effect.fn('Fuselage.act')(function* (e: WriteEngine, r: ActRequest) {
	const staged = yield* stage(e, r);
	return 'kind' in staged ? staged : yield* staged.plan([]);
});

const pipeline = Effect.fn('Fuselage.pipeline')(function* (
	engine: WriteEngine,
	r: ActRequest
): Effect.fn.Return<Outcome | Staging<Outcome>, EngineError> {
	const e = {
		...engine,
		...(Object.hasOwn(SYSTEM.exposures, r.model) ? { manifest: layered(engine.manifest) } : {})
	};
	const m = e.manifest,
		cat = catalog_of(m),
		b = r.bindings;
	const { sync, sink, pending, carriedBy } = r.mode;
	const auth = r.authority;
	const spec = m.exposures[r.model];
	if (spec === undefined)
		return yield* Effect.fail(
			FuselageError.make('unknown_model', 'decode', `unknown model '${r.model}'`)
		);
	const sel: Sel | undefined = sync
		? { columns: sync.fields }
		: // what a callback carries is the workspace's own, held for approval or not: no writer's fields bound it
			carriedBy !== undefined
			? 'any'
			: r.verb === 'update'
				? spec.update && layerSel(m, cat, spec.update.columns, 'update', r.model)
				: r.verb === 'delete'
					? spec.delete && { columns: [] }
					: spec.create && layerSel(m, cat, spec.create.columns, 'create', r.model);
	const key0 = modelKey(m, r.model);
	const byId = r.verb === 'upsert';
	if (
		sel === undefined ||
		(r.verb === 'upsert' &&
			(r.on_conflict === undefined || (sync === undefined && spec.update === undefined))) ||
		(r.verb === 'import' && key0.length === 0)
	)
		return refused('forbidden', `${r.model} does not accept ${r.verb}.`);
	let imp: ImportPlan | undefined;
	if (r.verb === 'import') {
		if (
			!auth.admin &&
			(auth.models[r.model]?.create.length ?? 0) === 0 &&
			(auth.models[r.model]?.update.length ?? 0) === 0
		)
			return refused('forbidden', 'You may not make this change.');
		const planned = yield* importPlan(m, r.model, r.input, key0);
		if ('kind' in planned) return planned;
		const refs = yield* importRefs(e.db, m, cat, r.model, planned.rows, auth, b);
		if ('kind' in refs) return refs;
		imp = { ...planned, rows: refs };
	}
	const mint = minter(r.invocationId, b.now);
	const f = new Flattener(m, cat, mint);
	const inputs = imp?.rows ?? (Schema.is(Rows)(r.input) ? r.input : undefined);
	if (inputs === undefined)
		return refused('invalid_input', `${r.model}.${r.verb} takes an array of rows.`);
	let inputBytes = 2;
	for (const [index, input] of inputs.entries()) {
		inputBytes += utf8Bytes(JSON.stringify(input)) + (index === 0 ? 0 : 1);
		if (inputBytes > LIMITS.act.inputBytes)
			return refused(
				'overflow',
				`An act writes at most ${LIMITS.act.inputBytes / 1_048_576} MiB of input; split the work into smaller acts.`
			);
	}
	if (inputs.length > LIMITS.act.rows)
		return refused(
			'overflow',
			`An act writes at most ${LIMITS.act.rows} rows; split the work into smaller acts.`
		);
	if (byId) {
		const invalid = inputs.findIndex((x) => !Predicate.isObject(x));
		if (invalid >= 0) return refused('invalid_input', 'Expected an object.', [invalid]);
		const badId = inputs.findIndex(
			(x) => Predicate.isObject(x) && x['id'] !== undefined && typeof x['id'] !== 'string'
		);
		if (badId >= 0) return refused('invalid_input', 'Expected an id.', [badId, 'id']);
	}
	const upserted: (string | null)[] = [];
	const onFile = byId
		? yield* readRows(
				e.db,
				cat,
				inputs.flatMap((x) =>
					Predicate.isObject(x) && typeof x['id'] === 'string' ? [[r.model, x['id']] as const] : []
				)
			)
		: new Map<string, RowData>();
	const missing = byId
		? inputs.findIndex(
				(x) =>
					Predicate.isObject(x) && x['id'] !== undefined && !onFile.has(k(r.model, String(x['id'])))
			)
		: -1;
	if (missing >= 0 && sync === undefined)
		return refused('not_found', `No ${r.model} has this id.`, [missing, 'id']);
	inputs.forEach((x, i) => {
		const path = [i];
		if (
			r.verb === 'create' &&
			Predicate.isReadonlyObject(x) &&
			!Array.isArray(x) &&
			x['id'] !== undefined
		) {
			const { id, ...row } = x;
			if (typeof id === 'string' && UUID_PATTERN.test(id))
				f.create(r.model, sel, row, path, undefined, undefined, id);
			else
				f.problems.push({
					path: [...path, 'id'],
					message: 'a created row names a uuid it minted (new_id)'
				});
		} else if (r.verb === 'create') f.create(r.model, sel, x, path);
		else if (imp !== undefined)
			f.create(r.model, sel, x, path, undefined, {
				on: key0,
				on_conflict: imp.on_conflict === 'update' ? 'update' : 'keep'
			});
		else if (
			byId &&
			r.on_conflict !== undefined &&
			Predicate.isReadonlyObject(x) &&
			!Array.isArray(x)
		) {
			const { id, ...row } = x;
			if (typeof id !== 'string') {
				const at = f.items.length;
				f.create(
					r.model,
					sel,
					row,
					path,
					undefined,
					key0.length === 0 ? undefined : { on: key0, on_conflict: r.on_conflict }
				);
				upserted.push(f.items[at]?.change.id ?? null);
			} else {
				upserted.push(id);
				if (sync !== undefined && !onFile.has(k(r.model, id)))
					f.create(r.model, sel, row, path, undefined, undefined, id);
				else if (r.on_conflict === 'update')
					f.update(
						r.model,
						sync === undefined && spec.update !== undefined
							? layerSel(m, cat, spec.update.columns, 'update', r.model)
							: sel,
						id,
						row,
						r.observed?.[id] ?? null,
						path
					);
			}
		} else {
			if (!Predicate.isObject(x)) {
				f.problems.push({ path, message: 'expected an object' });
				return;
			}
			const target = x['target'];
			const observed = r.observed?.[String(target)] ?? null;
			if (r.verb === 'update') f.update(r.model, sel, target, x['set'], observed, path);
			else f.delete(r.model, target, observed, path);
		}
	});
	sync?.deletes.forEach((id, i) => f.delete(r.model, id, null, ['deletes', i]));
	const [first] = f.problems;
	if (first !== undefined) {
		return refused(
			'invalid_input',
			f.problems.map((p) => `${p.path.join('.') || 'input'}: ${p.message}`).join('; '),
			first.path
		);
	}
	if (m.workspace.memberships && !membershipWriter(auth.actor, auth.admin)) {
		const protectedModels = membershipModels(m.workspace);
		const touched = f.items.find((item) => protectedModels.includes(item.change.model));
		if (touched)
			return refused(
				'forbidden',
				'Only an administrator or a membership automation can change grants.',
				touched.change.path
			);
	}
	const teams = f.items.filter((item) => item.change.model === 'sys_team');
	const [team] = teams;
	if (team !== undefined) {
		if (!auth.admin)
			return refused('forbidden', 'Only an administrator can change teams.', team.change.path);
		// ponytail: the remembered graph; a cycle closed from two activations at once passes, and every walk of the graph ends on one
		const parents = new Map(
			Object.entries((yield* teamGraph(e.db)).teams).map(([id, t]) => [id, t.parent])
		);
		for (const { change: c } of teams) {
			if (c.op === 'delete') continue;
			const row = c.op === 'update' ? c.set : c.values;
			const parent = row['parent'];
			if (typeof parent === 'string' || parent === null) parents.set(named(c), parent);
			if (Object.hasOwn(row, 'policies')) {
				const policies = row['policies'];
				if (!Array.isArray(policies) || policies.length > 1)
					return refused(
						'invalid_input',
						'A team may hold at most one policy; compose policies with extends in source.',
						[...c.path, 'policies']
					);
				for (const policy of policies) {
					const spec = typeof policy === 'string' ? m.policies[policy] : undefined;
					if (spec === undefined)
						return refused(
							'invalid_input',
							`Policy '${String(policy)}' is not declared in source.`,
							[...c.path, 'policies']
						);
					if (spec.audience !== 'member' && spec.audience !== 'kiosk')
						return refused(
							'invalid_input',
							`Policy '${policy}' has audience '${spec.audience}'; teams may hold only 'member' or 'kiosk' policies.`,
							[...c.path, 'policies']
						);
				}
			}
		}
		const looped = teams.find(
			({ change: c }) => c.op !== 'delete' && cyclic((id) => parents.get(id), named(c))
		);
		if (looped !== undefined)
			return refused('invalid_input', 'A team cannot sit under itself.', [
				...looped.change.path,
				'parent'
			]);
	}
	const owned = syncOwnership(m, r, f.items);
	if (owned !== null) return owned;
	if (f.items.length > LIMITS.changesPerAct)
		return refused('overflow', `An act writes at most ${LIMITS.changesPerAct} rows.`);
	const own = yield* memo_reads(yield* coalescing(e.db));
	const matching = f.items.some((item) => item.change.op === 'upsert')
		? resolveUpserts(
				own,
				m,
				f.items.filter((i) => i.change.op === 'upsert')
			)
		: Effect.succeed(new Map<Item, RowData>());
	const [matched, pruneIds] = yield* Effect.all(
		[matching, imp?.prune === undefined ? Effect.succeed([]) : imp.prune(own, auth, b, f.items)],
		{ concurrency: 'unbounded' }
	);
	if (imp?.prune !== undefined) {
		const ids = pruneIds;
		if (!Array.isArray(ids)) return ids;
		for (const id of ids) f.delete(r.model, id, null, ['prune']);
	}
	const visibility = new Map<string, boolean>();
	const writable = new Map<string, boolean>();
	const scopeTables = new Set<string>();
	const scope: ReadVisibility = {
		authority: auth,
		bindings: b,
		visibility,
		writable,
		fingerprints: [],
		tables: scopeTables
	};
	const pre = yield* readRows(
		own,
		cat,
		[
			...f.items
				.filter((i) => i.change.op === 'update' || i.change.op === 'delete')
				.map((i) => [i.change.model, i.change.id] as const),
			...f.items.flatMap((i) =>
				i.change.op === 'upsert' &&
				i.change.on.length === 1 &&
				i.change.on[0] === 'id' &&
				typeof i.change.values['id'] === 'string'
					? [[i.change.model, i.change.values['id']] as const]
					: []
			),
			...[...matched].map(([item, row]) => [item.change.model, String(row['id'])] as const),
			...(r.on_conflict === 'keep'
				? [...onFile.values()].map((row) => [r.model, String(row['id'])] as const)
				: []),
			...f.items.flatMap((i) => i.refs.map((x) => [x.to, x.id] as const))
		],
		scope
	);
	// One pass over the act, then touch only children of a remapped parent. Flat imports
	// never allocate an index. A temporary id is meaningful only within its model.
	let children: Map<string, Item[]> | undefined;
	if (matched.size > 0) {
		for (const child of f.items) {
			if (!child.parent) continue;
			const key = k(child.parent.model, child.parent.id);
			children ??= new Map();
			const siblings = children.get(key);
			if (siblings) siblings.push(child);
			else children.set(key, [child]);
		}
	}
	for (const [item, row] of matched) {
		const id = String(row['id']);
		pre.set(k(item.change.model, id), row);
		if (byId && item.change.model === r.model && item.parent === undefined) {
			const index = typeof item.change.path[0] === 'number' ? item.change.path[0] : 0;
			upserted[index] = id;
			onFile.set(k(r.model, id), row);
		}
		if (item.change.op === 'upsert') {
			const previous = item.change.id;
			item.change.id = id;
			for (const child of children?.get(k(item.change.model, previous)) ?? []) {
				if (!child.parent) continue;
				const { fk } = child.parent;
				child.parent.id = id;
				if (child.change.op !== 'delete')
					child.change =
						child.change.op === 'update'
							? { ...child.change, set: { ...child.change.set, [fk]: id } }
							: { ...child.change, values: { ...child.change.values, [fk]: id } };
			}
		}
	}
	for (const [key, row] of pending ?? [])
		if (!pre.has(key)) {
			pre.set(key, row);
			visibility.set(key, true);
			for (const verb of ['update', 'delete'] as const) writable.set(k(verb, key), true);
		}
	const readable = (c: string, row: RowData) => readableBy(auth, c, row, visibility);
	if (byId && r.on_conflict === 'keep')
		for (const id of upserted) {
			if (id === null) continue;
			const row = onFile.get(k(r.model, id));
			if (row === undefined) continue;
			if (!readable(r.model, row)) return missing_record();
			if (!auth.admin && (auth.models[r.model]?.update.length ?? 0) === 0)
				return refused('forbidden', 'You may not make this change.');
		}
	for (const it of f.items) {
		const c = it.change;
		const row = pre.get(k(c.model, named(c)));
		const nested = it.parent !== undefined;
		const verb =
			c.op === 'delete' ? 'delete' : actionOf(c, pre) === 'update' ? 'update' : undefined;
		if (verb !== undefined) {
			if (row === undefined || (!nested && !readable(c.model, row))) return missing_record(c.path);
			if (
				!nested &&
				(auth.models[c.model]?.[verb].length ?? 0) > 0 &&
				!writableBy(auth, verb, c.model, row, writable)
			) {
				// outside what a policy that grants this write reads: the same words as outside its `where`
				const key = auth.models[c.model]?.[verb].find(({ refuse }) => refuse !== undefined)?.refuse;
				return key === undefined
					? refused('forbidden', 'You may not change this record.', c.path)
					: { ...refused('refused', message_text(m.messages, key), c.path), key };
			}
			if (
				it.belongs === 'parent' &&
				(it.parent === undefined || row[it.parent.fk] !== it.parent.id)
			)
				return refused('not_found', 'The record does not belong here.', c.path);
		}
		for (const ref of it.refs) {
			const target = pre.get(k(ref.to, ref.id));
			if (target === undefined || !readable(ref.to, target))
				return refused(
					'not_found',
					`No readable ${ref.to} has this id: whoever writes this link must be able to read it.`,
					[...c.path, ref.field]
				);
		}
		const state = stateField(m, c.model);
		const next = c.op === 'update' ? c.set[state ?? ''] : undefined;
		if (
			!auth.admin &&
			!nested &&
			state !== undefined &&
			typeof next === 'string' &&
			row !== undefined &&
			!admitMove(auth, c.model, state, String(row[state]), next)
		)
			return refused('forbidden', `You may not move ${state} to '${next}'.`, [...c.path, state]);
	}
	const admitted = auth.admin ? undefined : admit(cat, auth, r.model, f.items, pre);
	if (admitted !== undefined && 'kind' in admitted) return admitted;
	// (an agent may name a file that is not there, so an administrator's own writes alone go unjudged)
	if (
		(!auth.admin || auth.agent !== undefined) &&
		sync === undefined &&
		(auth.actor.kind === 'member' || auth.actor.kind === 'visitor' || auth.actor.kind === 'api_key')
	) {
		const fileIds = (v: Json | undefined) =>
			(jsonArray(v) ? v : [v]).flatMap((x) =>
				Predicate.isObject(x) && typeof x['id'] === 'string' ? [x['id']] : []
			);
		// every file the act newly names, judged together
		const newFiles: { readonly id: string; readonly owner: string; readonly path: InputPath }[] =
			[];
		for (const it of f.items) {
			const c = it.change;
			if (c.op === 'delete') continue;
			const values = c.op === 'update' ? c.set : c.values;
			const row = pre.get(k(c.model, named(c)));
			for (const [name, fieldSpec] of Object.entries(m.models[c.model]?.fields ?? {})) {
				if (fieldSpec.kind !== 'file' || values[name] === undefined) continue;
				const kept = new Set(fileIds(row?.[name]));
				for (const id of fileIds(values[name]))
					if (!kept.has(id))
						newFiles.push({ id, owner: `${c.model}.${name}`, path: [...c.path, name] });
			}
		}
		if (newFiles.length > 0) {
			if (e.read === undefined)
				return yield* Effect.fail(
					FuselageError.make('internal', 'admission', 'A file write needs the caller reader.')
				);
			const unwritable = yield* unwritableFile(
				{ manifest: m, db: own, read: e.read, authority: auth, bindings: b },
				newFiles
			);
			if (unwritable !== undefined)
				return refused(
					'not_found',
					'No file of yours, or that you can read, has this id.',
					unwritable.path
				);
		}
	}
	const moved: { item: Item; c: string; id: string; seen: number; now: number; update: boolean }[] =
		[];
	for (const it of f.items) {
		const c = it.change;
		const row = pre.get(k(c.model, named(c)));
		if (row === undefined) continue;
		const seen =
			c.op === 'update' || c.op === 'delete' ? (c.revision ?? r.observed?.[c.id] ?? null) : null;
		if (seen === null || seen === row['revision']) continue;
		if (typeof row['revision'] !== 'number' || seen > row['revision'] || !UUID_PATTERN.test(c.id))
			return { kind: 'conflict', records: [{ model: c.model, id: c.id }] };
		moved.push({
			item: it,
			c: c.model,
			id: c.id,
			seen,
			now: row['revision'],
			update: c.op === 'update'
		});
	}
	const movedFields: NonNullable<PlannedCommit['moved']>[number][] = [];
	if (moved.length > 0) {
		const [derived] = yield* own.read([
			{
				text: `SELECT x.c, x.id, (SELECT coalesce(jsonb_agg(DISTINCT f), '[]'::jsonb) FROM fus_history h
				CROSS JOIN jsonb_object_keys(h.changes) f WHERE h.collection = x.c AND h.record = x.id::uuid
				AND h.revision > x.seen AND h.revision <= x.cur AND h.cause <> 'derived' AND h.op = 'update') AS fields
			FROM jsonb_to_recordset($1::jsonb) AS x(c text, id text, seen int, cur int, update boolean)
			WHERE (SELECT count(*) FROM fus_history h WHERE h.collection = x.c AND h.record = x.id::uuid
				AND h.revision > x.seen AND h.revision <= x.cur
				AND (h.cause = 'derived' OR (x.update AND h.op = 'update'))) = x.cur - x.seen`,
				params: [
					JSON.stringify(
						moved.map(({ c, id, seen, now, update }) => ({ c, id, seen, cur: now, update }))
					)
				]
			}
		]);
		const accepted = new Map(
			(derived?.rows ?? []).map((row) => [
				k(String(row['c']), String(row['id'])),
				Array.isArray(row['fields']) ? row['fields'].map(String) : []
			])
		);
		const stale = moved.find(({ c, id }) => !accepted.has(k(c, id)));
		if (stale !== undefined)
			return { kind: 'conflict', records: [{ model: stale.c, id: stale.id }] };
		for (const { item, now, c, id } of moved) {
			if (item.change.op === 'update' || item.change.op === 'delete')
				item.change = { ...item.change, revision: now };
			const fields = accepted.get(k(c, id)) ?? [];
			if (fields.length > 0) movedFields.push({ model: c, id, fields });
		}
	}
	const heldBases =
		sync !== undefined && approvable(m, cat).has(r.model)
			? yield* readHeldBases(
					own,
					cat,
					r.model,
					f.items.flatMap((i) => (i.change.op === 'update' ? [i.change.id] : []))
				)
			: undefined;
	if (heldBases !== undefined && heldBases.size > 0) scopeTables.add('fus_approvals');
	const staged = yield* plan(
		e,
		r,
		cat,
		f.items,
		pre,
		imp,
		byId ? upserted : undefined,
		own,
		visibility,
		admitted,
		scope.fingerprints,
		scopeTables,
		heldBases
	);
	if ('outcome' in staged) return staged.outcome;
	return {
		rows: staged.rows,
		...(staged.plannedRows === undefined ? {} : { plannedRows: staged.plannedRows }),
		plan: Effect.fn('Fuselage.planStaged')(function* (
			siblings: readonly ActRows[]
		): Effect.fn.Return<Outcome, EngineError> {
			const planned = yield* staged.plan(siblings);
			if ('outcome' in planned) return planned.outcome;
			sink(movedFields.length === 0 ? planned : { ...planned, moved: movedFields });
			const records = planned.commit.writes.map((w) => ({
				model: w.model,
				id: w.id,
				revision: w.op === 'create' ? 1 : w.revision + 1
			}));
			const request =
				planned.commit.mode?.kind === 'approval'
					? planned.commit.mode.request_id
					: planned.commit.mode?.kind === 'resubmit' && planned.commit.mode.pending
						? planned.commit.mode.request
						: undefined;
			return request === undefined
				? {
						kind: 'committed' as const,
						output: planned.commit.output,
						records,
						...(planned.commit.unchanged === undefined
							? {}
							: { unchanged: planned.commit.unchanged })
					}
				: { kind: 'pending_approval' as const, request_id: request, records };
		})
	};
});

const plan = Effect.fn('Fuselage.plan')(function* (
	e: WriteEngine,
	r: ActRequest,
	cat: Catalog,
	submitted: readonly Item[],
	pre: Map<string, RowData>,
	imp?: ImportPlan,
	upserted?: (string | null)[],
	own: TenantDb = e.db,
	visibility: Map<string, boolean> = new Map<string, boolean>(),
	admitted?: Admitted,
	seen: readonly Fingerprint[] = [],
	seenTables: ReadonlySet<string> = new Set(),
	heldBases?: ReadonlyMap<string, RowData>
): Effect.fn.Return<StoppedPlan | Staging<Planned>, EngineError> {
	const context: PlanInput = {
		e,
		r,
		cat,
		submitted,
		pre,
		imp,
		own,
		visibility,
		admitted,
		held: heldBy(own, r.authority.actor, r.authority.preview?.by),
		...(heldBases === undefined ? {} : { heldBases })
	};
	const staged = yield* prepareChanges(context);
	if ('outcome' in staged) return staged;
	const finish = Effect.fn('Fuselage.planPrepared')(function* (
		siblings: readonly ActRows[]
	): Effect.fn.Return<Planned, EngineError> {
		const prepared = yield* staged.plan(siblings);
		if ('outcome' in prepared) return prepared;
		const draft = yield* materializeChanges(context, prepared);
		if ('outcome' in draft) return draft;
		const routed = yield* routeChanges(context, prepared, draft);
		if ('outcome' in routed) return routed;
		const indexed = yield* indexChanges(context, draft.writes, routed.guest);
		if (typeof indexed !== 'boolean') return indexed;
		const guest = indexed,
			m = e.manifest,
			auth = r.authority,
			b = r.bindings;
		const { unchanged, report } = draft,
			{ mode } = routed;
		const writes = mode?.kind === 'approval' && r.verb === 'delete' ? [] : draft.writes;
		const { importRows, upsertOutput, readTables, guestTables, fingerprints, sysUser } = prepared,
			{ sync } = r.mode;
		const resolvedImportIndices = new Set(importRows.map((row) => row.index));
		const stop = (outcome: Outcome): StoppedPlan => ({ guest, outcome });
		const embed = embedWrites(
			m,
			writes.map(({ write, item }) =>
				carried(r, item) ? { ...write, carried: true as const } : write
			)
		);
		const plain = embed.writes;
		const queued = embed.stale
			? [embedQueued(minter(`${r.invocationId}:embed`, b.now)(), b.now)]
			: [];
		if (utf8Bytes(JSON.stringify(plain)) > LIMITS.changeSetBytes)
			return stop(refused('overflow', 'The change is too large for one act.'));
		// Lock only tables participating in callback/verdict/visibility read fingerprints; write-only tables rely on
		// row-level locks + revision CAS (and PostgreSQL's implicit ROW EXCLUSIVE, which conflicts with any
		// concurrent reader's SHARE ROW EXCLUSIVE). Because plain writers do not unconditionally take
		// per-record advisory locks, fingerprinted tables keep SHARE ROW EXCLUSIVE for full phantom safety.
		const tables = [...new Set([...readTables, ...seenTables])].sort();
		const emailChangedIds = new Set((sysUser?.emailChanges ?? []).map((ch) => ch.userId));
		const effectiveUnchanged =
			emailChangedIds.size === 0
				? unchanged
				: unchanged.filter((u) => !(u.model === 'sys_user' && emailChangedIds.has(u.id)));
		const sysUserPieces =
			sysUser === undefined ||
			(!sysUser.needsAdminGuard &&
				sysUser.deactivatedIds.length === 0 &&
				sysUser.emailChanges.length === 0)
				? undefined
				: (c: Chain) => {
						if (sysUser.needsAdminGuard)
							c.assert(
								`NOT ${GATED} OR EXISTS (SELECT 1 FROM sys_user u LEFT JOIN allp a ON a.c = 'sys_user' AND a.id = u.id WHERE coalesce((a.n->>'admin')::boolean, u.admin) AND coalesce((a.n->>'active')::boolean, u.active))`,
								'last_admin',
								'The workspace must keep an active administrator.'
							);
						for (const [i, id] of sysUser.deactivatedIds.entries()) {
							c.cte(
								`sys_user_push_${i}`,
								`DELETE FROM fus_push_subscriptions WHERE ${GATED} AND "user" = ${c.p(id)}`
							);
							c.cte(
								`sys_user_notify_${i}`,
								`DELETE FROM fus_conversation_notify WHERE ${GATED} AND member = ${c.p(id)}`
							);
							// reactivated, they sign in again: a session on a device they no longer hold never comes back
							capturePiece(
								c,
								`sys_user_sessions_${i}`,
								'sys_session',
								`DELETE FROM sys_session WHERE ${GATED} AND "user" = ${c.p(id)}`
							);
						}
						for (const [i, ch] of sysUser.emailChanges.entries()) {
							const key = `${EMAIL_CHANGE_PREFIX}${ch.userId}`;
							if (ch.kind === 'cancel') {
								c.cte(
									`sys_user_email_${i}`,
									`DELETE FROM sys_config WHERE ${GATED} AND key = ${c.p(key)} RETURNING key`
								);
							} else {
								c.assert(
									`NOT ${GATED} OR NOT EXISTS (SELECT 1 FROM sys_user WHERE lower(email) = ${c.p(ch.email.toLowerCase())} AND id <> ${c.p(ch.userId)})`,
									'email_taken',
									'Another member already uses this email address.'
								);
								c.cte(
									`sys_user_email_${i}`,
									`INSERT INTO sys_config (key, value) SELECT ${c.p(key)}, ${c.p(ch.payload)} WHERE ${GATED} ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING key`
								);
							}
						}
					};
		const pieces =
			sync !== undefined && sysUserPieces !== undefined
				? (c: Chain, rows: string) => {
						sync.pieces(c, rows);
						sysUserPieces(c);
					}
				: sync !== undefined
					? sync.pieces
					: sysUserPieces;
		const advisory = sysUser?.needsAdminGuard ? (['sys_user.admins'] as const) : undefined;
		const emailDeliveries = (sysUser?.emailChanges ?? []).flatMap((ch) =>
			ch.kind === 'request'
				? [{ userId: ch.userId, email: ch.email, tokenSecret: ch.tokenSecret }]
				: []
		);
		const lock =
			tables.length > 0
				? {
						tables,
						mode: 'SHARE ROW EXCLUSIVE' as const,
						...(advisory === undefined ? {} : { advisory })
					}
				: advisory !== undefined
					? { advisory }
					: undefined;
		return {
			guest,
			commit: {
				now: b.now,
				today: b.today,
				actor: auth.actor,
				...(auth.preview === undefined ? {} : { previewBy: auth.preview.by }),
				writer: writerOf(r.authority),
				writes: plain,
				runs: queued,
				output:
					upserted ??
					(r.verb === 'upsert'
						? upsertOutput
						: imp !== undefined
							? {
									rows: [
										...importRows,
										...report.filter(
											(row) => row.index === null || !resolvedImportIndices.has(row.index)
										)
									].sort((a, b) => (a.index ?? Infinity) - (b.index ?? Infinity))
								}
							: null),
				...(plain.length === 0 && effectiveUnchanged.length > 0
					? { unchanged: effectiveUnchanged }
					: {}),
				...(mode === undefined ? {} : { mode }),
				...((r.on_conflict === 'keep' || imp?.on_conflict === 'keep') &&
				plain.some((w) => w.op === 'create')
					? { kept: true as const }
					: {}),
				...(r.restored === undefined ? {} : { restored: [{ model: r.model, ...r.restored }] }),
				...(fingerprints.length > 0 || seen.length > 0
					? { fingerprints: [...fingerprints, ...seen] }
					: {}),
				...(pieces === undefined ? {} : { pieces })
			},
			...(lock === undefined ? {} : { lock }),
			...(guestTables.size === 0 ? {} : { reads: [...guestTables] }),
			...(emailDeliveries.length === 0 ? {} : { emailChanges: emailDeliveries })
		};
	});
	return {
		rows: staged.rows,
		...(staged.plannedRows === undefined ? {} : { plannedRows: staged.plannedRows }),
		plan: finish
	};
});
