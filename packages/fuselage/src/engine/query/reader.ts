// Who reads, as the store's read compiler takes it: a caller's Authority as the store's `Scope` — its read arms per
// output and path conjoined at every level, and the open approval request a root row of a holdable model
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
export function scopeOf(authority: Authority, outputs: 'named' | 'any' = 'named'): Scope {
	return {
		// a layer path is scoped by its root's arms for that output and path, never its own model's grants
		rows: (path, output) => readPredicates(authority, path, outputs === 'any' ? undefined : output)
	};
}
/** The open request holding a root row of a held model, as `$approval`: every reader sees it, scoped or not, and that it deletes the row. */
const heldColumns =
	(approvals: ReadonlySet<string>, approval?: string) =>
	(c: string, a: string): readonly string[] => {
		if (!approvals.has(c)) return [];
		// During replay the same request may hold thousands of rows. Let PostgreSQL hash its
		// ids once per statement. Re-read them at commit too, under the existing read guards.
		const holds = (deleting: boolean) => {
			const id = `${a}."id"::text`;
			const match = `ap.records @> jsonb_build_array(jsonb_build_object('collection', ${lit(c)}::text, 'id', ${id}${deleting ? ", 'op', 'delete'" : ''}))`;
			if (!approval) return match;
			const request = `${lit(approval)}::uuid`;
			return `(CASE WHEN ap.id = ${request} THEN ${id} IN (
				SELECT h.id FROM fus_approvals active
				CROSS JOIN LATERAL jsonb_to_recordset(active.records) h(id text, collection text, op text)
				WHERE active.id = ${request} AND h.collection = ${lit(c)}${deleting ? " AND h.op = 'delete'" : ''}
			) ELSE ${match} END)`;
		};
		return [
			`(SELECT jsonb_build_object('request_id', ap.id::text, 'revision', pr.revision, 'status', ap.state, 'step', ap.step,
		'steps', ap.route -> 'steps', 'requester', coalesce(apu.name, apu.email, ap.requestor))
		|| CASE WHEN ${holds(true)}
			THEN '{"pending_delete":true}'::jsonb ELSE '{}'::jsonb END
	FROM fus_approvals ap JOIN approval_request pr ON pr.id = ap.id LEFT JOIN sys_user apu ON apu.id::text = ap.requestor_user
	WHERE ${open_sql('ap.state')}
		AND ${holds(false)}
	ORDER BY ap.seq DESC LIMIT 1) AS "$approval"`
		];
	};
/** The invocation's actor variables (`{ var: 'actor.…' }`), fixed per invocation. */
export const resolverOf =
	(bindings: Bindings, authority: Authority | null) =>
	(o: Operand): Effect.Effect<Json, StoreError> =>
		Effect.try({
			try: () => operand(o, authority, bindings),
			catch: (e) =>
				StoreError.of('invalid', 'decode', e instanceof FuselageError ? e.message : String(e))
		});
/** The compile options of one read by `reader` at `bindings`. */
export function readOptions(
	reader: Reader,
	bindings: Bindings,
	options: {
		readonly sources?: ReadonlyMap<string, string> | undefined;
		readonly approvals?: ReadonlySet<string> | undefined;
		readonly approval?: string | undefined;
		readonly allBytes?: number | undefined;
	} = {}
): CompileOptions {
	const authority = reader.as === 'caller' ? reader.authority : null;
	return {
		...(authority === null ? {} : { scope: scopeOf(authority) }),
		...(options.approvals === undefined ? {} : { root: heldColumns(options.approvals, options.approval) }),
		resolve: resolverOf(bindings, authority),
		tz: bindings.tz,
		sources: options.sources,
		allBytes: options.allBytes
	};
}

const composableStatements = new WeakSet<Sql>();
/** Mark a compiled read as safe to fold into the batch's SQL statement. */
export const composable = <S extends Sql>(statement: S): S => {
	composableStatements.add(statement);
	return statement;
};
export const isComposable = (statement: Sql): boolean => composableStatements.has(statement);
