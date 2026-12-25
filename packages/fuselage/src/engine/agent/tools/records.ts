// `read`: the workspace's records and the ledgers (`$runs`, `$approvals`, …), answered together in one request.
import { Effect } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { layered } from '../../manifest.ts';
import type { ToolAnswer } from '../ai.ts';
import { isObj } from '../json.ts';
import type { Ledger } from '../code-mode-sdk.ts';
import { recordsTool } from './definitions.ts';
import { err, ok, readOutputs } from './helpers.ts';
import { jobFailed } from './jobs.ts';
import { type ledgerRoots, withExtras } from './ledgers.ts';
import type { readTool } from './read.ts';
import { without } from './reach.ts';
import { type AddTool, ReadOptions, type ToolContext } from './types.ts';

type Node = { readonly [key: string]: Json };
type Root = readonly [name: string, node: Node];
/** One read of a model and the name its answer stands under, its own or the model's. */
type Read = { readonly name: string; readonly model: string; readonly node: Node };
/** What some names of a request answer: `missing` says what their rows are here without, `made` how they were read. */
type Answered = {
	readonly names: readonly string[];
	readonly answer: ToolAnswer;
	readonly placed: (result: Json) => { readonly [name: string]: Json };
	readonly missing?: readonly string[];
	readonly made?: readonly string[];
};

/** Reads each of these models as the caller, with the history and approvals of the rows where asked for. */
const readModels = (
	x: ToolContext,
	records: NonNullable<ReturnType<typeof readTool>>,
	roots: readonly Root[]
) => {
	const asked = roots.map(
		([root, { history: _history, approvals: _approvals, ...node }]) => [root, node] as const
	);
	const extras = roots.flatMap(([root, node]) => {
		const history = node['history'] === true,
			approvals = node['approvals'] === true,
			output = typeof node['output'] === 'string' ? node['output'] : undefined;
		return !root.includes('.') && (history || approvals)
			? [[root, { history, approvals, output }] as const]
			: [];
	});
	return records.run({ request: Object.fromEntries(asked) }, (full) =>
		withExtras(x, full, Object.fromEntries(extras))
	);
};

const refusalOf = (answer: ToolAnswer): string | undefined => ('result' in answer ? jobFailed(answer.result) : undefined);

/** The answer of a read none of whose rows can be had, beside those of a request that can. */
const NONE: Json = { rows: [], total: null, count: null, next: null };
/**
 * A refused read as its rows can answer it, and what that leaves out. One that asks its rows by a name they do not have, or
 * that is of a model the caller may not read, has no rows (`undefined`) beside others: a script that goes through every
 * model asks some of them for what only the others have.
 */
const answerable = (
	x: ToolContext,
	{ name, model, node }: Read,
	alone: boolean
): { readonly node: Json | undefined; readonly missing: readonly string[]; readonly made: readonly string[] } => {
	const { manifest } = x.engine,
		asWritten = { node, missing: [], made: [] };
	if (model.includes('.')) return asWritten;
	if (readOutputs(manifest, x.authority, model).length === 0)
		return alone || layered(manifest).models[model] === undefined
			? asWritten
			: { node: undefined, missing: [`${name}: you may not read ${model}, so it has no rows here, which says nothing of the data`], made: [] };
	const { left, made, node: kept, unanswered } = without(manifest, x.authority, model, node);
	const asked = node['fields'],
		// (rows of ids alone answer nothing that was asked)
		idsAlone =
			alone && Array.isArray(asked) && asked.length > 0 && !asked.includes('id') && isObj(kept) && String(kept['fields']) === 'id' &&
			Object.keys(node).every((key) => Object.hasOwn(ReadOptions.fields, key));
	if (idsAlone) return asWritten;
	if (unanswered.length === 0) return { node: kept, missing: left, made };
	return alone
		? asWritten
		: { node: undefined, missing: [`${name}: the rows of ${model} have no ${unanswered.join(', ')}, so none answers this and it has no rows here`], made: [] };
};

/** The model a read under another name holds in place of naming it, `tasks_now: { tasks: { … } }`: its answer stands there too. */
const modelInside = (x: ToolContext, root: string, node: Root[1]): string | undefined => {
	const { manifest } = x.engine,
		[model = '', second] = Object.keys(node);
	return second === undefined && isObj(node[model]) && !Object.hasOwn(ReadOptions.fields, model) && readOutputs(manifest, x.authority, model).length > 0 &&
		(root === model || layered(manifest).models[root] === undefined)
		? model
		: undefined;
};

