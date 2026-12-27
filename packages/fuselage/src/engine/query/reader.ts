// Who reads, as the store's read compiler takes it: a caller's Authority as the store's `Scope` — its read arms per
// query and path conjoined at every level, and the open approval request a root row of a holdable model
// carries, for every reader — and the invocation's bindings as the operand resolver. A workspace read (the transform) has no scope. Statements a batch may fold into one are marked here.
import { DateTime, Effect } from 'effect';
import { literal as lit } from '@norbital-ai/store';
import {
	StoreError,
	type CompileOptions,
	type Operand,
	type Scope,
	type Sql
} from '@norbital-ai/store';
import type { Authority, Bindings, Reader } from '../contracts.ts';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { operand } from './eval.ts';
import { readPredicates } from '../access/authority.ts';
import { open_sql } from '../approvals/sql.ts';

/** Fixed clock operands for one invocation; the owner chooses when its clock is read. */
export function bindingsAt(at: number | string, tz: string): Bindings {
	return {
		now: typeof at === 'string' ? at : new Date(at).toISOString(),
		today: DateTime.formatIsoDate(DateTime.makeZonedUnsafe(at, { timeZone: tz })),
		tz
	};
}

/** A caller's scope: none for an admin's rows. */
export function scopeOf(authority: Authority, queries: 'named' | 'any' = 'named'): Scope {
	return {
		// a layer path is scoped by its root's arms for that query and path, never its own model's grants
		rows: (path, query) => readPredicates(authority, path, queries === 'any' ? undefined : query)
	};
}
/**
 * The open request holding a root row of a held model, as `$approval`: every reader sees it, scoped or not, and that it
 * deletes the row. The open requests holding the model's rows are read once per statement, through the open requests'
 * index, keyed by record (a request holding thousands of rows is read once too); each row looks its own up by its id.
 * Never a lookup of the requests per row: they grow with every approval a workspace makes.
 * A request's own row (`approval_request`) names every row of its model it holds as `$records`, from the same ledger:
 * a closed request's too, and the rows an approved delete removed.
 */
const heldColumns =
	(approvals: ReadonlySet<string>) =>
	(c: string, a: string): readonly (readonly [string, string])[] =>
		c === 'approval_request'
			? [
					[
						'$records',
						`(SELECT coalesce(jsonb_agg(r.v ->> 'id' ORDER BY r.n), '[]'::jsonb)::text FROM fus_approvals ap
	CROSS JOIN LATERAL jsonb_array_elements(ap.records) WITH ORDINALITY r(v, n)
	WHERE ap.id = ${a}."id" AND r.v ->> 'collection' = ap.collection)`
					]
				]
			: !approvals.has(c)
				? []
				: [
						[
							'$approval',
							`coalesce(((SELECT coalesce(jsonb_object_agg(held.id, held.v), '{}'::jsonb) FROM (
	SELECT DISTINCT ON (h.id) h.id, jsonb_build_object('request_id', ap.id::text, 'revision', pr.revision, 'status', ap.state,
		'step', ap.step, 'steps', ap.route -> 'steps', 'requester', coalesce(apu.name, apu.email, ap.requestor))
		|| CASE WHEN h.deleting THEN '{"pending_delete":true}'::jsonb ELSE '{}'::jsonb END AS v
	FROM fus_approvals ap JOIN approval_request pr ON pr.id = ap.id LEFT JOIN sys_user apu ON apu.id::text = ap.requestor_user
	CROSS JOIN LATERAL (SELECT r ->> 'id' AS id, bool_or(r ->> 'op' = 'delete') AS deleting FROM jsonb_array_elements(ap.records) r
		WHERE r ->> 'collection' = ${lit(c)} GROUP BY r ->> 'id') h
	WHERE ${open_sql('ap.state')} AND ap.records @> ${lit(JSON.stringify([{ collection: c }]))}::jsonb
	ORDER BY h.id, ap.seq DESC) held) -> ${a}."id"::text)::text, 'null')`
						]
					];
/** The invocation's actor variables (`{ var: 'actor.…' }`), fixed per invocation. */
export const resolverOf =
	(bindings: Bindings, authority: Authority | null) =>
	(o: Operand): Effect.Effect<Json, StoreError> =>
		Effect.try({
			try: () => operand(o, authority, bindings),
			catch: (e) =>
				StoreError.of('invalid', 'decode', e instanceof FuselageError ? e.message : String(e))
		});
/** Whether a read's rows carry their translations: a page's do, a print holds what was written. */
export const reads_i18n = (reader: Reader): boolean =>
	reader.as === 'caller' && reader.i18n === true && reader.authority.render !== true;
/** The compile options of one read by `reader` at `bindings`. */
export function readOptions(
	reader: Reader,
	bindings: Bindings,
	options: {
		readonly sources?: ReadonlyMap<string, string> | undefined;
		readonly approvals?: ReadonlySet<string> | undefined;
		readonly allBytes?: number | undefined;
	} = {}
): CompileOptions {
	const authority = reader.as === 'caller' ? reader.authority : null;
	return {
		...(authority === null ? {} : { scope: scopeOf(authority) }),
		...(options.approvals === undefined ? {} : { root: heldColumns(options.approvals) }),
		...(reads_i18n(reader) ? { i18n: true } : {}),
		resolve: resolverOf(bindings, authority),
		tz: bindings.tz,
		sources: options.sources,
		allBytes: options.allBytes
	};
}

const composableStatements = new WeakSet<Sql>();
const printedStatements = new WeakSet<Sql>();
/** Mark a compiled read: each of its rows is one JSON text (`j`), parsed once when its answer arrives (`read_composed`). */
export const printed = <S extends Sql>(statement: S): S => {
	printedStatements.add(statement);
	return statement;
};
export const isPrinted = (statement: Sql): boolean => printedStatements.has(statement);
/** Mark a compiled read as safe to fold into the batch's SQL statement. */
export const composable = <S extends Sql>(statement: S): S => {
	composableStatements.add(statement);
	return statement;
};
export const isComposable = (statement: Sql): boolean => composableStatements.has(statement);
