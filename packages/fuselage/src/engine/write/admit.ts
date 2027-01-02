// Write admission and policy verdict evaluation: column-level grants, guest verdicts, probes, and submitted-change inputs.
import { Effect, Predicate, Schema } from 'effect';
import {
	canonical,
	grant_sql,
	standing,
	type Catalog,
	type JudgeEnv,
	type Pred,
	type SelectIR,
	isJsonList,
	isJsonObject
} from '@norbital-ai/store';
import { MessageValues, message_text } from '../../decl/errors/refusal.ts';
import type { Json } from '../../decl/values.ts';
import { FuselageError, from_store } from '../../protocol/errors.ts';
import { SYSTEM } from '../../system/index.ts';
import { PERSONAL_CONNECTIONS } from '../access/authority.ts';
import { resolveVerdictJoin, type ArmOutcome } from '../access/policy.kernel.ts';
import { catalog_of } from '../access/pred.ts';
import { evaluate, judging } from '../query/eval.ts';
import { resolverOf } from '../query/reader.ts';
import { ApprovalRoute } from '../../protocol/approval-flow.ts';
import { compareFlows, stepGates } from '../approvals/snapshot.ts';
import { approvable, holders, type Holder } from '../approvals/lock.ts';
import { teamGraph, teamPolicies } from '../identity/graph.ts';
import { LIMITS, type Authority, type Bindings, type Outcome, type RowData } from '../contracts.ts';
import { storedChanges } from '../db/stored.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import { layered, type EngineManifest } from '../manifest.ts';
import { admitAct, needsOf, type Judged, type Need, type Weighed } from './admission.kernel.ts';
import { layerPath, stateStamps, withDefaults, type Item } from './flatten.ts';
import {
	readableBy,
	readRows,
	storedTrees,
	transformBridge,
	wireRows,
	writableBy
} from './rows.ts';
import {
	actionOf,
	changeDepth,
	descendantOf,
	guessed,
	guest_context,
	guest_port,
	guestFailure,
	holdRefs,
	k,
	missing_record,
	named,
	refused,
	stateField,
	treeSelect,
	writeTree,
	type Admitted,
	type CheckArm,
	type Judgement,
	type PlanInput,
	type PreparedPlan,
	type Probe,
	type StoppedPlan,
	type WriteEngine
} from './shared.ts';
import { fingerprinting, type Fingerprint } from './sql.ts';

function suppliedChanges(cat: Catalog, item: Item, row: RowData | null): readonly string[] {
	const c = item.change;
	if ((c.op !== 'update' && c.op !== 'upsert') || row === null) return item.supplied;
	const values = c.op === 'update' ? c.set : c.values;
	const differences = storedChanges(cat, c.model, row, values);
	return item.supplied.filter(
		(field) => !Object.hasOwn(values, field) || Object.hasOwn(differences, field)
	);
}

const held = (auth: Authority) =>
	auth.policies.length === 0
		? 'you hold no policy'
		: `none of your policies (${auth.policies.join(', ')}) grants it`;
const forbidden = (need: Need | undefined, message: string): Outcome => ({
	kind: 'refused',
	code: 'forbidden',
	message,
	...need
});

/**
 * The act's one admission point, before any guest code: every change as it is resolved (`pre` holds the row an upsert
 * found), a `with` child through its root's access point, weighed by `admitAct` (`admission.kernel.ts`). It answers the
 * arms that admit each verb's whole batch (an administrator holds every grant: none), or the refusal of the first grant
 * the act lacks.
 */
