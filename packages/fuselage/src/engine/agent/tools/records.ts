// `read`: the workspace's records and the ledgers (`$runs`, `$approvals`, …), answered together in one request.
import { Effect } from 'effect';
import type { Json } from '../../../decl/values.ts';
import type { ToolAnswer } from '../ai.ts';
import { isObj } from '../json.ts';
import type { Ledger } from '../code-mode-sdk.ts';
import { recordsTool } from './definitions.ts';
import { err, ok } from './helpers.ts';
import { jobFailed } from './jobs.ts';
import { type ledgerRoots, withExtras } from './ledgers.ts';
import type { readTool } from './read.ts';
import type { AddTool, ToolContext } from './types.ts';

type Node = { readonly [key: string]: Json };
type Root = readonly [name: string, node: Node];
/** One engine read or ledger of a request, and where its answer goes. */
type Part = {
	readonly answer: Effect.Effect<ToolAnswer>;
	readonly placed: (result: Json) => { readonly [name: string]: Json };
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
		const {
			ledger = [],
			named = [],
			models = []
		} = Object.groupBy(Object.entries(request), ([root, node]) =>
			root.startsWith('$') || typeof node['ledger'] === 'string' ? 'ledger' : typeof node['model'] === 'string' ? 'named' : 'models'
		);
		const parts: Part[] = [];
		if (models.length + named.length > 0) {
			if (records === undefined) return err('You read no models.');
			if (models.length > 0)
				parts.push({
					answer: readModels(x, records, models),
					placed: (result) => (isObj(result) ? result : {})
				});
			for (const [name, { model, ...node }] of named) {
				const root = String(model);
				parts.push({
					answer: readModels(x, records, [[root, node]]),
					placed: (result) =>
						isObj(result) && result[root] !== undefined ? { [name]: result[root] } : {}
				});
			}
		}
		for (const [root, { ledger: named, ...node }] of ledger) {
			const name = typeof named === 'string' ? named : root,
				answer = ledgers[name]?.(node);
			if (answer === undefined)
				return err(`No '${name}' you may read. Ledgers: ${names.join(', ') || 'none'}`);
			parts.push({ answer, placed: (result) => ({ [root]: result }) });
		}
		const answers = yield* Effect.all(
			parts.map(({ answer }) => answer),
			{ concurrency: 'unbounded' }
		);
		const all: { [name: string]: Json } = {};
		for (const [at, part] of answers.entries()) {
			// the part that fails first is the whole answer
			if (!('result' in part) || jobFailed(part.result) !== undefined) return part;
			Object.assign(all, parts[at]?.placed(part.result));
		}
		return ok(all);
	});
}
