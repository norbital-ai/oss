import { actor_ref } from '../access/actor.ts';
// The approval lock: while a request is Pending or ChangesRequested, the records it holds — its act's roots, the inline
// children its provisional change touched, and any owned child created under a held record — change only through the
// request: the current step's approvers (its teams' members and its users) in Pending, the requester in ChangesRequested
// (whose save resubmits, approvals.ts `resubmit`). Every write path ends in one
// commit statement, so the lock is pieces of that statement; an approval decision's own rollback is exempt.
import { Effect, Schema } from 'effect';
import type { EngineActor } from '../contracts.ts';
import { relations, type EngineManifest, type GrantData } from '../manifest.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { DbError } from '@norbital-ai/host-api';
import type { Catalog } from '@norbital-ai/store';
import type { RowApproval } from '../../decl/names.ts';
import { GATED, type Chain } from '../write/sql.ts';
import { capturePiece } from '../db/captured.ts';
import { literal } from '@norbital-ai/store';
import { RowApprovalSchema } from '../../protocol/approval-view.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { gates_sql, open_sql, record_op_sql, step_sql } from './sql.ts';
/** Physical relationship edges shared by lock admission, checkpoint extension and approval reachability. */
const relationEdges = (m: EngineManifest, cat: Catalog) =>
	relations(m).all.flatMap((rel) => {
		const action = rel.spec.on_delete ?? (rel.spec.owned === true ? 'cascade' : 'restrict');
		return rel.targets.flatMap((parent) =>
			cat.models.has(parent) &&
			cat.models.get(rel.from)?.one.get(rel.fk)?.targets.includes(parent) === true
				? [
						{
							child: rel.from,
							fk: rel.targets.length > 1 ? `${rel.fk}__${parent}` : rel.fk,
							parent,
							owned: rel.spec.owned === true,
							cascades: action === 'cascade' || action === 'set_null'
						}
					]
				: []
		);
	});
/**
 * The row images `source` touched (its direct and cascaded rows), plus the held parents of the owned children among them;
 * an erased row is none (`erasing`: the source carries the erasure flag), its erasure purges the requests holding it.
 */
const touched = (
	m: EngineManifest,
	cat: Catalog,
	c: Chain,
	source: string,
	decision: boolean,
	erasing: boolean
) => {
	const own =
		[
			...(decision ? [] : [`cause IN ('direct', 'cascade')`]),
			...(erasing ? ['NOT erased'] : [])
		].join(' AND ') || 'true';
	return [
		`SELECT c, id FROM ${source} WHERE ${own}`,
		...relationEdges(m, cat)
			.filter((edge) => edge.owned)
			.map(
				({ child, fk, parent }) =>
					`SELECT ${literal(parent)}::text, image.j ->> ${literal(fk)} FROM ${source}
				CROSS JOIN LATERAL (VALUES (o),(n)) image(j) WHERE c = ${literal(child)} AND ${own}`
			)
	].join(' UNION ');
};
/** A checkpoint entry for each row `x` of `source`: its revision and row image before this statement (null: it did not exist). */
export const checkpoint = (x: string) =>
	`jsonb_build_object('collection', ${x}.c, 'id', ${x}.id, 'op', ${x}.op, 'before', CASE WHEN ${x}.o IS NULL THEN NULL ELSE coalesce((${x}.o->>'revision')::int, ${x}.revision - 1) END, 'o', ${x}.o)`;
const held = (records: string, c: string, id: string) =>
	`EXISTS (SELECT 1 FROM jsonb_array_elements(${records}) r WHERE r ->> 'collection' = ${c} AND r ->> 'id' = ${id})`;

/**
 * Unified eligibility predicate (isomorphic to `route.ts` `canApprove` & `isExactRequester`):
 * - Pending: non-requester (never previewed by requester) who can sign an unsatisfied gate, respecting `distinct_approvers`.
 * - ChangesRequested: exact requester with no active preview (`previewBy IS NULL`).
 */