export function admit(
	m: EngineManifest,
	cat: Catalog,
	auth: Authority,
	root: string,
	items: readonly Item[],
	pre: ReadonlyMap<string, RowData>,
	scope: {
		readonly visibility: ReadonlyMap<string, boolean>;
		readonly writable: ReadonlyMap<string, boolean>;
	}
): Admitted | undefined | Outcome {
	const changes = items.map((item): Weighed & { readonly item: Item } => {
		const c = item.change,
			row = pre.get(k(c.model, named(c))),
			verb = actionOf(c, pre),
			state = stateField(m, c.model),
			many = cat.models.get(c.model)?.many;
		const next =
			c.op === 'delete' ? undefined : (c.op === 'update' ? c.set : c.values)[state ?? ''];
		const unread = item.refs.find((ref) => {
			const target = pre.get(k(ref.to, ref.id));
			return target === undefined || !readableBy(auth, ref.to, target, scope.visibility);
		});
		return {
			item,
			op: c.op,
			row: c.path[0] ?? null,
			nested: item.parent !== undefined,
			taken: item.belongs === 'free',
			path: layerPath(root, c.path),
			// an administrator's arms are never asked: what the change differs in is left untold
			fields:
				auth.admin || c.op === 'delete'
					? []
					: suppliedChanges(cat, item, row ?? null).filter(
							(field) => field !== item.parent?.fk && many?.has(field) !== true
						),
			...(row === undefined
				? {}
				: {
						stored: {
							readable: readableBy(auth, c.model, row, scope.visibility),
							reachable: verb === 'create' || writableBy(auth, verb, c.model, row, scope.writable),
							// A child its parent names is that parent's (an upsert by id that found its row too). One a link
							// takes in is free: no parent's yet, this one's already, or a row the writer may itself update,
							// as a change of its parent made on the child would ask.
							held:
								item.parent === undefined ||
								row[item.parent.fk] === item.parent.id ||
								(item.belongs === 'free' &&
									((row[item.parent.fk] ?? null) === null ||
										writableBy(auth, 'update', c.model, row, scope.writable)))
						}
					}),
			...(unread === undefined ? {} : { unread }),
			// (an upsert that keeps the row it finds writes none of its values: it moves no state)
			...(state === undefined ||
			typeof next !== 'string' ||
			row === undefined ||
			(c.op === 'upsert' && c.on_conflict === 'keep')
				? {}
				: { move: { field: state, from: String(row[state]), to: next } })
		};
	});
	const grants = auth.models[root];
	const result = admitAct({
		admin: auth.admin,
		moves: grants?.moves,
		arms: {
			create: grants?.create ?? [],
			update: grants?.update ?? [],
			delete: grants?.delete ?? []
		},
		changes
	});
	if ('refused' in result) {
		const no = result.refused;
		switch (no.why) {
			case 'verb':
				return forbidden(no.need, `You may not ${no.verb} ${root}: ${held(auth)}.`);
			case 'outside':
				return forbidden(
					no.need,
					no.need.field === undefined
						? `You may not change ${no.need.path}.`
						: `You may not write ${no.need.field} of ${no.need.path}.`
				);
			case 'split':
				return forbidden(
					no.need,
					'No one policy admits this whole change; split it into smaller acts.'
				);
		}
		const c = no.change.item.change;
		switch (no.why) {
			case 'missing':
				return missing_record(c.path);
			case 'elsewhere':
				return refused('not_found', 'The record does not belong here.', c.path);
			case 'link':
				return refused(
					'not_found',
					`No readable ${no.unread.to} has this id: whoever writes this link must be able to read it.`,
					[...c.path, no.unread.field]
				);
			case 'move':
				return refused('forbidden', `You may not move ${no.move.field} to '${no.move.to}'.`, [
					...c.path,
					no.move.field
				]);
		}
		// outside what a policy that grants this write reads: the same words as outside its `where`
		const verb = actionOf(c, pre);
		const key =
			verb === 'create'
				? undefined
				: grants?.[verb].find((arm) => arm.refuse !== undefined)?.refuse;
		return key === undefined
			? refused('forbidden', 'You may not change this record.', c.path)
			: { ...refused('refused', message_text(m.messages, key), c.path), key };
	}
	const admitted = result.admitted;
	if (admitted?.create === undefined || root !== 'sys_integration') return admitted;
	const actor = auth.actor;
	const personalOk =
		actor.kind === 'member' &&
		!actor.external &&
		items.every((item) => {
			const c = item.change;
			if (
				item.parent !== undefined ||
				c.model !== 'sys_integration' ||
				actionOf(c, pre) !== 'create'
			)
				return true;
			const values = c.op === 'create' || c.op === 'upsert' ? c.values : {};
			return (
				values['owner'] === actor.id &&
				typeof values['integration'] === 'string' &&
				auth.capabilities.personal_connections.includes(values['integration'])
			);
		});
	if (personalOk) return admitted;
	const remaining = admitted.create.filter((arm) => arm.policy !== PERSONAL_CONNECTIONS);
	return remaining.length === 0
		? forbidden(
				needsOf(changes).get('create')?.[0],
				'You may only connect your own allowed personal integrations.'
			)
		: { ...admitted, create: remaining };
}

const VerdictSchema = Schema.Union([
	Schema.Struct({ kind: Schema.Literal('allow') }),
	Schema.Struct({
		kind: Schema.Literal('refuse'),
		message: Schema.String,
		values: Schema.optionalKey(MessageValues),
		at: Schema.optionalKey(
			Schema.Struct({
				row: Schema.optionalKey(Schema.Number),
				field: Schema.optionalKey(Schema.String)
			})
		)
	}),
	Schema.Struct({ kind: Schema.Literal('approve'), flow: ApprovalRoute })
]);

const evalMem = (
	env: JudgeEnv,
	model: string,
	rows: readonly RowData[],
	predAt: (i: number) => Pred
) =>
	Effect.try({
		try: () => rows.map((row, i) => evaluate(env, model, predAt(i), row)),
		catch: (e) =>
			e instanceof FuselageError ? e : FuselageError.make('invalid', 'decode', String(e))
	});

