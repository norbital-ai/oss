// The writes of a script's `ctx`, as the caller: `act`, one atomic map of generated writes, and `approvals.decide`.
import { Effect, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { decode_acts } from '../../callables/parse.ts';
import type { Outcome } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import { given, isList, isObj } from '../json.ts';
import { memberId, throughAgent, type Consent } from './consent.ts';
import { actTool, decideTool } from './definitions.ts';
import {
	err,
	type Handling,
	type InputOf,
	ok,
	readOutputs,
	receipt,
	requestId,
	settled,
	sweeping
} from './helpers.ts';
import { clientRead } from './read.ts';
import { APPROVE, type AddTool, type Spec, type ToolContext } from './types.ts';

type Records = Extract<Outcome, { readonly kind: 'committed' }>['records'];

/** What a member changes of their own `sys_user` row without it being workspace setup. */
const OWN_COLUMNS: ReadonlySet<string> = new Set(['name', 'preferences', 'time_zone']);
const changesMembers = (callable: string, input: Json, self: string | null) =>
	callable === 'sys_user.update' &&
	(!isList(input) ||
		input.some(
			(row) =>
				!isObj(row) ||
				!isObj(row['target']) ||
				row['target']['id'] !== self ||
				(isObj(row['set']) && Object.keys(row['set']).some((column) => !OWN_COLUMNS.has(column)))
		));

const isDryRun = (callable: string, input: Json) =>
	callable.endsWith('.import') && isObj(input) && input['dry_run'] === true;

/** What a write map does that a person may have to confirm. */
const reachOf = (
	x: ToolContext,
	acts: ReadonlyMap<string, Spec>,
	list: readonly (readonly [callable: string, input: Json])[]
) => {
	const writes = list.filter(([callable, input]) => !isDryRun(callable, input)),
		self = memberId(x.authority);
	return {
		writes: writes.length > 0,
		sweeps: writes.length > 1 || writes.some(([callable, input]) => sweeping(callable, input)),
		setup: list.some(
			([callable, input]) =>
				acts.get(callable)?.confirm === true || changesMembers(callable, input, self)
		)
	};
};
type Reach = ReturnType<typeof reachOf>;

/** The refusal of a write that needs a person where none attends. */
const refusedReach = (consent: Consent, { sweeps, setup }: Reach) => {
	if (sweeps) return consent.refused('delete or write a batch');
	return setup && consent.attendance === 'system'
		? consent.refused("change the workspace's setup")
		: undefined;
};
const waitsForCard = ({ attendance }: Consent, { writes, setup }: Reach): boolean => {
	if (attendance === 'administrator') return writes;
	return attendance === 'person' && (writes || setup);
};

function* act(
	x: ToolContext,
	consent: Consent,
	acts: ReadonlyMap<string, Spec>,
	i: InputOf<typeof actTool>,
	callId: string
): Handling {
	const list = Object.entries(i.acts),
		unheld = list.find(([callable]) => !acts.has(callable) || callable === APPROVE);
	if (unheld !== undefined)
		return err(
			unheld[0].includes('.')
				? `You may not write '${unheld[0]}'.`
				: `'${unheld[0]}' is no write: each goes under '<model>.<verb>', as '${unheld[0]}.update'.`
		);
	const reach = reachOf(x, acts, list);
	const held =
		refusedReach(consent, reach) ??
		(waitsForCard(consent, reach) ? consent.card('act', i, { input: i }) : undefined);
	if (held !== undefined) return held;
	const { written, more } = yield* commitActs(x, i, callId);
	return { ...ok(written), more };
}

export function bindAct(
	x: ToolContext,
	add: AddTool,
	consent: Consent,
	acts: ReadonlyMap<string, Spec>
): void {
	add(actTool, (i, callId) => act(x, consent, acts, i, callId));
}

export function bindDecide(x: ToolContext, add: AddTool, consent: Consent): void {
	add(decideTool, function* (i) {
		const held = consent.ask('decide', i, 'decide an approval');
		if (held !== undefined) return held;
		return ok(
			yield* x.engine.approvals.decide({ ...i, authority: throughAgent(x), now: x.bindings.now })
		);
	});
}

/** At most this many of each model's written rows are read back. */
const READ_BACK = 5;
/** The written rows as the caller reads them: what the write itself worked out, their numbers and totals, stands in them. */
const readBack = (x: ToolContext, records: Records) => {
	const { manifest } = x.engine,
		request = Object.fromEntries(
			[...Map.groupBy(records, ({ model }) => model)].flatMap(([model, rows]) => {
				const [output] = readOutputs(manifest, x.authority, model);
				return output === undefined
					? []
					: [[model, { output, where: { id: { in: rows.slice(0, READ_BACK).map(({ id }) => id) } } }] as const];
			})
		);
	return Object.keys(request).length === 0 ? Effect.succeed({}) : clientRead(x, 'query', [request]);
};

const QueuedRow = Schema.Struct({ id: Schema.String, automation: Schema.String });

const queuedRuns = (x: ToolContext, records: Records) =>
	records.length === 0
		? Effect.succeed<readonly (typeof QueuedRow.Type)[]>([])
		: x.engine.db.rows(QueuedRow, {
				text: `SELECT id, automation FROM sys_run
		WHERE state IN ('queued', 'running') AND cause = 'effect'
		AND input -> 'ids' ?| ARRAY(SELECT jsonb_array_elements_text($1::jsonb))`,
				params: [JSON.stringify(records.map(({ id }) => id))]
			});

/** Commits a write map as the caller; beside its receipt, the stored rows and the runs it queued. */
export const commitActs = Effect.fn('AgentTool.commitActs')(function* (
	x: ToolContext,
	write: { readonly acts: Readonly<Record<string, Json>>; readonly key?: string },
	callId: string
) {
	const { calls, manifest } = x.engine;
	const { acts, outputs } = yield* decode_acts(manifest, write.acts);
	const { outcome } = yield* calls.acts({
		authority: throughAgent(x),
		bindings: x.bindings,
		invocationId: `${x.turn}:${callId}`,
		key: requestId(x, callId, write.key),
		issuedAt: x.bindings.now,
		name: 'act',
		from: 'Client',
		acts,
		outputs
	});
	receipt(x.receipts, outputs.length === 1 ? (outputs[0] ?? 'act') : 'act', outcome);
	const written = yield* settled(outcome);
	if (outcome.kind !== 'committed') return { written, more: {} };
	const { records, unchanged } = outcome;
	// the write stands whatever these lookups come to
	const looked = <A>(what: string, look: Effect.Effect<A, EngineError>) =>
		look.pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.catch(({ message }) => Effect.succeed({ error: `The write committed. ${what} could not be read: ${message}` }))
		);
	const stored = yield* looked('Its rows', readBack(x, records)),
		runs = yield* looked('The runs it queued', queuedRuns(x, records));
	const note = unchanged
		?.map(
			({ model, id }) =>
				`no change: ${model} ${id} already holds these values (a write callback may derive them)`
		)
		.join('; ');
	const more: { readonly [name: string]: Json } = {
		stored,
		...(isList(runs) && runs.length === 0 ? {} : { runs }),
		...given({ note })
	};
	return { written, more };
});