const eligible = (team: string, id: string, ref: string, previewBy: string) =>
	`coalesce((a.state = 'Pending' AND ${id}::text IS NOT NULL
			AND a.requestor <> ${ref} AND a.requestor_user IS DISTINCT FROM ${id}::text
			AND (${previewBy}::text IS NULL OR (a.requestor <> ('member:' || ${previewBy}::text) AND a.requestor_user IS DISTINCT FROM ${previewBy}::text))
			AND (NOT coalesce((a.route ->> 'distinct_approvers')::boolean, false)
				OR (NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(a.route -> '__fuselageGateSigners', '[]'::jsonb)) gs WHERE gs ? ${id}::text)
					AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(a.route -> '__fuselagePriorSigners', '[]'::jsonb)) ps WHERE (ps -> 'signers') ? ${id}::text)))
			AND EXISTS (SELECT 1 FROM jsonb_array_elements(${gates_sql(step_sql('a'))}) WITH ORDINALITY AS gate(g, ord)
				WHERE (gate.g -> 'teams' ?| ARRAY(SELECT jsonb_array_elements_text(${team}::jsonb)) OR gate.g -> 'users' ? ${id}::text)
				AND coalesce(jsonb_array_length(a.route -> '__fuselageGateSigners' -> (gate.ord - 1)::int), 0) < (gate.g ->> 'required')::int
				AND NOT coalesce((a.route -> '__fuselageGateSigners' -> (gate.ord - 1)::int) ? ${id}::text, false)))
			OR (a.state = 'ChangesRequested' AND ${previewBy}::text IS NULL AND a.requestor = ${ref}), false)`;
/** The actor's own team and member id, as `eligible` compares them (static identities have neither). */
const own = (actor: EngineActor) =>
	actor.kind === 'member' ? { team: actor.teams, id: actor.id } : { team: [], id: null };

/**
 * The lock over `source` (the statement's `allp`): refuse any touched held record the actor may not change, and add the
 * affected cascade rows and owned children to an eligible actor's request checkpoint. Returns the hit requests' CTE.
 */