const predTables = (
	cat: Catalog,
	model: string,
	p: Pred,
	out: Set<string>,
	via: readonly string[] = []
): void => {
	if (p.t === 'and' || p.t === 'or') {
		for (const child of p.of) predTables(cat, model, child, out, via);
	} else if (p.t === 'not') {
		predTables(cat, model, p.of, out, via);
	} else if (p.t === 'arm' || p.t === 'each') {
		predTables(cat, model, p.pred, out, via);
	} else if (p.t === 'one' || p.t === 'many') {
		out.add(p.target);
		predTables(cat, p.target, p.pred, out, []);
	} else if (p.t === 'count' || p.t === 'agg') {
		out.add(p.target);
	} else if (p.t === 'search') {
		const info = cat.models.get(model);
		const seen = [...via, ...(p.via ?? []), model];
		for (const f of info?.search ?? []) {
			for (const target of info?.one.get(f)?.targets ?? []) {
				if (seen.includes(target) || (cat.models.get(target)?.search.length ?? 0) === 0) continue;
				out.add(target);
				predTables(cat, target, { t: 'search', text: p.text, via: seen }, out, seen);
			}
		}
	}
};

/** Which of `rows` satisfy `pred`, in order. */
const evalWriteWhere = Effect.fnUntraced(function* (
	cat: Catalog,
	db: TenantDb,
	auth: Authority,
	b: Bindings,
	model: string,
	verb: Judged,
	pred: Pred,
	rows: readonly RowData[],
	reads?: { readonly tables: Set<string>; readonly fingerprints: Fingerprint[] }
): Effect.fn.Return<readonly boolean[], EngineError> {
	if (rows.length === 0) return [];
	const env = judging(cat, b, auth);
	const needsSql = (p: Pred) => standing(cat.models, model, p) === 'database';
	if (!needsSql(pred)) return yield* evalMem(env, model, rows, () => pred);
	const match = Effect.fnUntraced(function* (table: string, ids: readonly string[], p: Pred) {
		const matched = new Set<string>(),
			uniq = [...new Set(ids)];
		if (uniq.length === 0) return matched;
		const stmt = yield* grant_sql(
			cat,
			table,
			{ t: 'and', of: [{ t: 'in', field: 'id', negated: false, args: uniq }, p] },
			{ resolve: resolverOf(b, auth), tz: b.tz }
		).pipe(Effect.mapError(from_store));
		const rec = fingerprinting(db);
		const [res] = yield* rec.db.read([stmt]);
		if (reads !== undefined) {
			reads.tables.add(table);
			predTables(cat, table, p, reads.tables);
			reads.fingerprints.push(...rec.fingerprints());
		}
		for (const r of res?.rows ?? []) if (typeof r['id'] === 'string') matched.add(r['id']);
		return matched;
	});
	if (verb !== 'create') {
		const ids = rows.map((row) => (typeof row['id'] === 'string' ? row['id'] : ''));
		const matched = yield* match(model, ids, pred);
		return ids.map((id) => matched.has(id));
	}
	const FALSE: Pred = { t: 'const', value: false };
	const resolveOne = (p: Pred): Effect.Effect<readonly Pred[], EngineError> => {
		if (p.t === 'and' || p.t === 'or') {
			return Effect.forEach(p.of, resolveOne).pipe(
				Effect.map((parts) =>
					rows.map((_, i): Pred => ({ t: p.t, of: parts.map((xs) => xs[i] ?? FALSE) }))
				)
			);
		}
		if (p.t === 'not') {
			return resolveOne(p.of).pipe(Effect.map((xs) => xs.map((of): Pred => ({ t: 'not', of }))));
		}
		if (p.t === 'one') {
			const fkIds = rows.map((row) => {
				const v = row[p.rel];
				return typeof v === 'string'
					? v
					: isJsonObject(v) && v['model'] === p.target && typeof v['id'] === 'string'
						? v['id']
						: null;
			});
			return match(
				p.target,
				fkIds.filter((id): id is string => id !== null),
				p.pred
			).pipe(
				Effect.map((m) =>
					fkIds.map((id): Pred => ({ t: 'const', value: id !== null && m.has(id) }))
				)
			);
		}
		if (needsSql(p)) {
			return Effect.fail(
				FuselageError.make(
					'invalid_input',
					'admission',
					`${model}.create policy 'where' cannot evaluate '${p.t}' predicates on an uncommitted record; use a one-relation 'is' predicate or a verdict callback.`
				)
			);
		}
		return Effect.succeed(rows.map(() => p));
	};
	const perRow = yield* resolveOne(pred);
	return yield* evalMem(env, model, rows, (i) => perRow[i] ?? FALSE);
});

type Refusal = Extract<Judgement, { kind: 'refuse' }>;
/** One batch under judgement: its verdict once a native arm allows it, else the arms a guest still judges. */
type Batch = {
	readonly input: readonly Json[];
	readonly rows: readonly RowData[];
	readonly arms: CheckArm[];
	readonly flows: ApprovalRoute[];
	verdict: Judgement | undefined;
	refusal: Refusal | undefined;
	fault: Refusal | undefined;
};
const ungranted = (): Refusal => ({
	kind: 'refuse',
	outcome: refused('forbidden', 'You may not make this change.')
});
/**
 * The verdict half, one verdict for each of `inputs` (the rows one verb writes together, a batch): declarative
 * `arm.where` predicates evaluate natively without booting a guest isolate, and each remaining arm's `verdict` judges
 * its batch (invocation kind `policy`, workspace reads within a transform's budget), every batch in one guest run. Any
 * `allow` executes; else the least restrictive `approve` flow some team can approve holds the batch; else the first
 * `refuse` refuses it.
 */
