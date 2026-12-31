// The callables' statements (`index.ts`), each built whole from its inputs and described against the schema by
// `index.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { chargedPiece, type Charge } from '../access/rate.ts';
import type { RunTrigger } from '../contracts.ts';
import type { Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { enqueue, next_due } from '../runs/queue.ts';
import { Chain, storedOutcome } from '../write/sql.ts';

/** What the used idempotency `key` answers a request of `digest`. */
export const storedOutcomeSql = (key: string, digest: string): Sql =>
	sql(`SELECT ${storedOutcome('$1', '$2')} AS outcome`, key, digest);

/** Queues `runs` of an automation someone starts, and saves the start's charge. */
export const startCommit = ({
	automation,
	runs,
	due,
	depth,
	actor,
	starter,
	trigger,
	charge,
	now
}: {
	readonly automation: string;
	readonly runs: readonly { readonly id: string; readonly input: Json }[];
	readonly due: string;
	readonly depth: number;
	readonly actor: string;
	readonly starter: Json;
	readonly trigger: RunTrigger;
	readonly charge: Charge;
	readonly now: number;
}): Commit => {
	const chain = new Chain();
	chargedPiece(chain, { charges: [charge], now });
	const inserted = enqueue(
		chain,
		runs.map((run) => ({
			id: run.id,
			automation,
			input: run.input,
			due_at: due,
			cause: 'start' as const,
			depth,
			actor,
			starter,
			trigger
		})),
		{ conflict: 'keep' }
	);
	// each run is new, or the same run already queued (a retried start): any other id clash is a key reuse; each id
	// looks its run up by key (`OFFSET 0` keeps it a lookup), never by a join that may hash the whole run table
	return {
		chain,
		select: `(SELECT count(*)::int FROM ${inserted}) AS created, (SELECT count(*)::int FROM jsonb_to_recordset(${chain.p(runs.map((run) => ({ id: run.id, input: run.input })))}::jsonb) x(id text, input jsonb) CROSS JOIN LATERAL (SELECT 1 FROM sys_run s WHERE s.id = x.id AND s.automation = ${chain.p(automation)} AND s.actor = ${chain.p(actor)} AND s.input = x.input OFFSET 0) s) AS same, ${next_due(chain)} AS next_due`
	};
};