export function lockPieces(
	m: EngineManifest,
	cat: Catalog,
	c: Chain,
	actor: EngineActor,
	source: string,
	erasing: boolean,
	excludeRequest?: string,
	deferCheckpoint?: string,
	previewBy?: string
): string {
	const { team, id } = own(actor);
	c.cte('ap_touch', touched(m, cat, c, source, excludeRequest !== undefined, erasing));
	c.cte(
		'ap_hit',
		`SELECT a.id, a.state, a.step, a.route, a.requestor_user, a.records,
		${eligible(c.p(team), id === null ? c.p(null) : c.shared('by', id), c.shared('actor', actor_ref(actor)), c.p(previewBy ?? null))} AS eligible
	FROM fus_approvals a WHERE ${open_sql('a.state')}
		${excludeRequest === undefined ? '' : `AND a.id <> ${c.p(excludeRequest)}::uuid`}
		AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.records) r JOIN ap_touch t ON t.c = r ->> 'collection' AND t.id = r ->> 'id')
	ORDER BY a.id FOR UPDATE OF a`
	);
	// a request an automation raised is decided as it stands: nobody changes its records, and the answer says so
	c.assertWith(
		"NOT EXISTS (SELECT 1 FROM ap_hit WHERE route ? '__fuselageReadGuards')",
		'under_approval',
		"(SELECT h.id::text || ' Under approval: the system raised this request. Approve or reject it; its record cannot be changed.' FROM ap_hit h WHERE h.route ? '__fuselageReadGuards' LIMIT 1)"
	);
	c.assertWith(
		'NOT EXISTS (SELECT 1 FROM ap_hit WHERE NOT eligible)',
		'held_by',
		`(SELECT h.id::text || ' ' || CASE WHEN h.state = 'ChangesRequested'
			THEN coalesce(u.name, u.email, '')
			ELSE coalesce((SELECT string_agg(DISTINCT x, E'\\n') FROM jsonb_array_elements(${gates_sql(step_sql('h'))}) g CROSS JOIN LATERAL (
				SELECT coalesce(t.name, s) AS x FROM jsonb_array_elements_text(g -> 'teams') s LEFT JOIN sys_team t ON t.id = s
				UNION ALL SELECT coalesce(su.name, su.email, s) FROM jsonb_array_elements_text(g -> 'users') s
					LEFT JOIN sys_user su ON su.id::text = s) w), '') END FROM ap_hit h LEFT JOIN sys_user u ON u.id::text = h.requestor_user WHERE NOT h.eligible LIMIT 1)`
	);
	const edges = relationEdges(m, cat).filter((edge) => edge.owned || edge.cascades);
	if (edges.length > 0) {
		c.cte(
			'ap_edges',
			`SELECT * FROM jsonb_to_recordset(${literal(JSON.stringify(edges))}::jsonb)
			AS edge(child text,fk text,parent text,owned boolean,cascades boolean)`
		);
		c.cte(
			'ap_held',
			`SELECT a.id,a.state,a.step,a.route,a.requestor_user,a.eligible,a.records || (
		WITH RECURSIVE reached(c,id) AS (
			SELECT entry.value->>'collection',entry.value->>'id' FROM jsonb_array_elements(a.records) AS entry(value)
			UNION
			SELECT x.c,x.id FROM ${source} x JOIN ap_edges edge ON edge.child=x.c
			JOIN reached parent ON parent.c=edge.parent AND (parent.id=x.o->>edge.fk OR parent.id=x.n->>edge.fk)
			WHERE ${erasing ? 'NOT x.erased AND ' : ''}((edge.owned AND x.cause IN ('direct','cascade')) OR (edge.cascades AND x.cause = 'cascade'))
		)
		SELECT coalesce(jsonb_agg(${checkpoint('x')} || '{"unnamed": true}' ORDER BY x.c,x.id),'[]'::jsonb)
		FROM (SELECT DISTINCT ON (c,id) * FROM ${source} WHERE cause IN ('direct','cascade')${erasing ? ' AND NOT erased' : ''}) x
		JOIN reached using(c,id) WHERE NOT ${held('a.records', 'x.c', 'x.id')}) AS records
	FROM ap_hit a WHERE a.eligible`
		);
		capturePiece(
			c,
			'ap_extend',
			'fus_approvals',
			`UPDATE fus_approvals a SET records=h.records FROM ap_held h WHERE a.id=h.id
			${deferCheckpoint === undefined ? '' : `AND a.id<>${c.p(deferCheckpoint)}::uuid`} AND ${GATED}`
		);
	} else c.cte('ap_held', 'SELECT * FROM ap_hit WHERE eligible');
	// A reviewer can edit a held row without moving its step or appending a decision.
	// Invalidate earlier views once per touched request. Resubmission advances its own revision.
	if (excludeRequest === undefined)
		capturePiece(
			c,
			'ap_edited',
			'approval_request',
			`UPDATE approval_request SET revision = revision + 1 WHERE id IN
			(SELECT id FROM ap_hit WHERE eligible AND state = 'Pending') AND ${GATED}`
		);
	return 'ap_held';
}

const Holder = Schema.Struct({
	id: Schema.String,
	eligible: Schema.Boolean,
	readGuarded: Schema.Boolean,
	status: Schema.Literals(['Pending', 'ChangesRequested']),
	/** The actor asked for it: their save on it in ChangesRequested resubmits it (approvals.ts `resubmit`). */
	requester: Schema.Boolean,
	model: Schema.String,
	record: Schema.String,
	action: Schema.Literals(['create', 'update', 'delete']),
	/** The asked refs (model, id) this request holds. */
	refs: Schema.Array(Schema.Tuple([Schema.String, Schema.String]))
});
export type Holder = typeof Holder.Type;
/**
 * The open requests holding any of `refs`, and whether `actor` may change them: a routed write on a held record is
 * refused (`locked`), a requester's save resubmits theirs, and record capabilities refuse the others'
 * edits up front.
 */