export const judgeEach = Effect.fn('Fuselage.judgeEach')(function* (
	e: Pick<WriteEngine, 'manifest' | 'guest' | 'bridge'>,
	db: TenantDb,
	auth: Authority,
	b: Bindings,
	seed: string,
	model: string,
	verb: Judged,
	arms: readonly CheckArm[],
	inputs: readonly (readonly Json[])[],
	reads?: { readonly tables: Set<string>; readonly fingerprints: Fingerprint[] }
): Effect.fn.Return<{ guest: boolean; verdicts: readonly Judgement[] }, EngineError> {
	if (arms.length === 0) return { guest: false, verdicts: inputs.map(ungranted) };
	if (arms.some((arm) => !arm.check && arm.where === undefined))
		return { guest: false, verdicts: inputs.map(() => ({ kind: 'allow' })) };
	const filtered = arms.some((arm) => arm.where !== undefined);
	const batches: Batch[] = [];
	for (const input of inputs) {
		const rows: RowData[] = [];
		if (filtered)
			for (const entry of input) {
				const target = isJsonObject(entry) ? entry[verb === 'create' ? 'after' : 'before'] : null;
				if (!isJsonObject(target))
					return yield* FuselageError.make(
						'internal',
						'decode',
						`${model}.${verb}: missing row for policy where.`
					);
				rows.push(target);
			}
		batches.push({
			input,
			rows,
			arms: [],
			flows: [],
			verdict: undefined,
			refusal: undefined,
			fault: undefined
		});
	}
	const cat = filtered ? catalog_of(e.manifest) : undefined;
	for (const arm of arms) {
		const open = batches.filter((batch) => batch.verdict === undefined);
		if (arm.where === undefined || cat === undefined) {
			if (arm.check) for (const batch of open) batch.arms.push(arm);
			continue;
		}
		const met = yield* evalWriteWhere(
			cat,
			db,
			auth,
			b,
			model,
			verb,
			arm.where,
			open.flatMap((batch) => batch.rows),
			reads
		);
		let from = 0;
		for (const batch of open) {
			const failedAt = met.slice(from, (from += batch.rows.length)).indexOf(false);
			if (failedAt >= 0) {
				const key = arm.refuse ?? 'forbidden';
				batch.refusal ??= {
					kind: 'refuse',
					outcome: {
						kind: 'refused',
						code: arm.refuse === undefined ? 'forbidden' : 'refused',
						message: message_text(e.manifest.messages, key),
						key,
						rule: `${arm.policy}.${model}.${verb}`,
						row: failedAt
					}
				};
			} else if (arm.check) batch.arms.push(arm);
			else batch.verdict = { kind: 'allow' };
		}
	}
	const parts = batches
		.filter((batch) => batch.verdict === undefined)
		.flatMap((batch) =>
			batch.arms.map((arm) => ({
				batch,
				target: `${arm.policy}.${model}.${verb}`,
				input: batch.input
			}))
		);
	if (parts.length > 0) {
		const port = yield* guest_port(e.guest);
		const invocation = {
			id: `${seed}:policy:${model}.${verb}`,
			kind: 'policy' as const,
			ctx: { ...guest_context(auth.actor, b, seed), policies: auth.policies },
			budget: {
				crossings: LIMITS.crossings.write * parts.length,
				readBytes: LIMITS.readBytes * parts.length
			}
		};
		const whole = {
			...invocation,
			target: [...new Set(parts.map((part) => part.target))].join(' '),
			input: null
		};
		const bridge = e.bridge?.(whole, db) ?? transformBridge(e.manifest, db, whole);
		const outcomes = yield* port.invokeEach(
			invocation,
			parts.map(({ target, input }) => ({ target, input })),
			bridge
		);
		for (const table of bridge.tables?.() ?? []) reads?.tables.add(table);
		reads?.fingerprints.push(...(bridge.fingerprints?.() ?? []));
		for (const [index, { batch, target }] of parts.entries()) {
			const g = outcomes[index];
			if (g === undefined)
				return yield* FuselageError.make(
					'bad_answer',
					'guest',
					`${target}: the guest answered no verdict.`
				);
			// Order-independent fault absorption: record any guest failure and finish checking all arms.
			if (g.kind === 'failed') {
				batch.fault ??= { kind: 'refuse', outcome: yield* guestFailure(g.error) };
				continue;
			}
			// `yield* ctx.refuse(...)` maps to bottom `refuse` in the join-semilattice (never overrides `allow` or `approve`).
			if (g.kind === 'refused') {
				batch.refusal ??= {
					kind: 'refuse',
					outcome: {
						kind: 'refused',
						code: 'refused',
						message: g.message,
						...(g.key === undefined ? {} : { key: g.key }),
						...(g.values === undefined ? {} : { values: g.values }),
						rule: target
					}
				};
				continue;
			}
			const data = yield* Schema.decodeUnknownEffect(VerdictSchema)(g.output).pipe(
				Effect.mapError((error) =>
					FuselageError.make('bad_answer', 'guest', `${target}: ${error.message}`, error)
				)
			);
			if (data.kind === 'allow') batch.verdict = { kind: 'allow' };
			else if (data.kind === 'approve') batch.flows.push(data.flow);
			else
				batch.refusal ??= {
					kind: 'refuse',
					outcome: {
						kind: 'refused',
						code: 'refused',
						message: message_text(e.manifest.messages, data.message, data.values),
						key: data.message,
						...(data.values === undefined ? {} : { values: data.values }),
						rule: target,
						...data.at
					}
				};
		}
	}
	// the least restrictive flow some team can approve: a `{ policy }` gate no team holds cannot hold the write while
	// another flow can (with none left, the least restrictive refuses as its route does)
	const gated = (flow: ApprovalRoute) =>
		flow.steps.flatMap((step) =>
			stepGates(step).flatMap((gate) => ('policy' in gate ? [gate.policy] : []))
		);
	const held = batches.some(
		({ verdict, flows }) =>
			verdict === undefined && flows.length > 1 && flows.some((flow) => gated(flow).length > 0)
	)
		? new Set(Object.values(teamPolicies(yield* teamGraph(db))).flat())
		: undefined;
	const verdicts = batches.map(({ verdict, fault, refusal, flows }): Judgement => {
		const outcomes: ArmOutcome<ApprovalRoute, Refusal>[] = [
			...(fault === undefined ? [] : [{ kind: 'fault' as const, refusal: fault }]),
			...(verdict?.kind === 'allow' ? [{ kind: 'allow' as const }] : []),
			...flows.map((flow) => ({ kind: 'approve' as const, flow })),
			...(refusal === undefined ? [] : [{ kind: 'refuse' as const, refusal }])
		];
		const joined = resolveVerdictJoin(outcomes, {
			compareFlows,
			isHeld:
				held === undefined
					? undefined
					: (candidate) => gated(candidate).every((policy) => held.has(policy)),
			ungranted
		});
		return joined.kind === 'refuse' ? joined.refusal : joined;
	});
	return { guest: parts.length > 0, verdicts };
});
/** One batch's verdict (`judgeEach`). */
export const judge = Effect.fnUntraced(function* (
	e: Pick<WriteEngine, 'manifest' | 'guest' | 'bridge'>,
	db: TenantDb,
	auth: Authority,
	b: Bindings,
	seed: string,
	model: string,
	verb: Judged,
	arms: readonly CheckArm[],
	input: readonly Json[],
	reads?: { readonly tables: Set<string>; readonly fingerprints: Fingerprint[] }
): Effect.fn.Return<{ guest: boolean; verdict: Judgement }, EngineError> {
	const { guest, verdicts } = yield* judgeEach(
		e,
		db,
		auth,
		b,
		seed,
		model,
		verb,
		arms,
		[input],
		reads
	);
	return { guest, verdict: verdicts[0] ?? ungranted() };
});

