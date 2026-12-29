import { Array as EffectArray, Effect } from 'effect';
// `<c>.erase`, on a model that declares `erase`: the engine write of a generated `delete` (remove) or `update`
// (anonymise its declared personal fields) with no transform, never routed. Durable audit delays history purge until its
// full external acknowledgement. Admission (the model's `erase`, who may erase, `locked`, erasable fields) is identity's
// `judgeErase`; this file decodes, reads the targets in the caller's erase scope, and compiles the act.
import { Predicate } from 'effect';
import type { Outcome, RowData } from '../contracts.ts';

import { FuselageError } from '../../protocol/errors.ts';
import { catalog_of } from '../access/pred.ts';
import { exprFields, judgeErase } from '../identity/erase.ts';
import type { ActRequest } from '../services.ts';
import { readableBy, readRows, writableBy } from './rows.ts';
import {
	k,
	refused,
	type ReadVisibility,
	type Staging,
	type Taker,
	type WriteEngine
} from './shared.ts';
import type { EngineError } from '../errors.ts';
import type { Erasure, Write } from './commit.ts';
import { writerOf } from '../runs/queue.ts';
import { Flattener } from './flatten.ts';
export const erase = Effect.fn('Fuselage.erase')(function* (
	e: WriteEngine,
	r: ActRequest,
	take: Taker
): Effect.fn.Return<Outcome | Staging<Outcome>, EngineError> {
	const m = e.manifest,
		cat = catalog_of(m),
		auth = r.authority,
		b = r.bindings,
		c = r.model,
		model = m.models[c],
		declared = m.exposures[c]?.erase;
	if (model === undefined || declared === undefined)
		return yield* Effect.fail(
			FuselageError.make('unknown_callable', 'decode', `'${c}.erase' is not a declared callable`)
		);
	// decode: `{ target }` removes, `{ target, set }` anonymises declared personal fields
	const input = r.input;
	if (!Predicate.isObject(input) || Object.keys(input).some((x) => x !== 'target' && x !== 'set'))
		return refused('invalid_input', 'erase takes { target } or { target, set }.');
	const target = input['target'];
	const ids = EffectArray.isArray<typeof target>(target) ? target : [target];
	if (ids.length === 0 || !ids.every((x): x is string => typeof x === 'string'))
		return refused('invalid_input', 'target is an id or a list of ids.', ['target']);
	const set = input['set'];
	let values: RowData = {};
	if (set !== undefined) {
		if (!Predicate.isObject(set) || Object.keys(set).length === 0)
			return refused('invalid_input', 'set names the fields to anonymise.', ['set']);
		const other = Object.keys(set).find((x) => !declared.fields.includes(x));
		if (other !== undefined)
			return refused(
				'invalid_input',
				`'${other}' is not a personal field ${c} declares for erase.`,
				['set', other]
			);
		const f = new Flattener(m, cat, () => '');
		f.update(c, 'any', ids[0], set, null, []);
		const problem = f.problems[0];
		if (problem !== undefined)
			return refused(
				'invalid_input',
				f.problems.map((p) => `${p.path.join('.')}: ${p.message}`).join('; '),
				problem.path
			);
		const change = f.items[0]?.change;
		if (change?.op !== 'update')
			return yield* Effect.fail(
				FuselageError.make('invalid', 'decode', 'The anonymisation did not produce an update.')
			);
		values = change.set;
	}
	const req =
		set === undefined ? { mode: 'remove' as const } : { mode: 'anonymise' as const, set: values };
	// the rows the caller reads and its erase grant's policies read: an administrator's are every row
	const writable = new Map<string, boolean>(),
		tables = new Set<string>();
	const scope: ReadVisibility = {
		authority: auth,
		bindings: b,
		visibility: new Map(),
		writable,
		erase: true,
		fingerprints: [],
		tables
	};
	const rows = yield* readRows(
		e.db,
		cat,
		ids.map((id) => [c, id] as const),
		scope
	);
	const stored_: RowData[] = [];
	for (const id of ids) {
		const row = rows.get(k(c, id));
		if (row === undefined || !readableBy(auth, c, row, scope.visibility))
			return refused('not_found', `No ${c} has this id.`, ['target']);
		if (!writableBy(auth, 'erase', c, row, writable))
			return refused('forbidden', 'You may not erase this record.', ['target']);
		const observed = r.observed?.[id];
		if (observed !== undefined && row['revision'] !== observed)
			return { kind: 'conflict', records: [{ model: c, id }] } satisfies Outcome;
		stored_.push(row);
	}
	const verdict = yield* judgeErase(m, auth, c, stored_, req, b);
	if (!verdict.ok)
		return { kind: 'refused', code: verdict.code, message: verdict.message } satisfies Outcome;
	let writes: Extract<Write, { op: 'update' | 'delete' }>[], spec: Erasure;
	if (req.mode === 'remove') {
		writes = stored_.map((row) => ({
			model: c,
			id: String(row['id']),
			op: 'delete',
			revision: Number(row['revision'])
		}));
		spec = { mode: 'remove' };
	} else {
		// an authored vector the set names is nulled; a platform embedding whose sources it names goes
		const nulled = Object.fromEntries(
			Object.keys(values)
				.filter((x) => model.fields[x]?.kind === 'vector')
				.map((x) => [x, null])
		);
		const embedded = model.search?.semantic?.fields.some((x) => x in values)
			? { fus_embedding: null }
			: {};
		const write = { ...values, ...nulled, ...embedded };
		writes = stored_.map((row) => ({
			model: c,
			id: String(row['id']),
			op: 'update',
			set: write,
			revision: Number(row['revision'])
		}));
		spec = {
			mode: 'anonymise',
			model: c,
			ids,
			purge: readers(model.computed ?? {}, Object.keys(values))
		};
	}
	return {
		// the act's other keys read the erased rows gone, the anonymised ones with their fields set
		rows: {
			items: writes.map((write) => ({
				change:
					write.op === 'update'
						? {
								model: c,
								id: write.id,
								path: ['target'],
								op: 'update',
								set: write.set,
								revision: write.revision
							}
						: { model: c, id: write.id, path: ['target'], op: 'delete', revision: write.revision },
				supplied: [],
				refs: []
			})),
			pre: new Map(stored_.map((row) => [k(c, String(row['id'])), row]))
		},
		plan: () =>
			Effect.gen(function* () {
				yield* take('info', 'act.settled', { erased: writes.length });
				const locked = [...tables].sort();
				r.mode.sink({
					commit: {
						now: b.now,
						today: b.today,
						actor: auth.actor,
						writer: writerOf(auth),
						writes,
						runs: [],
						output: null,
						erasures: [spec],
						...(scope.fingerprints.length === 0 ? {} : { fingerprints: scope.fingerprints })
					},
					...(locked.length === 0 ? {} : { lock: { tables: locked, mode: 'SHARE ROW EXCLUSIVE' } })
				});
				return {
					kind: 'committed',
					output: null,
					records: stored_.map((row) => ({
						model: c,
						id: String(row['id']),
						revision: Number(row['revision']) + 1
					}))
				} satisfies Outcome;
			})
	};
});
/** The anonymised fields plus every computed field that reads one of them, transitively. */
function readers(
	computed: {
		readonly [name: string]: {
			expr: unknown;
		};
	},
	fields: readonly string[]
): string[] {
	const out = new Set(fields);
	for (let grew = true; grew;) {
		grew = false;
		for (const [name, c] of Object.entries(computed)) {
			if (out.has(name)) continue;
			const read = new Set<string>();
			exprFields(c.expr, read);
			if ([...read].some((x) => out.has(x))) {
				out.add(name);
				grew = true;
			}
		}
	}
	return [...out];
}