export const holders = Effect.fn('Approvals.holders')(function* (
	db: Pick<TenantDbShape, 'rows'>,
	refs: readonly (readonly [string, string])[],
	actor: EngineActor,
	previewBy?: string
) {
	if (refs.length === 0) return [];
	const { team, id } = own(actor);
	return yield* db.rows(Holder, {
		text: `SELECT a.id::text AS id, ${eligible('$2', '$3', '$4', '$5')} AS eligible, a.route ? '__fuselageReadGuards' AS "readGuarded", a.state AS status, ($5::text IS NULL AND a.requestor = $4) AS requester,
		a.collection AS model, a.record, ${record_op_sql('a')} AS action, hit.refs FROM fus_approvals a
	CROSS JOIN LATERAL (SELECT jsonb_agg(DISTINCT jsonb_build_array(t.c, t.id)) AS refs FROM jsonb_array_elements(a.records) r
		JOIN jsonb_to_recordset($1::jsonb) AS t(c text, id text) ON t.c = r ->> 'collection' AND t.id = r ->> 'id') hit
	WHERE ${open_sql('a.state')} AND hit.refs IS NOT NULL`,
		params: [
			JSON.stringify(refs.map(([c, id]) => ({ c, id }))),
			JSON.stringify(team),
			id,
			actor_ref(actor),
			previewBy ?? null
		]
	});
});

const approvables = new WeakMap<EngineManifest, ReadonlySet<string>>();
/** A grant with a write `check`: its verdict may hold the write for an approval flow (`ctx.approve`). */
export const routesApproval = (g: GrantData) =>
	[g.create, g.update, g.delete].some((arm) => typeof arm === 'object' && arm.verdict === true);
/** The models a request can hold: those a grant routes to approval, and every model nested under them. */
export const approvable = (m: EngineManifest, cat: Catalog): ReadonlySet<string> => {
	let set = approvables.get(m);
	if (set !== undefined) return set;
	const roots = Object.values(m.policies).flatMap((p) =>
		Object.entries(p.grants).flatMap(([c, g]) => (routesApproval(g) ? [c] : []))
	);
	const incoming = Map.groupBy(relationEdges(m, cat), (rel) => rel.parent);
	const out = new Set<string>();
	const visit = (c: string) => {
		if (out.has(c)) return;
		out.add(c);
		for (const rel of incoming.get(c) ?? []) visit(rel.child);
	};
	roots.forEach(visit);
	approvables.set(m, (set = out));
	return set;
};
const decodeHeld = Schema.decodeUnknownEffect(RowApprovalSchema);
/** `$approval` of a row from the open request its read selected (query/reader.ts `heldColumns`). */
export const rowApproval = (raw: unknown): Effect.Effect<RowApproval, FuselageError> =>
	Effect.mapError(decodeHeld(raw), (error) =>
		FuselageError.make(
			'corrupt',
			'decode',
			`The stored approval holding a record failed to decode: ${error.message}`,
			error
		)
	);

/**
 * The models open requests hold, read once when the reads area starts: with today's routed models they are
 * every model a request can hold (a new request opens only where a current grant routes).
 */
export const heldModels = (db: Pick<TenantDbShape, 'rows'>) =>
	db
		.rows(Schema.Struct({ c: Schema.String }), {
			text: `SELECT DISTINCT r ->> 'collection' AS c FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
	WHERE ${open_sql('a.state')}`,
			params: []
		})
		.pipe(
			Effect.map((rows) => new Set(rows.map((r) => r.c))),
			// a database not yet planned has no requests
			Effect.catch((error) =>
				error instanceof DbError && error.sqlstate === '42P01'
					? Effect.succeed(new Set<string>())
					: Effect.fail(error)
			)
		);