/** One `holders` read per plan in the usual act: a ref asked again is answered from the requests already found. */
export const heldBy = (
	db: TenantDb,
	actor: Authority['actor'],
	previewBy?: string
): PlanInput['held'] => {
	const asked = new Set<string>(),
		found = new Map<string, Holder>();
	return Effect.fnUntraced(function* (refs: readonly (readonly [string, string])[]) {
		const fresh = [
			...new Map(
				refs.filter(([c, id]) => !asked.has(k(c, id))).map((ref) => [k(...ref), ref])
			).values()
		];
		for (const [c, id] of fresh) asked.add(k(c, id));
		for (const h of yield* holders(db, fresh, actor, previewBy)) {
			const known = found.get(h.id);
			found.set(h.id, known === undefined ? h : { ...known, refs: [...known.refs, ...h.refs] });
		}
		const wanted = new Set(refs.map(([c, id]) => k(c, id)));
		return [...found.values()].filter((h) => h.refs.some(([c, id]) => wanted.has(k(c, id))));
	});
};

const payloadFor = (items: readonly Item[], pre: ReadonlyMap<string, RowData>) => {
	const children = new Map<string, Item[]>();
	for (const item of items) {
		const parent = item.parent;
		if (parent === undefined) continue;
		const key = k(parent.model, parent.id),
			list = children.get(key) ?? [];
		list.push(item);
		children.set(key, list);
	}
	const payload = (item: Item, nested = false): RowData => {
		const c = item.change;
		if (c.op === 'delete') return {};
		const values: Record<string, Json> = { ...(c.op === 'update' ? c.set : c.values) };
		if (nested && item.parent !== undefined && c.op !== 'update') delete values[item.parent.fk];
		for (const child of (children.get(k(c.model, c.id)) ?? []).filter(
			(one) => changeDepth(one) === changeDepth(item) + 1 && descendantOf(one, item)
		)) {
			const parent = child.parent;
			if (parent === undefined) continue;
			const rel = parent.rel;
			const action = child.change.path.findLast(
				(part) =>
					typeof part === 'string' &&
					['create', 'update', 'upsert', 'delete', 'link', 'unlink'].includes(part)
			);
			if (typeof action !== 'string') continue;
			const sub = payload(child, true);
			const revision =
				child.change.op === 'update' || child.change.op === 'delete'
					? (child.change.revision ?? pre.get(k(child.change.model, child.change.id))?.['revision'])
					: undefined;
			const target = {
				id: child.change.id,
				...(typeof revision === 'number' ? { revision } : {})
			};
			const entry: Json =
				action === 'update'
					? { target, set: sub }
					: action === 'upsert'
						? { id: child.change.id, ...sub }
						: ['delete', 'link', 'unlink'].includes(action)
							? target
							: sub;
			if (actionOf(c, pre) === 'create') {
				const existing = values[rel];
				values[rel] = [...(isJsonList(existing) ? existing : []), entry];
				continue;
			}
			const group: { [key: string]: Json } = Predicate.isObject(values[rel])
				? { ...values[rel] }
				: {};
			const existing = group[action];
			group[action] = [...(isJsonList(existing) ? existing : []), entry];
			values[rel] = group;
		}
		return values;
	};
	return payload;
};