/** `read` as it is asked; refused, as its rows can answer it. */
const readOne = Effect.fnUntraced(function* (
	x: ToolContext,
	records: NonNullable<ReturnType<typeof readTool>>,
	read: Read,
	alone: boolean
): Effect.fn.Return<Answered> {
	const { name, model, node } = read,
		of = (answer: ToolAnswer): Answered => ({
			names: [name],
			answer,
			placed: (result) => (isObj(result) && result[model] !== undefined ? { [name]: result[model] } : {})
		}),
		answer = yield* readModels(x, records, [[model, node]]);
	if (refusalOf(answer) === undefined) return of(answer);
	const { node: kept, missing, made } = answerable(x, read, alone);
	if (kept === undefined) return { ...of(ok({ [model]: NONE })), missing };
	if (!isObj(kept) || missing.length + made.length === 0) return of(answer);
	const again = yield* readModels(x, records, [[model, kept]]);
	return refusalOf(again) === undefined ? { ...of(again), missing, made } : of(answer);
});

export function bindRead(
	x: ToolContext,
	add: AddTool,
	records: ReturnType<typeof readTool>,
	ledgers: ReturnType<typeof ledgerRoots>,
	names: readonly Ledger[]
): void {
	if (records === undefined && names.length === 0) return;
	add(recordsTool, function* ({ request }) {
		// a read under a name of its own says its model or its ledger, so that one request reads one more than once (a
		// ledger's `model` is a filter)
		const inside = new Map(Object.entries(request).flatMap(([root, node]) => {
			const model = modelInside(x, root, node);
			return model === undefined ? [] : [[root, model] as const];
		}));
		const {
			ledger = [],
			named = [],
			models = []
		} = Object.groupBy(Object.entries(request).map(([root, node]): [string, typeof node] => {
			const model = inside.get(root),
				held = model === undefined ? undefined : node[model];
			return [root, isObj(held) ? { model: model ?? root, ...held } : node];
		}), ([root, node]) =>
			root.startsWith('$') || typeof node['ledger'] === 'string' || String(node['model']).startsWith('$') ? 'ledger' : typeof node['model'] === 'string' ? 'named' : 'models'
		);
		const alone = models.length + named.length + ledger.length < 2;
		if (models.length + named.length > 0 && records === undefined) return err('You read no models.');
		const reads = (all: readonly Read[]) =>
			records === undefined ? Effect.succeed([]) : Effect.forEach(all, (read) => readOne(x, records, read, alone), { concurrency: 'unbounded' });
		const plain = models.map(([root, node]): Read => ({ name: root, model: root, node }));
		// (one refused read of several refuses them all: asked apart, the others answer)
		const together = Effect.gen(function* () {
			if (records === undefined || plain.length < 2) return yield* reads(plain);
			const answer = yield* readModels(x, records, models);
			return refusalOf(answer) === undefined
				? [{ names: plain.map(({ name }) => name), answer, placed: (result: Json) => (isObj(result) ? result : {}) } satisfies Answered]
				: yield* reads(plain);
		});
		const kept = Effect.forEach(
			ledger,
			([root, { ledger: said, ...asked }]) => {
				const { model, ...unnamed } = asked,
					[named, node] = said === undefined && String(model).startsWith('$') ? [model, unnamed] : [said, asked],
					name = typeof named === 'string' ? named : root.replace(/\d+$/, ''),
					none: ToolAnswer = err(`No '${name}' you may read. Ledgers: ${names.join(', ') || 'none'}`);
				return Effect.map(
					ledgers[name]?.(node) ?? Effect.succeed(none),
					(answer): Answered => ({ names: [root], answer, placed: (result) => ({ [root]: result }) })
				);
			},
			{ concurrency: 'unbounded' }
		);
		const answers = (yield* Effect.all(
				[together, reads(named.map(([name, { model, ...node }]) => ({ name, model: String(model), node }))), kept],
				{ concurrency: 'unbounded' }
			)).flat(),
			refused = answers.flatMap(({ answer }) => refusalOf(answer) ?? []);
		if (refused.length > 0 && refused.length >= answers.length) return err(refused.join('\n'));
		const missing: string[] = [],
			notes: string[] = [];
		const all: { [name: string]: Json } = {};
		for (const { names, answer, placed, missing: lacks = [], made = [] } of answers) {
			// the part that waits for a yes is the whole answer
			if (!('result' in answer)) return answer;
			const refusal = refusalOf(answer);
			missing.push(...lacks);
			notes.push(...made, ...(answer.notes ?? []));
			if (refusal === undefined)
				for (const [name, page] of Object.entries(placed(answer.result))) {
					const model = inside.get(name);
					all[name] = model === undefined ? page : { [model]: page };
				}
			else
				for (const name of names) {
					all[name] = NONE;
					missing.push(`${name} was refused, so it has no rows here, which says nothing of the data: ${refusal}`);
				}
		}
		const said = [...missing, ...notes];
		return { ...ok(all), ...(said.length === 0 ? {} : { notes: said }), ...(missing.length === 0 ? {} : { partial: true }) };
	});
}