/** Verdicts and transforms see the same proposed rows, including actual child lists rather than relation commands. */
export const changeInputs = Effect.fn('Fuselage.changeInputs')(function* (
	context: PlanInput,
	model: string,
	verb: Judged,
	roots: readonly Item[],
	items: readonly Item[],
	reads: Pick<PreparedPlan, 'readTables' | 'fingerprints'>
): Effect.fn.Return<{ input: Json[]; missing?: Item }, EngineError> {
	const { e, r, own, pre, cat } = context,
		m = e.manifest;
	const recorded = fingerprinting(own);
	const paths = new Set(
		verb === 'delete' ? [] : Object.keys(m.exposures[model]?.[verb]?.columns ?? {})
	);
	const entries = roots.flatMap((root) =>
		[root, ...items.filter((item) => descendantOf(item, root))].map((item) => ({
			item,
			path: layerPath(model, item.change.path.slice(root.change.path.length))
		}))
	);
	for (const entry of entries) paths.add(entry.path);
	const childrenByParent = Map.groupBy(
		entries.filter(({ item }) => item.parent !== undefined),
		({ item, path }) => canonical([item.parent?.model, item.parent?.id, item.parent?.rel, path])
	);
	const stored = new Map<Item, RowData | null>();
	for (const group of Map.groupBy(entries, ({ item, path }) =>
		canonical([item.change.model, path])
	).values()) {
		const first = group[0];
		if (first === undefined) continue;
		const ids = group.map(({ item }) =>
			actionOf(item.change, pre) === 'create' ? null : named(item.change)
		);
		if (ids.some((id) => id !== null)) {
			const select = treeSelect(cat, [...paths], first.path, first.item.change.model);
			const remember = (table: string, tree: SelectIR): void => {
				reads.readTables.add(table);
				for (const relation of Object.values(tree.relations))
					remember(relation.target, relation.select);
			};
			remember(first.item.change.model, select);
			const asOfApproved =
				r.mode.sync !== undefined && approvable(m, cat).has(first.item.change.model);
			if (asOfApproved) reads.readTables.add('fus_approvals');
			const rows = yield* wireRows(
				recorded.db,
				cat,
				first.item.change.model,
				ids,
				r.bindings,
				select,
				undefined,
				asOfApproved
			);
			for (const [index, entry] of group.entries()) {
				const before = rows[index] ?? null;
				if (ids[index] !== null && before === null) return { input: [], missing: entry.item };
				stored.set(entry.item, before);
			}
		} else {
			for (const entry of group) stored.set(entry.item, null);
		}
	}
	reads.fingerprints.push(...recorded.fingerprints());
	const payload = payloadFor(items, pre);
	const setOf = (item: Item): RowData => {
		const values = payload(item);
		if (item.change.op !== 'upsert') return values;
		const { id: _id, ...rest } = values;
		return rest;
	};
	const proposed = (item: Item, path: string): RowData | null => {
		const c = item.change,
			action = actionOf(c, pre),
			before = stored.get(item) ?? null;
		if (c.op === 'delete') return null;
		if (c.op === 'upsert' && c.on_conflict === 'keep' && before !== null) return before;
		const values = c.op === 'update' ? c.set : c.values;
		const after: Record<string, Json> = {
			...before,
			...(action === 'update' ? storedChanges(cat, c.model, before ?? {}, values) : values),
			id: named(c)
		};
		for (const field of cat.models.get(c.model)?.fields.values() ?? [])
			if (field.computed || field.derived || field.kind === 'sum' || field.kind === 'count')
				delete after[field.name];
		if (action === 'create') {
			const missing = withDefaults(m, cat, c.model, after, r.authority.actor, r.bindings);
			if (missing instanceof FuselageError) throw missing;
		} else
			Object.assign(after, stateStamps(m, c.model, values, before ?? undefined, r.bindings.now));
		for (const [rel, edge] of cat.models.get(c.model)?.many ?? []) {
			const childPath = `${path}.${rel}`;
			if (!paths.has(childPath) && ![...paths].some((name) => name.startsWith(`${childPath}.`)))
				continue;
			const previous = before?.[rel];
			const children = new Map<string, Json>();
			if (before !== null && !isJsonList(previous))
				throw FuselageError.make('internal', 'decode', `The stored tree is missing ${childPath}.`);
			for (const row of isJsonList(previous) ? previous : []) {
				if (!Predicate.isObject(row) || typeof row['id'] !== 'string')
					throw FuselageError.make(
						'internal',
						'decode',
						`The stored tree has an invalid ${childPath} row.`
					);
				children.set(row['id'], row);
			}
			for (const entry of childrenByParent.get(canonical([c.model, named(c), rel, childPath])) ??
				[]) {
				const child = entry.item,
					parent = child.parent;
				if (
					entry.path !== childPath ||
					parent?.model !== c.model ||
					parent.id !== named(c) ||
					parent.rel !== rel ||
					!descendantOf(child, item)
				)
					continue;
				const change = child.change;
				const next =
					change.op === 'delete'
						? null
						: change.op === 'update'
							? change.set[edge.column]
							: change.values[edge.column];
				if (change.op === 'delete' || (next !== undefined && next !== named(c)))
					children.delete(named(change));
				else {
					const row = proposed(child, childPath);
					if (row !== null) children.set(named(change), row);
				}
			}
			after[rel] = [...children.values()];
		}
		return after;
	};
	return yield* Effect.try({
		try: () => ({
			input: roots.map((item) => ({
				before:
					actionOf(item.change, pre) === 'create'
						? null
						: writeTree(cat, model, stored.get(item) ?? null),
				set: item.change.op === 'delete' ? {} : setOf(item),
				after: writeTree(cat, model, proposed(item, model))
			}))
		}),
		catch: (error) =>
			error instanceof FuselageError
				? error
				: FuselageError.make('internal', 'decode', String(error))
	});
});

/**
 * Judges the rows one verb writes together. Its verdict joins `flow`, the one every verb of the act must agree on. A
 * refusal names its row as the act does (`rowOf`); of a row the act does not name, it says only why.
 */
export const judgeVerb = Effect.fnUntraced(function* (
	{ e, r, own }: PlanInput,
	seed: string,
	model: string,
	verb: Judged,
	arms: readonly CheckArm[],
	input: readonly Json[],
	rowOf: (index: number) => Json | undefined,
	flow: ApprovalRoute | undefined,
	{ readTables: tables, fingerprints }: Pick<PreparedPlan, 'readTables' | 'fingerprints'>
): Effect.fn.Return<
	{ guest: boolean; flow: ApprovalRoute | undefined } | StoppedPlan,
	EngineError
> {
	const reads = { tables, fingerprints };
	const { guest, verdict } = yield* judge(
		e,
		own,
		r.authority,
		r.bindings,
		seed,
		model,
		verb,
		arms,
		input,
		reads
	);
	if (verdict.kind === 'allow') return { guest, flow };
	if (verdict.kind === 'refuse') {
		const o = verdict.outcome;
		if (o.kind !== 'refused' || o.row === undefined) return { guest, outcome: o };
		const { row, field: _, ...rest } = o,
			at = rowOf(row);
		return { guest, outcome: typeof at === 'number' ? { ...o, row: at } : rest };
	}
	if (flow !== undefined && canonical(flow) !== canonical(verdict.flow))
		return {
			guest,
			outcome: refused('approval_split', 'The rows in one act require different approval flows.')
		};
	return { guest, flow: verdict.flow };
});

export const judgeSubmitted = Effect.fn('Fuselage.judgeSubmitted')(function* (
	context: PlanInput,
	items: readonly Item[],
	reads: Pick<PreparedPlan, 'readTables' | 'fingerprints'>
): Effect.fn.Return<
	{ guest: boolean; flow: ApprovalRoute | undefined } | StoppedPlan,
	EngineError
> {
	const { e, r, pre, admitted, cat } = context;
	const m = e.manifest;
	let guest = false,
		flow: ApprovalRoute | undefined;
	if (admitted !== undefined) {
		const checked = Object.values(admitted).some((arms) => arms?.some((arm) => arm.check) === true);
		// the records a request sent back holds are judged with the rest of it, as it stands (route.ts)
		const saving = new Set(
			(checked ? yield* context.held(holdRefs(m, cat, pre, guessed(items, pre))) : [])
				.filter((request) => request.status === 'ChangesRequested' && request.requester)
				.flatMap(({ model, refs }) => refs.flatMap((ref) => (ref[0] === model ? [k(...ref)] : [])))
		);
		for (const verb of ['create', 'update', 'delete'] as const) {
			const arms = admitted[verb],
				roots = items.filter(
					(item) =>
						item.parent === undefined &&
						actionOf(item.change, pre) === verb &&
						!saving.has(k(item.change.model, named(item.change)))
				);
			if (arms === undefined || roots.length === 0) continue;
			if (arms.some((arm) => !arm.check && arm.where === undefined)) continue;
			const { input, missing } = yield* changeInputs(context, r.model, verb, roots, items, reads);
			if (missing !== undefined) return { guest, outcome: missing_record(missing.change.path) };
			const judged = yield* judgeVerb(
				context,
				`${r.invocationId}:${r.model}:${verb}`,
				r.model,
				verb,
				arms,
				input,
				(row) => roots[row]?.change.path[0],
				flow,
				reads
			);
			guest ||= judged.guest;
			if ('outcome' in judged) return { guest, outcome: judged.outcome };
			flow = judged.flow;
		}
	}
	return { guest, flow };
});

/**
 * What a write's verdict answers for unchanged stored records, one verdict for each of `batches` (the records one act
 * would write together): the same before/set/after envelope as an act, every record read at once and every batch judged
 * in one guest run. Without a guest no verdict can run, so a guarded verb reads as denied (the act judges for real); a
 * batch with a missing row is denied.
 */
export const opened = Effect.fn('Fuselage.opened')(function* (
	e: Probe,
	authority: Authority,
	bindings: Bindings,
	model: string,
	verb: 'update' | 'delete',
	batches: readonly (readonly string[])[]
): Effect.fn.Return<readonly Judgement['kind'][], EngineError> {
	if (authority.admin) return batches.map(() => 'allow');
	const arms = authority.models[model]?.[verb] ?? [];
	if (arms.length === 0) return batches.map(() => 'refuse');
	const cat = catalog_of(e.manifest);
	const writeScope = { authority, verb } as const;
	const ids = [...new Set(batches.flat())];
	const open = arms.some((arm) => !arm.check && arm.where === undefined);
	const activeArms = open || e.guest !== undefined ? arms : arms.filter((arm) => !arm.check);
	if (activeArms.length === 0) return batches.map(() => 'refuse');
	const stored =
		verb === 'update' && !open
			? yield* storedTrees(e.db, e.manifest, cat, model, ids, bindings, undefined, writeScope)
			: yield* wireRows(
					e.db,
					cat,
					model,
					ids,
					bindings,
					open ? { fields: ['id'], relations: {} } : undefined,
					writeScope
				);
	const rows = new Map(
		ids.flatMap((id, index) => {
			const row = stored[index];
			return row === null || row === undefined ? [] : [[id, row] as const];
		})
	);
	const whole = batches.filter((batch) => batch.every((id) => rows.has(id)));
	const { verdicts } = yield* judgeEach(
		e,
		e.db,
		authority,
		bindings,
		`open:${model}:${ids.join(',')}`,
		model,
		verb,
		activeArms,
		whole.map((batch) =>
			batch.map((id): Json => {
				const row = rows.get(id) ?? null;
				return { before: row, set: {}, after: verb === 'update' ? row : null };
			})
		)
	);
	const judged = new Map(whole.map((batch, index) => [batch, verdicts[index]?.kind]));
	return batches.map((batch) => judged.get(batch) ?? 'refuse');
});

/**
 * Whether deleting `ids` of `model` would commit (`allow`), be held for approval (`approve`) or be refused (`refuse`): the
 * delete's admission over every row in one read and one verdict, as the act judges them together.
 */
export const delete_verdict = Effect.fn('Fuselage.deleteVerdict')(function* (
	e: Probe,
	model: string,
	ids: readonly string[],
	authority: Authority,
	bindings: Bindings
) {
	const m = Object.hasOwn(SYSTEM.exposures, model) ? layered(e.manifest) : e.manifest;
	if (m.exposures[model]?.delete === undefined || ids.length === 0) return 'refuse' as const;
	const [verdict] = yield* opened({ ...e, manifest: m }, authority, bindings, model, 'delete', [
		ids
	]);
	return verdict ?? ('refuse' as const);
});

/**
 * Whether `authority` may update the row at all (its update checks allow it unchanged, or the admin bypass), and `null`
 * when there is no such row. A host verb on a row (an integration instance's pair, unpair, test) authorizes so.
 */
export const mayUpdate = Effect.fn('Fuselage.mayUpdate')(function* (
	e: Probe,
	model: string,
	id: string,
	authority: Authority,
	bindings: Bindings
) {
	const m = Object.hasOwn(SYSTEM.exposures, model) ? layered(e.manifest) : e.manifest;
	const pre = yield* readRows(e.db, catalog_of(m), [[model, id]]);
	if (!pre.has(k(model, id))) return null;
	const [verdict] = yield* opened({ ...e, manifest: m }, authority, bindings, model, 'update', [
		[id]
	]);
	return verdict === 'allow';
});
