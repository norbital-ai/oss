// One write statement per act, a large one bounded statements of one transaction (`parts`): guarded direct writes and
// the referential actions they imply, roll-ups, row history, approvals, queued runs, notices, the sync outbox and the
// audit receipt, every row image taken from the pieces' RETURNING.
import type { Json } from '../../decl/values.ts';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import type { ApprovalSnapshot } from '../../protocol/approval-flow.ts';
import { FuselageError, from_store } from '../../protocol/errors.ts';
import type { DbBatch, Lock, Sql } from '@norbital-ai/host-api';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { capturePiece, captureRows } from '../db/captured.ts';
import { storedCaptures, storedImageSql } from '../db/stored.ts';
import { readGuardBaseline } from '../approvals/read-guards.ts';
import { open_sql } from '../approvals/sql.ts';
import { Effect, Schema } from 'effect';
import type { TeamPolicies } from '../identity/graph.ts';
import type { NoticeInsert } from '../notifications/notify.ts';
import { CommitAnswer } from './result.ts';
export { CommitAnswer } from './result.ts';
const decodeCommitAnswers = Schema.decodeUnknownEffect(Schema.Array(CommitAnswer));
import { utf8Bytes, type EngineActor, type QueuedRun, type RowData } from '../contracts.ts';
import { relations, type EngineManifest } from '../manifest.ts';
import { Live, Wake, Links } from '../services.ts';
import { toOwnSql } from '../access/pred.ts';
import type { Where } from '@norbital-ai/store/kind';
import {
	q,
	cells,
	null_row_sql,
	schema_objects,
	EMBEDDING_COLUMN,
	I18N_COLUMN,
	RECORD_LABEL_COLUMN,
	SEARCH_COLUMN,
	type Catalog
} from '@norbital-ai/store';
import {
	enqueue,
	next_due,
	PARTS,
	PARTS_TABLE,
	queue_effects,
	type Writer
} from '../runs/queue.ts';
import {
	compileTimers,
	settledTimerDueSql,
	timerDisarmedSql,
	timerCurrent
} from '../runs/timers.ts';
import { is_zone } from '../../decl/zones.ts';
import { queueWrittenTexts } from '../runs/translation.ts';
import { syncOutboxPiece } from '../sync/write.ts';
import { purgeProposals } from '../approvals/erase.ts';
import {
	answer,
	Chain,
	fingerprintChecks,
	GATED,
	gate,
	noticeInsert,
	rate,
	type Fingerprint,
	type ReadGuards
} from './sql.ts';
import { approvable, lockPieces } from '../approvals/lock.ts';
import { schema_slice } from '../schema/plan.ts';
import { AuditMutation, auditReceipt, type AuditedRow } from '../audit-context.ts';
import { literal } from '@norbital-ai/store';
import { actor_id, actor_ref } from '../access/actor.ts';

/**
 * One row change as the statement writes it: upserts are already resolved, updates carry the stored revision. A
 * `carried` row (a callback's `with` or `on_approved`) is storage only: it queues no model effect, write event or wake.
 */
export type Write = { model: string; id: string; erased?: boolean; carried?: true } &
	/** `revision`: a deleted row re-created by an approval rollback at its next revision; its values are stored columns, no `seq` is drawn. */
	(
		| { op: 'create'; values: RowData; revision?: number }
		/** `stored`: the stored `per` values of a `seq` the update redraws (`set` changes one of them). */
		| { op: 'update'; set: RowData; revision: number; stored?: RowData }
		| { op: 'delete'; revision: number }
	);
export type RateCharge = { rule: string; bucket: string; limit: number; windowStart: string };
export type Erasure =
	| { readonly mode: 'remove' }
	| {
			readonly mode: 'anonymise';
			readonly model: string;
			readonly ids: readonly string[];
			readonly purge: readonly string[];
	  };
export type CommitApproval = {
	readonly kind: 'approval';
	readonly request_id: string;
	readonly route: ApprovalSnapshot;
	readonly pieces: (c: Chain, held: string | null) => void;
};
export type CommitResubmit = {
	readonly kind: 'resubmit';
	readonly request: string;
	readonly pending: boolean;
	readonly pieces: (c: Chain, held: string | null) => void;
};
export type CommitSync = {
	readonly kind: 'sync';
};
export type CommitMode =
	| { readonly kind: 'ordinary' }
	| CommitSync
	| CommitApproval
	| CommitResubmit
	| {
			readonly kind: 'approvalDecision';
			readonly request: string;
			readonly stands: boolean;
			readonly before?: (c: Chain) => void;
	  }
	| {
			readonly kind: 'rollback';
			readonly before?: (c: Chain) => void;
	  };
export type Commit = {
	key: string;
	digest: string;
	issuedAt: string;
	now: string;
	today: string;
	actor: EngineActor;
	/** Admin member id when acting through a preview/impersonation session (for approval lock checks). */
	previewBy?: string;
	/** Who wrote: the model effects this statement queues run as them (`writerOf`). */
	writer: Writer;
	writes: readonly Write[];
	rate: readonly RateCharge[];
	runs: readonly (QueuedRun & { id: string; actor?: string; starter?: Json })[];
	/** An approval decision's notices; an act sends none. */
	notices?: readonly NoticeInsert[];
	/** Each team's policies, as the notices' team and policy recipients resolve. */
	teams?: TeamPolicies;
	output: Json;
	/** An act that writes no row: the updated records that already held their values. */
	unchanged?: readonly { model: string; id: string }[];
	/**
	 * Mutually exclusive commit mode (omitted means `'ordinary'`):
	 * - `'approval'`: provisional write opening a request; its pieces follow domain pieces and read `allp`.
	 * - `'resubmit'`: requester's save on their own ChangesRequested request.
	 * - `'approvalDecision'`: approval decision statement authorized in `before`, exempt from its own lock.
	 * - `'rollback'`: engine sync rollback owning peer recovery outside the ordinary outbox hook.
	 */
	mode?: CommitMode;
	/** A `keep` upsert creates rows: a unique clash means another writer created one first, and the act replays to keep it. */
	kept?: true;
	/**
	 * Pieces after `allp` (a sync read page's cursor, id map and version stamps), in a split act's last
	 * statement only. `rows` names the act's rows (`c`, `id`, `revision`): `allp`, and the rows its earlier statements parked.
	 */
	pieces?: (c: Chain, rows: string) => void;
	/** The write callbacks' reads, re-digested under the table lock ahead of the writes (`checked`). */
	fingerprints?: readonly Fingerprint[];
	/** Native prior automation query intent, fixed across retries and persisted for held approvals. */
	readGuards?: ReadGuards;
	/**
	 * The direct pieces are `erased` revisions. Remove drops every revision of every deleted row; anonymise
	 * drops `purge` fields from the targets' earlier revisions (a revision left empty goes). Durable audit defers the
	 * history purge until complete external acknowledgement. Both drop notices linking a deleted row.
	 */
	erasures?: readonly Erasure[];
	/**
	 * Per-record restores: each record's direct revision is recorded `restored` from `revision`. Only these rows are written
	 * in the native rules' `restore` mode; every other row of the statement keeps its rules.
	 */
	restored?: readonly { model: string; id: string; revision: number }[];
};
type Piece = { name: string; table: string; op: Write['op']; cascade: boolean };
/**
 * One statement of a commit split by `parts`: the first (`index` 0) opens the gate, the last answers for the whole
 * `act` and queues its effects and events over every statement's rows.
 */
export type Part = {
	readonly index: number;
	readonly last: boolean;
	readonly act: readonly Write[];
};
/** What one statement of a large act holds at most: each statement runs in bounded memory. */
const PART = { rows: 1_000, bytes: 1_048_576 };
/**
 * `items` in order as statements' worth: at most `PART.rows` items and `PART.bytes` of JSON each (an item alone may
 * exceed them), and at least one chunk (none is one empty statement's).
 */
export function chunked<T>(items: readonly T[]): T[][] {
	const chunks: T[][] = [[]];
	let rows = 0,
		bytes = 0;
	for (const item of items) {
		const size = utf8Bytes(JSON.stringify(item));
		if (rows >= PART.rows || (rows > 0 && bytes + size > PART.bytes)) {
			chunks.push([]);
			rows = 0;
			bytes = 0;
		}
		chunks.at(-1)?.push(item);
		rows++;
		bytes += size;
	}
	return chunks;
}
/**
 * A large act as bounded statements of one transaction, or `undefined` for one statement. Creates and updates go first,
 * a table's rows after those of every table it references (a parent before its children, so a reference and a roll-up
 * find their row); deletes last, children before parents; each in input order. A delete splits only when its cascades,
 * unlinks and roll-ups reach no other table the act writes: a later statement would find that row already changed.
 * Erasures and restores travel with their rows; a sync page's pieces run in the last statement over every statement's
 * rows. An approval, resubmit, decision or sync rollback stays one statement: its request's records,
 * checkpoint and lock outcome are one row and one answer over every row of the act.
 */
export function parts(m: EngineManifest, cat: Catalog, x: Commit): readonly Commit[] | undefined {
	if (x.writes.length <= PART.rows && utf8Bytes(JSON.stringify(x.writes)) <= PART.bytes)
		return undefined;
	if (
		(x.mode !== undefined && x.mode.kind !== 'ordinary' && x.mode.kind !== 'sync') ||
		(x.notices?.length ?? 0) > 0
	)
		return undefined;
	const written = new Set(x.writes.map((w) => w.model));
	const deletes = new Map(
		x.writes.flatMap((w) => (w.op === 'delete' ? [[w.model, w] as const] : []))
	);
	if (
		[...deletes].some(([table, w]) =>
			affectedTables(m, cat, [w]).some((t) => t !== table && written.has(t))
		)
	)
		return undefined;
	const edges = relations(m).all.flatMap((r) =>
		written.has(r.from)
			? r.targets.filter((to) => written.has(to)).map((to) => ({ from: r.from, to }))
			: []
	);
	// a table's rows may name each other: only one statement checks them together
	if (edges.some((edge) => edge.from === edge.to)) return undefined;
	const depth = new Map<string, number>();
	for (let moved = true, rounds = 0; moved; rounds++) {
		if (rounds > written.size) return undefined; // a cycle: no order puts every parent first
		moved = false;
		for (const { from, to } of edges)
			if ((depth.get(to) ?? 0) + 1 > (depth.get(from) ?? 0)) {
				depth.set(from, (depth.get(to) ?? 0) + 1);
				moved = true;
			}
	}
	const rank = (w: Write) =>
		w.op === 'delete'
			? 2 * written.size + 1 - (depth.get(w.model) ?? 0)
			: (depth.get(w.model) ?? 0);
	const chunks = chunked([...x.writes].sort((a, b) => rank(a) - rank(b)));
	if (chunks.length < 2) return undefined;
	return chunks.map((writes) => {
		const own = new Set(writes.map((w) => `${w.model}/${w.id}`));
		const mine = (spec: Erasure) =>
			spec.mode === 'remove'
				? spec
				: { ...spec, ids: spec.ids.filter((id) => own.has(`${spec.model}/${id}`)) };
		return {
			...x,
			writes,
			...(x.erasures === undefined
				? {}
				: {
						erasures: x.erasures
							.map(mine)
							.filter((spec) => spec.mode === 'remove' || spec.ids.length > 0)
					}),
			...(x.restored === undefined
				? {}
				: { restored: x.restored.filter((r) => own.has(`${r.model}/${r.id}`)) })
		};
	});
}

/**
 * One RETURNING shape for every row piece: its model, id, revision, op, cause, both images and, in an act that erases
 * (`erased` given), its erasure flag: a statement without an erasure carries no column for one.
 */
const RETURNING = (
	table: string,
	op: 'create' | 'update' | 'delete',
	cause: string,
	erased?: string
) =>
	`RETURNING ${literal(table)}::text AS c, ${op === 'delete' ? 'old' : 'new'}.id::text AS id, ${op === 'delete' ? 'old.revision + 1' : 'new.revision'}::int AS revision,
	'${op}'::text AS op, ${cause}::text AS cause,${erased === undefined ? '' : ` ${erased} AS erased,`}
	${op === 'create' ? 'NULL::jsonb' : 'to_jsonb(old)'} AS o, ${op === 'delete' ? 'NULL::jsonb' : 'to_jsonb(new)'} AS n`;
const union = (pieces: readonly Piece[], erasing: boolean) =>
	pieces
		.map(
			(p) => `SELECT c, id, revision, op, cause,${erasing ? ' erased,' : ''} o, n FROM ${p.name}`
		)
		.join(' UNION ALL ');

type Rollup = { field: string; child: string; fk: string; where: Where | undefined } & (
	{ kind: 'count' } | { kind: 'sum'; childField: string }
);
/** Roll-up fields of `model`: `{ kind: 'sum', of: 'lines.amount' }` / `{ kind: 'count', of: 'lines' }` with their `where`. */
export function rollups(m: EngineManifest, cat: Catalog, model: string): readonly Rollup[] {
	return Object.entries(m.models[model]?.fields ?? {}).flatMap<Rollup>(([field, k]) => {
		if (k.kind !== 'sum' && k.kind !== 'count') return [];
		const [relName, childField] = k.of.split('.');
		const rel = relName === undefined ? undefined : cat.models.get(model)?.many.get(relName);
		if (rel === undefined)
			throw FuselageError.make(
				'invalid_spec',
				'decode',
				`The roll-up '${model}.${field}' has no declared child path.`
			);
		const shared = { field, child: rel.child, fk: rel.column, where: k.where };
		if (k.kind === 'count') return [{ ...shared, kind: 'count' }];
		if (childField === undefined)
			throw FuselageError.make(
				'invalid_spec',
				'decode',
				`The roll-up '${model}.${field}' has no child field.`
			);
		return [{ ...shared, kind: 'sum', childField }];
	});
}

type Fold = { field: string; rd: string };
const rollupValue = (fold: Fold, base: string, id: string) =>
	`${base} + coalesce((SELECT sum(d) FROM ${fold.rd} WHERE pid = ${id}), 0)`;
const rollupDelta = Effect.fnUntraced(function* (
	m: EngineManifest,
	cat: Catalog,
	c: Chain,
	rollup: Rollup,
	source: string,
	erasing: boolean
) {
	const where =
		rollup.where === undefined
			? 'true'
			: yield* toOwnSql(m, rollup.child, rollup.where, 's.row', c);
	const side = (image: 'o' | 'n', sign: string) =>
		`SELECT (s.row).${q(rollup.fk)} AS pid, ${sign}${rollup.kind === 'count' ? '1' : `coalesce((s.row).${q(rollup.childField)}, 0)`} AS d${erasing ? ', s.erased' : ''}
		FROM (SELECT jsonb_populate_record(${null_row_sql(rollup.child, cat.models.get(rollup.child)?.fields.keys() ?? [])}, x.${image}) AS row${erasing ? ', x.erased' : ''}
			FROM (${source}) x WHERE x.${image} IS NOT NULL) s
		WHERE ${where}`;
	return `${side('o', '-')} UNION ALL ${side('n', '')}`;
});
/** A parent's derived roll-up write; in an act that erases, erased when every source row that moved it was. */
const derivedRollup = (
	table: string,
	folds: readonly Fold[],
	stamps: readonly string[],
	exclude: string,
	erasing: boolean
): string => {
	const sources = `(${folds.map((fold) => `SELECT pid, erased FROM ${fold.rd}`).join(' UNION ALL ')})`;
	const erased = `EXISTS (SELECT 1 FROM ${sources} source WHERE source.pid = new.id AND source.erased)
		AND NOT EXISTS (SELECT 1 FROM ${sources} source WHERE source.pid = new.id AND NOT source.erased)`;
	return `UPDATE ${q(table)} t SET ${[
		...folds.map((fold) => `${q(fold.field)} = ${rollupValue(fold, `t.${q(fold.field)}`, 't.id')}`),
		'revision = t.revision + 1',
		...stamps
	].join(', ')}
	WHERE t.id IN (${folds.map((fold) => `SELECT pid FROM ${fold.rd} GROUP BY pid HAVING sum(d) <> 0`).join(' UNION ')})${exclude} AND ${GATED}
	${RETURNING(table, 'update', "'derived'", erasing ? erased : undefined)}`;
};

/** A `seq` pattern's text around its counter, the period tokens resolved (`'PO-{yyyy}-{0000}'` → `PO-2026-`, 4, ``). */
export function seqParts(
	pattern: string | undefined,
	date: { yyyy: string; mm: string }
): { pre: string; width: number; post: string } {
	const dated = (pattern ?? '{0}')
		.replaceAll('{yyyy}', date.yyyy)
		.replaceAll('{yy}', date.yyyy.slice(2))
		.replaceAll('{mm}', date.mm);
	const counter = /\{0+\}/.exec(dated);
	return counter === null
		? { pre: dated, width: 1, post: '' }
		: {
				pre: dated.slice(0, counter.index),
				width: counter[0].length - 2,
				post: dated.slice(counter.index + counter[0].length)
			};
}
/** A counter's scope in `fus_seq`: the pattern period and the `per` values. */
export const seqScope = (pre: string, post: string, per: readonly Json[]): string =>
	JSON.stringify([pre, post, ...per]);
const sequenceKey = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String]))
);
/**
 * `seq` counters the act draws from (host side): one entry per counter key, its format and floor (`start` less one),
 * and per created row and field the counter's index and how far the row sits back from the counter's new value; `null`
 * where a `per` value is null (no draw). A create draws; an update draws again when it changes a `per` value and does
 * not restore the number itself (an approval rollback does).
 */
function seqMeta(m: EngineManifest, writes: readonly Write[], today: string) {
	const counters = new Map<
		string,
		{ i: number; c: number; base: number; pre: string; width: number; post: string; text: boolean }
	>();
	const rows = new Map<Write, Record<string, [number, number] | null>>();
	const placed: { w: Write; field: string; key: string; index: number }[] = [];
	for (const w of writes) {
		if (w.op === 'delete' || (w.op === 'create' && w.revision !== undefined)) continue;
		for (const [field, k] of Object.entries(m.models[w.model]?.fields ?? {})) {
			if (k.kind !== 'seq') continue;
			const per = k.per ?? [];
			if (
				w.op === 'update' &&
				(Object.hasOwn(w.set, field) || !per.some((p) => Object.hasOwn(w.set, p)))
			)
				continue;
			const values = per.map((p) =>
				w.op === 'create'
					? (w.values[p] ?? null)
					: Object.hasOwn(w.set, p)
						? (w.set[p] ?? null)
						: (w.stored?.[p] ?? null)
			);
			if (values.includes(null)) {
				rows.set(w, { ...rows.get(w), [field]: null });
				continue;
			}
			const { pre, width, post } = seqParts(k.pattern, {
				yyyy: today.slice(0, 4),
				mm: today.slice(5, 7)
			});
			const key = JSON.stringify([w.model, field, seqScope(pre, post, values)]);
			const base = Math.max((k.start?.[String(values[0])] ?? 1) - 1, 0);
			const counter = counters.get(key) ?? {
				i: counters.size,
				c: 0,
				base,
				pre,
				width,
				post,
				text: k.pattern !== undefined
			};
			counters.set(key, counter);
			placed.push({ w, field, key, index: counter.c++ });
		}
	}
	for (const { w, field, key, index } of placed) {
		const counter = counters.get(key);
		if (counter === undefined)
			throw FuselageError.make('corrupt', 'derive', 'The sequence plan has no counter.');
		rows.set(w, { ...rows.get(w), [field]: [counter.i, counter.c - 1 - index] });
	}
	return { counters, rows };
}

/** A row piece's group in the act's one data parameter: its model, op, erasure and column shape. */
type Group = {
	table: string;
	op: Write['op'];
	erased: boolean;
	carried: boolean;
	first: Write;
	columns: readonly string[];
	g: number;
};
/** The edge an FK column of `child` draws to `parent`, as its physical column and type. */
const edgeColumn = (cat: Catalog, child: string, fk: string, parent: string) => {
	const targets = cat.models.get(child)?.one.get(fk)?.targets ?? [parent];
	const column = targets.length > 1 ? `${fk}__${parent}` : fk;
	const pg =
		[...(cat.models.get(child)?.fields.values() ?? [])].find((f) => f.column === column)?.pg ??
		'text';
	return { column, pg };
};

/**
 * Every row trigger parses the native write context. Keep a restore's key list
 * out of it when ordinary updates and deletes have exactly the same rules.
 * Restoring an earlier revision on insert, a state, or a locked row (including a
 * parent's lock) still requires the exact allowlist. History always gets every key.
 */
function restoreContext(m: EngineManifest, x: Commit, c: Chain): string {
	const restored = x.restored;
	if (restored === undefined || restored.length === 0) return "'write'";
	const locked = (name: string) => {
		const model = m.models[name];
		return model === undefined || Object.keys(model.locks ?? {}).length > 0;
	};
	const needsRestore = (name: string) => {
		const model = m.models[name];
		return (
			model === undefined ||
			locked(name) ||
			Object.values(model.fields).some((field) => field.kind === 'state') ||
			relations(m)
				.from.get(name)
				?.some((edge) => edge.targets.some(locked)) === true
		);
	};
	const models = new Set(restored.map((row) => row.model));
	if (!x.writes.some((write) => write.op === 'create') && ![...models].some(needsRestore))
		return "'write'";
	const keys = restored.map((row) => `${row.model}/${row.id}`);
	return `'restore', 'rows', ${c.p(keys)}::jsonb`;
}

/** Builds a `jsonb_build_object` expression for arbitrary key/value SQL pairs (chunked at Postgres's 100-arg limit). */
function jsonObjectSql(entries: readonly (readonly [string, string])[]): string {
	if (entries.length === 0) return `'{}'::jsonb`;
	return Array.from({ length: Math.ceil(entries.length / 50) }, (_, index) => {
		const slice = entries.slice(index * 50, index * 50 + 50);
		return `jsonb_build_object(${slice.flatMap(([k, v]) => [literal(k), v]).join(', ')})`;
	}).join(' || ');
}

const computedSqlCache = new WeakMap<
	EngineManifest,
	ReadonlyMap<string, readonly (readonly [string, string])[]>
>();

/** Compiled generated-column SQL expressions per model, reused to refresh computed fields inside rebased approval images. */
const computedExpressions = Effect.fnUntraced(function* (m: EngineManifest) {
	const cached = computedSqlCache.get(m);
	if (cached !== undefined) return cached;
	const hasAny = Object.values(m.models).some(
		(model) => Object.keys(model.computed ?? {}).length > 0
	);
	if (!hasAny) {
		const empty = new Map<string, readonly (readonly [string, string])[]>();
		computedSqlCache.set(m, empty);
		return empty;
	}
	const objects = yield* schema_objects(schema_slice(m)).pipe(Effect.mapError(from_store));
	const byModel = new Map<string, (readonly [string, string])[]>();
	const MARKER = ' generated always as (';
	const SUFFIX = ') stored';
	for (const obj of objects) {
		if (!obj.id.startsWith('column:')) continue;
		const rest = obj.id.slice('column:'.length);
		const dot = rest.indexOf('.');
		if (dot < 0) continue;
		const model = rest.slice(0, dot),
			col = rest.slice(dot + 1);
		if (m.models[model]?.computed?.[col] === undefined) continue;
		const ddl = obj.create[0] ?? '';
		const at = ddl.indexOf(MARKER);
		if (at < 0 || !ddl.endsWith(SUFFIX)) continue;
		const expr = ddl.slice(at + MARKER.length, ddl.length - SUFFIX.length);
		const list = byModel.get(model) ?? [];
		list.push([col, expr]);
		byModel.set(model, list);
	}
	computedSqlCache.set(m, byModel);
	return byModel;
});

function recomputeJsonSql(
	cat: Catalog,
	table: string,
	cols: readonly (readonly [string, string])[],
	mergedExpr: string
): string {
	if (cols.length === 0) return mergedExpr;
	const nullRow = null_row_sql(table, cat.models.get(table)?.fields.keys() ?? []);
	return `(SELECT to_jsonb(_r) || ${jsonObjectSql(cols.map(([col, expr]) => [col, `to_jsonb(${expr})`]))}
	FROM (SELECT (jsonb_populate_record(${nullRow}, ${mergedExpr})).*) _r)`;
}

export const compileCommit = Effect.fn('Fuselage.compileCommit')(function* (
	m: EngineManifest,
	cat: Catalog,
	x: Commit,
	audit?: AuditMutation,
	part?: Part
): Effect.fn.Return<Sql, FuselageError> {
	const c = new Chain();
	const first = (part?.index ?? 0) === 0,
		last = part === undefined || part.last;
	const mode = x.mode ?? { kind: 'ordinary' as const };
	const erasures = x.erasures ?? [];
	// only an act that erases carries an erasure flag on its rows: no other statement has a column or piece for one
	const erasing = erasures.length > 0;
	const by = actor_id(x.actor);
	const now = `${c.shared('now', x.now)}::timestamptz`;
	const byText = by === null ? 'NULL::text' : `${c.shared('by', by)}::text`;
	const anonymised = erasures.flatMap((spec) =>
		spec.mode === 'anonymise'
			? [
					`(SELECT jsonb_object_agg(${literal(spec.model)} || '/' || id, ${c.p(spec.purge)}::jsonb) FROM jsonb_array_elements_text(${c.p(spec.ids)}::jsonb) id)`
				]
			: []
	);
	gate(c, x.key, x.digest, x.issuedAt, {
		store: `jsonb_build_object('mode', ${restoreContext(m, x, c)}, 'actor', ${byText}, 'at', ${now})`,
		...(anonymised.length === 0 ? {} : { anonymise: `(${anonymised.join(' || ')})` }),
		...(part === undefined ? {} : { part: first ? ('first' as const) : ('later' as const) })
	});
	// built only when used: an unused parameter has no type PostgreSQL can determine
	const operation = () =>
		audit === undefined ? 'NULL::text' : `${c.shared('operation', audit.event.operation_id)}::text`;
	// the act-wide pieces are the first statement's; a later one carries rows and what they queue
	if (first) {
		rate(c, x.rate);
		if (mode.kind === 'approvalDecision' || mode.kind === 'rollback') mode.before?.(c);
		if (x.readGuards?.inconsistent === true) c.assert('false', 'fingerprint');
		if (x.writer.timer) c.assert(timerCurrent(c, x.writer.timer), 'fingerprint');
		const personalMcpCounts = new Map<string, number>();
		for (const w of x.writes) {
			if (
				w.model === 'sys_integration' &&
				w.op === 'create' &&
				w.values['integration'] === 'personal_mcp' &&
				typeof w.values['owner'] === 'string'
			) {
				personalMcpCounts.set(w.values['owner'], (personalMcpCounts.get(w.values['owner']) ?? 0) + 1);
			}
		}
		for (const [owner, adding] of personalMcpCounts) {
			c.assert(
				`(SELECT count(*) FROM sys_integration WHERE integration = 'personal_mcp' AND owner = ${c.p(owner)}) + ${adding} <= 20`,
				'fingerprint'
			);
		}
	}
	if (audit !== undefined && first) {
		c.cte(
			'__fuselage_audit_receipt',
			auditReceipt(audit, (role, value) => c.shared(role, value))
		);
		if ((audit.acknowledge?.length ?? 0) > 0 && erasures.length === 0)
			c.cte(
				'acknowledged',
				`UPDATE fus_audit_receipt SET acknowledged_at=clock_timestamp()
	WHERE operation IN (SELECT jsonb_array_elements_text(${c.p(audit.acknowledge ?? [])}::jsonb)) AND acknowledged_at IS NULL AND expired_at IS NULL`
			);
	}
	/** The engine columns a model declares, stamped from the act's one `now` and actor (a system table may declare few). */
	const stamps = (table: string, op: 'create' | 'update', given: readonly string[] = []) => {
		const fields = cat.models.get(table)?.fields;
		return Object.entries({
			updated_at: now,
			updated_by: byText,
			...(op === 'create' ? { created_at: now, created_by: byText } : {})
		}).filter(([k]) => fields?.has(k) === true && !given.includes(k));
	};

	// the act's rows, each sent once in input order; every row piece reads its group from here
	const seq = seqMeta(m, x.writes, x.today);
	const groups = new Map<string, Group>();
	const data = x.writes.map((w) => {
		const fields = cat.models.get(w.model)?.fields;
		if (fields === undefined)
			throw FuselageError.make(
				'invalid_spec',
				'decode',
				`The write names an unknown model '${w.model}'.`
			);
		const values =
			w.op === 'delete'
				? {}
				: Object.fromEntries(
						Object.entries(w.op === 'create' ? w.values : w.set).flatMap(([k, v]) =>
							cells(k, v, fields.get(k))
						)
					);
		const row: Record<string, Json> = {
			...values,
			id: w.id,
			...(w.op === 'create'
				? w.revision === undefined
					? {}
					: { revision: w.revision }
				: { revision: w.revision })
		};
		const erased = erasing && (w.erased ?? true);
		const carried = w.carried === true;
		const counters = seq.rows.get(w);
		const drawn = Object.entries(counters ?? {}).map(([f, at]) => `${at === null ? '-' : '+'}${f}`);
		const key = [w.model, w.op, erased, carried, ...Object.keys(row).sort(), ...drawn.sort()].join(
			'\0'
		);
		const group = groups.get(key) ?? {
			table: w.model,
			op: w.op,
			erased,
			carried,
			first: w,
			columns: Object.keys(row),
			g: groups.size
		};
		groups.set(key, group);
		return { ...row, $g: group.g, ...(counters === undefined ? {} : { $seq: counters }) };
	});
	c.cte(
		'input',
		`SELECT e.j, e.ord, (e.j->>'$g')::int AS g FROM jsonb_array_elements(${c.p(data)}::jsonb) WITH ORDINALITY AS e(j, ord)`
	);
	const approvables = mode.kind === 'sync' ? approvable(m, cat) : new Set<string>();
	const syncRebase =
		mode.kind === 'sync' &&
		affectedTables(m, cat, x.writes).some((table) => approvables.has(table));
	const computedByModel = syncRebase
		? yield* computedExpressions(m)
		: new Map<string, readonly (readonly [string, string])[]>();
	if (syncRebase) {
		const directGroups = [...groups.values()].filter((g) => approvables.has(g.table));
		c.cte(
			'sync_ap_lock',
			directGroups.length === 0
				? `SELECT NULL::uuid AS id, '[]'::jsonb AS records WHERE false`
				: `SELECT a.id, a.records
	FROM fus_approvals a
	WHERE ${open_sql('a.state')}
		AND EXISTS (
			SELECT 1 FROM jsonb_array_elements(a.records) elem
			JOIN input e ON elem ->> 'collection' = CASE e.g ${directGroups.map((g) => `WHEN ${g.g} THEN ${literal(g.table)}`).join(' ')} END
				AND elem ->> 'id' = e.j ->> 'id'
		)
	ORDER BY a.id FOR UPDATE OF a`
		);
	}
	const syncBaseUpdates: { readonly table: string; readonly sql: string }[] = [];
	if (seq.counters.size > 0) {
		c.cte(
			'seqs',
			`SELECT * FROM jsonb_to_recordset(${c.p([...seq.counters].map(([key, s]) => ({ ...s, k: sequenceKey(key) })))}::jsonb)
	AS v(i int, k jsonb, c int, base int, pre text, width int, post text, text boolean)`
		);
		// `fus_seq (model, field, scope, value)` is the schema area's; `key` is the three as a JSON array; a counter
		// below its floor (`base`) draws from the floor: greatest(value, base) + c
		c.cte(
			'seq',
			`INSERT INTO fus_seq (model, field, scope, value) SELECT v.k->>0, v.k->>1, v.k->>2, v.base + v.c FROM seqs v
	WHERE ${GATED} ON CONFLICT (model, field, scope) DO UPDATE SET value = greatest(fus_seq.value + (
		SELECT v.c FROM seqs v WHERE v.k = jsonb_build_array(excluded.model, excluded.field, excluded.scope)), excluded.value)
	RETURNING jsonb_build_array(model, field, scope) AS key, value AS n`
		);
		c.cte('seqv', 'SELECT v.*, s.n FROM seq s JOIN seqs v ON v.k = s.key');
	}
	const inGroup = (group: Group) =>
		`input e, jsonb_populate_record(${null_row_sql(group.table, cat.models.get(group.table)?.fields.keys() ?? [])}, e.j) r WHERE e.g = ${group.g}`;
	const missing = (group: Group, piece: string) =>
		`(SELECT jsonb_build_object('model', ${literal(group.table)}, 'ids', jsonb_agg(e.j->>'id'))::text FROM input e
	WHERE e.g = ${group.g} AND e.j->>'id' NOT IN (SELECT id FROM ${piece}))`;

	// locks, state moves and an owned child's locked parent are the native rules' (store `rules.ts`), raised at commit
	const pieces: Piece[] = [];
	const on = (table: string) => pieces.filter((p) => p.table === table);
	let n = 0;
	const add = (table: string, op: Write['op'], sql: string, counted?: Group): string => {
		const name = c.cte(`p${n++}`, sql);
		pieces.push({ name, table, op, cascade: false });
		if (counted !== undefined)
			c.assertWith(
				`(SELECT count(*) FROM ${name}) = (SELECT count(*) FROM input WHERE g = ${counted.g})`,
				'conflict',
				missing(counted, name)
			);
		return name;
	};
	const byOp = (op: Write['op']) => [...groups.values()].filter((group) => group.op === op);
	const cause = (group: Group) => (group.erased ? "'erased'" : "'direct'");

	// Deletes, then the referential actions they imply: explicit pieces, so every cascaded or unlinked row is in
	// this statement's images and history. The foreign keys keep their declared actions as the raw-SQL path and a
	// safety net; by the time they run at the end of the statement, no referencing row is left for them.
	const deleteOrder: string[] = [];
	const deleteTables = new Set(byOp('delete').map((group) => group.table));
	const visitDelete = (table: string, seen: Set<string>) => {
		if (deleteOrder.includes(table) || seen.has(table)) return;
		seen.add(table);
		for (const relation of relations(m).all)
			if (relation.targets.includes(table) && deleteTables.has(relation.from))
				visitDelete(relation.from, seen);
		deleteOrder.push(table);
	};
	for (const table of deleteTables) visitDelete(table, new Set());
	let previousDelete: string | undefined;
	for (const table of deleteOrder)
		for (const group of byOp('delete').filter((group) => group.table === table))
			previousDelete = add(
				table,
				'delete',
				`DELETE FROM ${q(table)} t USING ${inGroup(group)}
	AND t.id = r.id AND t.revision = r.revision AND ${GATED}${previousDelete === undefined ? '' : ` AND (SELECT count(*) FROM ${previousDelete}) >= 0`}
	${RETURNING(table, 'delete', cause(group), erasing ? String(group.erased) : undefined)}`,
				group
			);
	cascades(m, cat, c, pieces, deleteTables, stamps, () => `p${n++}`, erasing);

	// creates and updates, children before the parents whose roll-ups they feed
	const order: string[] = [];
	const visit = (t: string, seen: Set<string>) => {
		if (order.includes(t) || seen.has(t)) return;
		seen.add(t);
		for (const r of rollups(m, cat, t)) visit(r.child, seen);
		order.push(t);
	};
	// every model, so a parent the act does not write still takes its derived roll-up write
	for (const t of new Set(
		[...groups.values()].map((group) => group.table).concat(Object.keys(m.models))
	))
		visit(t, new Set());
	for (const table of order) {
		// roll-up deltas from every piece on the child so far (cascades included), new minus old, each side under its `where`
		const folds: Fold[] = [];
		for (const r of rollups(m, cat, table)) {
			const src = on(r.child);
			if (src.length > 0)
				folds.push({
					field: r.field,
					rd: c.cte(`rd${n++}`, yield* rollupDelta(m, cat, c, r, union(src, erasing), erasing))
				});
		}
		const fields = cat.models.get(table)?.fields;
		if (fields === undefined) continue;
		/** A group's drawn `seq` columns and their values; a null `per` value sets none (`NULL`). */
		const seqSets = (group: Group) =>
			Object.entries(seq.rows.get(group.first) ?? {}).map(([f, at]): readonly [string, string] => {
				const field = fields.get(f);
				if (field === undefined)
					throw FuselageError.make(
						'invalid_spec',
						'decode',
						`The sequence names an unknown field '${table}.${f}'.`
					);
				const j = `(e.j->'$seq'->${literal(f)})`;
				return [
					f,
					at === null
						? 'NULL'
						: `(SELECT CASE WHEN s.text THEN s.pre || lpad((s.n - (${j}->>1)::int)::text, greatest(s.width, length((s.n - (${j}->>1)::int)::text)), '0') || s.post
		ELSE (s.n - (${j}->>1)::int)::text END FROM seqv s WHERE s.i = (${j}->>0)::int)::${field.pg}`
				];
			});
		for (const group of byOp('create').filter((group) => group.table === table)) {
			const cols = group.columns;
			const seqs = seqSets(group);
			const system = stamps(table, 'create', cols);
			const revision =
				fields.has('revision') && !cols.includes('revision') ? [['revision', '1'] as const] : [];
			const all = [
				...cols,
				...system.map(([k]) => k),
				...revision.map(([k]) => k),
				...seqs.map(([k]) => k),
				...folds.map((f) => f.field)
			];
			add(
				table,
				'create',
				`INSERT INTO ${q(table)} (${all.map(q).join(', ')})
	SELECT ${[...cols.map((k) => `r.${q(k)}`), ...system.map(([, v]) => v), ...revision.map(([, v]) => v), ...seqs.map(([, v]) => v), ...folds.map((f) => rollupValue(f, '0', 'r.id'))].join(', ')}
	FROM ${inGroup(group)} AND ${GATED} ${RETURNING(table, 'create', cause(group), erasing ? String(group.erased) : undefined)}`
			);
		}
		for (const group of byOp('update').filter((group) => group.table === table)) {
			const drawnSeqs = seqSets(group);
			const updateStamps = stamps(table, 'update', group.columns);
			if (syncRebase && approvables.has(table)) {
				const nullRow = null_row_sql(table, fields.keys());
				const colDiff = (col: string) => {
					const pg = [...fields.values()].find((f) => f.column === col)?.pg;
					return pg === 'point' || pg === 'json'
						? `t.${q(col)}::text IS DISTINCT FROM (ap.o_row).${q(col)}::text`
						: `t.${q(col)} IS DISTINCT FROM (ap.o_row).${q(col)}`;
				};
				const mergeSet = (col: string, incoming: string) =>
					`${q(col)} = CASE WHEN ap.has_obj IS TRUE AND ${colDiff(col)} THEN t.${q(col)} WHEN ap.has_o IS TRUE AND ap.has_obj IS NOT TRUE AND t.${q(col)} IS NOT NULL THEN t.${q(col)} ELSE ${incoming} END`;
				const sets = group.columns
					.filter((k) => k !== 'id' && k !== 'revision')
					.map((k) => mergeSet(k, `r.${q(k)}`))
					.concat(drawnSeqs.map(([k, v]) => mergeSet(k, v)));
				const pieceName = add(
					table,
					'update',
					`UPDATE ${q(table)} t SET ${[...sets, ...updateStamps.map(([k, v]) => `${q(k)} = ${v}`), ...folds.map((f) => `${q(f.field)} = ${rollupValue(f, `t.${q(f.field)}`, 't.id')}`), 'revision = t.revision + 1'].join(', ')}
	FROM input e
	CROSS JOIN LATERAL jsonb_populate_record(${nullRow}, e.j) r
	LEFT JOIN LATERAL (
		SELECT (elem ? 'o') AS has_o,
			(jsonb_typeof(elem -> 'o') = 'object') AS has_obj,
			(jsonb_populate_record(${nullRow}, CASE WHEN jsonb_typeof(elem -> 'o') = 'object' THEN elem -> 'o' END)) AS o_row
		FROM sync_ap_lock a
		CROSS JOIN LATERAL jsonb_array_elements(a.records) elem
		WHERE elem ->> 'collection' = ${literal(table)} AND elem ->> 'id' = r.id::text
		LIMIT 1
	) ap ON true
	WHERE e.g = ${group.g} AND t.id = r.id AND t.revision = r.revision AND ${GATED} ${RETURNING(table, 'update', cause(group), erasing ? String(group.erased) : undefined)}`,
					group
				);
				const patchEntries: (readonly [string, string])[] = [
					...group.columns
						.filter((k) => k !== 'id' && k !== 'revision')
						.map((k) => [k, `to_jsonb(r.${q(k)})`] as const),
					...drawnSeqs.map(([k, v]) => [k, `to_jsonb(${v})`] as const),
					...updateStamps.map(([k, v]) => [k, `to_jsonb(${v})`] as const)
				];
				syncBaseUpdates.push({
					table,
					sql: `SELECT ${literal(table)}::text AS c, r.id::text AS id, p.revision, p.o AS old_live, ${jsonObjectSql(patchEntries)} AS patch
	FROM input e
	CROSS JOIN LATERAL jsonb_populate_record(${nullRow}, e.j) r
	JOIN ${pieceName} p ON p.id = r.id::text
	WHERE e.g = ${group.g}`
				});
			} else {
				const sets = group.columns
					.filter((k) => k !== 'id' && k !== 'revision')
					.map((k) => `${q(k)} = r.${q(k)}`)
					.concat(drawnSeqs.map(([k, v]) => `${q(k)} = ${v}`));
				add(
					table,
					'update',
					`UPDATE ${q(table)} t SET ${[...sets, ...updateStamps.map(([k, v]) => `${q(k)} = ${v}`), ...folds.map((f) => `${q(f.field)} = ${rollupValue(f, `t.${q(f.field)}`, 't.id')}`), 'revision = t.revision + 1'].join(', ')}
	FROM ${inGroup(group)} AND t.id = r.id AND t.revision = r.revision AND ${GATED} ${RETURNING(table, 'update', cause(group), erasing ? String(group.erased) : undefined)}`,
					group
				);
			}
		}
		// rows the act did not write whose roll-ups moved: one derived write each, never twice in one statement
		if (folds.length > 0)
			add(
				table,
				'update',
				derivedRollup(
					table,
					folds,
					stamps(table, 'update')
						.filter(([k]) => k === 'updated_at')
						.map(([k, v]) => `${q(k)} = ${v}`),
					on(table)
						.map((p) => ` AND t.id::text NOT IN (SELECT id FROM ${p.name})`)
						.join(''),
					erasing
				)
			);
	}

	const hasWrites = pieces.length > 0;
	c.cte(
		'allp',
		hasWrites
			? union(pieces, erasing)
			: `SELECT NULL::text AS c, NULL::text AS id, NULL::int AS revision, NULL::text AS op, NULL::text AS cause,${erasing ? ' false AS erased,' : ''} NULL::jsonb AS o, NULL::jsonb AS n WHERE false`
	);
	// the approval lock (lock.ts); a decision's own rollback is the request's, and inbound remote sync rebases open
	// approvals in place rather than blocking on them
	const hit =
		mode.kind !== 'rollback' && mode.kind !== 'sync' && hasWrites
			? lockPieces(
					m,
					cat,
					c,
					x.actor,
					'allp',
					erasing,
					mode.kind === 'approvalDecision' ? mode.request : undefined,
					mode.kind === 'resubmit' ? mode.request : undefined,
					x.previewBy
				)
			: null;
	if (syncRebase && hasWrites) {
		c.cte(
			'sync_base_patch',
			syncBaseUpdates.length > 0
				? syncBaseUpdates.map((u) => u.sql).join(' UNION ALL ')
				: `SELECT NULL::text AS c, NULL::text AS id, NULL::int AS revision, NULL::jsonb AS old_live, NULL::jsonb AS patch WHERE false`
		);
		c.cte(
			'sync_ap_targets',
			`SELECT a.id, a.records
	FROM fus_approvals a
	WHERE ${open_sql('a.state')}
		AND EXISTS (
			SELECT 1 FROM jsonb_array_elements(a.records) elem
			JOIN allp p ON elem ->> 'collection' = p.c AND elem ->> 'id' = p.id
		)
	ORDER BY a.id FOR UPDATE OF a`
		);
		const computedTables = [...new Set(syncBaseUpdates.map((u) => u.table))].filter(
			(table) => (computedByModel.get(table)?.length ?? 0) > 0
		);
		const recomputeO = (mergedExpr: string) =>
			computedTables.length === 0
				? mergedExpr
				: `CASE u.c ${computedTables
						.map(
							(table) =>
								`WHEN ${literal(table)} THEN ${recomputeJsonSql(cat, table, computedByModel.get(table) ?? [], mergedExpr)}`
						)
						.join(' ')} ELSE ${mergedExpr} END`;
		capturePiece(
			c,
			'sync_ap_rebase',
			'fus_approvals',
			`UPDATE fus_approvals a
	SET records = (
		SELECT coalesce(jsonb_agg(
			CASE
				WHEN d.id IS NOT NULL THEN elem || '{"before": null, "o": null, "rebased": true}'::jsonb
				WHEN u.id IS NOT NULL THEN
					CASE
						WHEN NOT (elem ? 'o') THEN elem || jsonb_build_object('before', u.revision)
						WHEN jsonb_typeof(elem -> 'o') = 'object' THEN elem || jsonb_build_object('o', ${recomputeO(`(elem -> 'o') || u.patch`)}, 'rebased', true)
						ELSE elem || jsonb_build_object('op', 'update', 'before', 0, 'o', ${recomputeO(`coalesce(u.old_live, '{}'::jsonb) || u.patch`)}, 'rebased', true)
					END
				WHEN cr.id IS NOT NULL AND elem ->> 'op' = 'delete' THEN elem || jsonb_build_object('before', cr.revision, 'o', cr.n, 'rebased', true)
				WHEN dr.id IS NOT NULL AND NOT (elem ? 'o') THEN elem || jsonb_build_object('before', dr.revision)
				ELSE elem
			END
			ORDER BY ord
		), '[]'::jsonb)
		FROM jsonb_array_elements(a.records) WITH ORDINALITY AS e(elem, ord)
		LEFT JOIN LATERAL (SELECT p.id FROM allp p WHERE p.op = 'delete' AND p.c = elem ->> 'collection' AND p.id = elem ->> 'id' LIMIT 1) d ON true
		LEFT JOIN LATERAL (SELECT u.c, u.id, u.revision, u.old_live, u.patch FROM sync_base_patch u WHERE u.c = elem ->> 'collection' AND u.id = elem ->> 'id' LIMIT 1) u ON true
		LEFT JOIN LATERAL (SELECT p.id, p.revision, p.n FROM allp p WHERE p.op = 'create' AND p.c = elem ->> 'collection' AND p.id = elem ->> 'id' LIMIT 1) cr ON true
		LEFT JOIN LATERAL (SELECT p.id, p.revision FROM allp p WHERE p.op = 'update' AND p.cause = 'derived' AND p.c = elem ->> 'collection' AND p.id = elem ->> 'id' LIMIT 1) dr ON true
	)
	FROM sync_ap_targets tgt
	WHERE a.id = tgt.id AND ${GATED}`
		);
		capturePiece(
			c,
			'sync_ap_notify',
			'approval_request',
			`UPDATE approval_request SET revision = revision + 1 WHERE id IN (SELECT id FROM sync_ap_rebase) AND ${GATED}`
		);
	}
	if (mode.kind === 'approvalDecision' && hit !== null)
		c.assertWith(
			`NOT EXISTS (SELECT 1 FROM ${hit})`,
			'under_approval',
			`(SELECT id::text || ' An approval decision cannot change another held request.' FROM ${hit} LIMIT 1)`
		);
	// built only when used: an unused parameter has no type PostgreSQL can determine
	const request = () =>
		mode.kind === 'approval'
			? `coalesce(${hit === null ? 'NULL' : `(SELECT id FROM ${hit} LIMIT 1)`}, ${c.p(mode.request_id)}::uuid)`
			: mode.kind === 'approvalDecision'
				? `${c.p(mode.request)}::uuid`
				: hit === null
					? 'NULL::uuid'
					: `(SELECT id FROM ${hit} LIMIT 1)`;
	// history for every row piece of a model keyed by uuid, plus `sys_user` (text column storing member uuids)
	const historied = pieces.filter(
		(piece) =>
			cat.models.get(piece.table)?.fields.get('id')?.pg === 'uuid' || piece.table === 'sys_user'
	);
	if (historied.length > 0) {
		c.cte(
			'history_source',
			`SELECT x.*, ${now} AS at, ${c.shared('actor', actor_ref(x.actor))}::text AS actor FROM (${union(historied, erasing)}) x
	${erasures.some((spec) => spec.mode === 'remove') ? "WHERE NOT x.erased OR x.op <> 'delete' OR x.cause = 'erased'" : ''}`
		);
		history_piece(c, 'history_source', {
			restored: x.restored ?? [],
			request: request(),
			operation: operation(),
			...(erasing ? { erased: true as const } : {}),
			...(historied.every((piece) => cat.models.get(piece.table)?.fields.get('id')?.pg === 'uuid')
				? { uuid: true as const }
				: {})
		});
	}
	if (mode.kind === 'approval' || mode.kind === 'resubmit') mode.pieces(c, hit);
	if (erasing && hasWrites) erasePieces(c, erasures, audit === undefined ? null : operation());
	c.cte('effectp', erasing ? 'SELECT * FROM allp WHERE NOT erased' : 'SELECT * FROM allp');
	// carried rows are storage only: no model effect, write event or wake (they still reach live readers and syncs)
	const carried = x.writes.filter((write) => write.carried === true);
	const own =
		carried.length === 0
			? 'effectp'
			: c.cte(
					'ownp',
					`SELECT * FROM effectp x WHERE NOT (${c.p(Object.fromEntries(carried.map((write) => [`${write.model}/${write.id}`, true])))}::jsonb ? (x.c || '/' || x.id))`
				);
	const written = new Set(pieces.map((piece) => piece.table));
	if (mode.kind !== 'rollback' && (mode.kind !== 'approvalDecision' || mode.stands)) {
		const requests = [
			...(hit === null ? [] : [`SELECT id,records FROM ${hit}`]),
			...(mode.kind === 'approval' ? ['SELECT id,records FROM ap_state'] : [])
		];
		const allWrites = part?.act ?? x.writes;
		const dynamicCrons = compileTimers(m).dynamicCrons;
		let writtenZones: Map<string, Set<string>> | undefined;
		if (dynamicCrons.length > 0) {
			for (const dc of dynamicCrons) {
				for (const w of allWrites) {
					if (w.model !== dc.model || w.op === 'delete') continue;
					const src = w.op === 'create' ? w.values : w.set;
					const val = src[dc.column] ?? src[dc.field];
					if (typeof val === 'string' && is_zone(val)) {
						writtenZones ??= new Map();
						const key = `${dc.model}.${dc.column}`;
						let set = writtenZones.get(key);
						if (set === undefined) {
							set = new Set();
							writtenZones.set(key, set);
						}
						set.add(val);
					}
				}
			}
		}
		queue_effects(
			m,
			c,
			x.now,
			x.writer,
			own,
			x.key,
			requests.length === 0 ? null : c.cte('effect_requests', requests.join(' UNION ALL ')),
			part === undefined ? undefined : { index: part.index, last: part.last },
			{
				...(part === undefined ? { touchedModels: written } : {}),
				...(writtenZones === undefined ? {} : { writtenZones })
			}
		);
	}
	// a sync write is irreversible: a record an approval request holds queues only once it is approved (approvals.ts),
	// generic rollback skips this hook; the sync rollback owner explicitly queues its peers' recovery images
	// (a write on a held record queues what that request does not hold; a routed write that opened its own, nothing)
	if (
		mode.kind !== 'approvalDecision' &&
		mode.kind !== 'rollback' &&
		(mode.kind !== 'approval' || hit !== null)
	)
		syncOutboxPiece(
			m,
			c,
			x.now,
			written,
			x.actor,
			hit !== null
				? c.cte(
						'effect_free',
						`SELECT * FROM effectp x WHERE NOT EXISTS (SELECT 1 FROM ${hit} h CROSS JOIN LATERAL jsonb_array_elements(h.records) r
	WHERE r ->> 'collection' = x.c AND r ->> 'id' = x.id)${mode.kind !== 'approval' ? '' : ` AND EXISTS (SELECT 1 FROM ${hit})`}`
					)
				: syncRebase && hasWrites
					? c.cte(
							'effect_free',
							`SELECT * FROM effectp x WHERE NOT EXISTS (SELECT 1 FROM sync_ap_targets h CROSS JOIN LATERAL jsonb_array_elements(h.records) r
	WHERE r ->> 'collection' = x.c AND r ->> 'id' = x.id)`
						)
					: 'effectp'
		);
	if (first && x.runs.length > 0) enqueue(c, x.runs, { when: GATED, conflict: 'replace' });
	queueWrittenTexts(m, c, x.now, written);
	if ((x.notices?.length ?? 0) > 0)
		noticeInsert(
			c,
			'notices',
			x.notices ?? [],
			x.now,
			GATED,
			x.teams,
			m.workspace.signup?.policies,
			m.workspace
		);
	if (last)
		x.pieces?.(
			c,
			part === undefined
				? 'allp'
				: c.cte(
						'actp',
						`SELECT c, id, revision FROM allp UNION ALL SELECT c, id, revision FROM ${PARTS}`
					)
		);

	// in the act's own order (the input's; `records[0]` is what was written), anything else after by model and id; a
	// split act's last statement reads the earlier statements' rows back, at the revision a later roll-up left them
	const outcome = () => {
		const records =
			part === undefined
				? `(SELECT coalesce(jsonb_agg(jsonb_build_object('model', x.c, 'id', x.id, 'revision', x.revision) ORDER BY i.ord NULLS LAST, x.c, x.id), '[]'::jsonb)
		FROM allp x LEFT JOIN input i ON i.j->>'id' = x.id WHERE ${erasing ? "x.cause IN ('direct', 'erased')" : "x.cause = 'direct'"})`
				: `(SELECT coalesce(jsonb_agg(jsonb_build_object('model', w.c, 'id', w.id, 'revision', coalesce(a.revision, w.deleted, CASE w.c ${[
						...new Set(part.act.map((w) => w.model))
					]
						.map(
							(table) =>
								`WHEN ${literal(table)} THEN (SELECT t.revision FROM ${q(table)} t WHERE t.id = w.id::${cat.models.get(table)?.fields.get('id')?.pg ?? 'text'})`
						)
						.join(' ')} END)) ORDER BY w.ord), '[]'::jsonb)
		FROM (SELECT e.j->>0 AS c, e.j->>1 AS id, (e.j->>2)::int AS deleted, e.ord
		FROM jsonb_array_elements(${c.p(part.act.map((w) => [w.model, w.id, w.op === 'delete' ? w.revision + 1 : null]))}::jsonb) WITH ORDINALITY AS e(j, ord)) w
		LEFT JOIN (SELECT c, id, max(revision) AS revision FROM allp GROUP BY c, id) a ON a.c = w.c AND a.id = w.id)`;
		const commitOutcome = () =>
			`jsonb_build_object('kind', 'committed', 'output', ${c.p(JSON.stringify(x.output))}::jsonb, 'records', ${records}${x.unchanged === undefined ? '' : `, 'unchanged', ${c.p(JSON.stringify(x.unchanged))}::jsonb`})`;
		return mode.kind === 'resubmit' && mode.pending
			? `jsonb_build_object('kind', 'pending_approval', 'request_id', ${c.p(mode.request)}::text, 'records', ${records})`
			: mode.kind !== 'approval'
				? commitOutcome()
				: `CASE WHEN ${hit === null ? 'false' : `EXISTS (SELECT 1 FROM ${hit})`} THEN ${commitOutcome()}
		ELSE jsonb_build_object('kind', 'pending_approval', 'request_id', ${c.p(mode.request_id)}::text, 'records', ${records}) END`;
	};
	const result = last ? answer(c, x.key, x.digest, outcome()) : 'NULL::jsonb AS outcome';
	const tables = affectedTables(m, cat, x.writes);
	return c.sql(
		// the row images aggregate as json text, a copy of their bytes: a jsonb aggregate holds every row as a tree
		`${result}, (SELECT coalesce(json_agg(x.v ORDER BY x.k, x.ord), '[]'::json) FROM (SELECT 0 AS k, 0::bigint AS ord,
	json_build_object('model', c, 'id', id, 'op', op, 'revision', revision, 'transaction', pg_current_xact_id()::text,
	'old', ${storedImageSql(cat, tables, 'o')}, 'new', ${storedImageSql(cat, tables, 'n')}, 'cause', cause) AS v FROM allp
	UNION ALL SELECT 1, e.ord, e.v::json FROM jsonb_array_elements(${captureRows(c)}) WITH ORDINALITY AS e(v, ord)) x) AS captured, ${next_due(c)} AS next_due,
	${timerDisarmedSql(c)} AS timer_disarmed, (${settledTimerDueSql(c, next_due(c))})::text AS settled_due,
	(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM allp WHERE c = 'sys_integration'
	AND (o IS NULL OR n IS NULL OR (o->'configuration', o->'active', o->'integration', o->'import_start')
	IS DISTINCT FROM (n->'configuration', n->'active', n->'integration', n->'import_start'))) AS changed_instances, ${x.readGuards === undefined ? 'false' : GATED} AS read_guards_applied${mode.kind === 'approvalDecision' ? ', (SELECT count(*) FROM up)::int AS approval_decided' : ''}${
		audit === undefined
			? ''
			: `, json_build_object('at', ${now}::text, 'committed_at', ${c.shared('audit_at', audit.event.at)}::timestamptz::text, 'records', ${
					historied.length === 0
						? "'[]'::json"
						: `(SELECT coalesce(json_agg(json_build_object('model', x.c, 'id', x.id, 'revision', x.revision, 'op', x.op, 'cause', x.cause)
	ORDER BY x.c, x.id, x.revision), '[]'::json) FROM history_source x)`
				}) AS audited`
	}`
	);
});

/**
 * The referential actions a statement's deletes imply, as pieces of the same statement: each `cascade` child deleted
 * and each `set_null` child unlinked once, parents before children, a self-referencing tree followed to its leaves.
 * A row the act also writes directly is a conflict: one statement changes a row once.
 */
function cascades(
	m: EngineManifest,
	cat: Catalog,
	c: Chain,
	pieces: Piece[],
	deleted: ReadonlySet<string>,
	stamps: (table: string, op: 'update') => (readonly [string, string])[],
	name: () => string,
	erasing: boolean
): void {
	type Edge = {
		child: string;
		parent: string;
		column: string;
		pg: string;
		action: 'cascade' | 'set_null';
	};
	const edges: Edge[] = relations(m).all.flatMap((rel) => {
		const action = rel.spec.on_delete ?? (rel.spec.owned === true ? 'cascade' : 'restrict');
		// a system table's own referential actions stay its foreign keys': it keeps no workspace history
		if (action === 'restrict' || m.models[rel.from]?.table !== undefined) return [];
		return rel.targets.map((parent) => ({
			child: rel.from,
			parent,
			action,
			...edgeColumn(cat, rel.from, rel.fk, parent)
		}));
	});
	const owned = edges.filter((edge) => edge.action === 'cascade');
	// the tables the deletes reach, each after every other table that cascades into it
	const reach = new Set<string>(deleted);
	for (const table of reach)
		for (const edge of owned) if (edge.parent === table) reach.add(edge.child);
	const order: string[] = [];
	const visit = (table: string, path: ReadonlySet<string>) => {
		if (order.includes(table)) return;
		if (path.has(table))
			throw FuselageError.make(
				'invalid_spec',
				'decode',
				`The owned relationships through '${table}' form a cycle a delete cannot follow.`
			);
		for (const edge of owned)
			if (edge.child === table && edge.parent !== table && reach.has(edge.parent))
				visit(edge.parent, new Set([...path, table]));
		order.push(table);
	};
	for (const table of reach) visit(table, new Set());

	const removed = (table: string) => pieces.filter((p) => p.table === table && p.op === 'delete');
	// in an act that erases, a row a referential action reaches from an erased one is erased too
	const flag = erasing ? ', erased' : '';
	const deletes = (table: string) =>
		removed(table)
			.map((p) => `SELECT id${flag} FROM ${p.name}`)
			.join(' UNION ALL ');
	const referencing = (edge: Edge) =>
		`SELECT t.id::text AS id${erasing ? ', p.erased' : ''} FROM ${q(edge.child)} t JOIN (${deletes(edge.parent)}) p ON t.${q(edge.column)} = p.id::${edge.pg}`;
	/** The targets keyed by `table`'s own id, less the rows its earlier pieces already delete. */
	const targets = (table: string, from: string) => {
		const id = cat.models.get(table)?.fields.get('id')?.pg ?? 'text';
		return c.cte(
			name(),
			`SELECT t.id::${id} AS id${erasing ? ', bool_or(t.erased) AS erased' : ''} FROM (${from}) t
	WHERE ${
		removed(table)
			.map((p) => `t.id NOT IN (SELECT id FROM ${p.name})`)
			.join(' AND ') || 'true'
	} GROUP BY t.id`
		);
	};
	const piece = (table: string, op: 'delete' | 'update', target: string, sql: string) => {
		const id = c.cte(name(), sql);
		pieces.push({ name: id, table, op, cascade: true });
		c.assertWith(
			`(SELECT count(*) FROM ${id}) = (SELECT count(*) FROM ${target})`,
			'conflict',
			`(SELECT jsonb_build_object('model', ${literal(table)}, 'ids', jsonb_agg(x.id::text))::text FROM ${target} x WHERE x.id::text NOT IN (SELECT id FROM ${id}))`
		);
	};
	for (const table of order) {
		const into = owned.filter(
			(edge) => edge.child === table && removed(edge.parent).length > 0 && edge.parent !== table
		);
		const tree = owned.filter((edge) => edge.child === table && edge.parent === table);
		if (into.length === 0 && (tree.length === 0 || removed(table).length === 0)) continue;
		const base = [...into, ...tree].map(referencing).join(' UNION ALL ');
		const target = targets(
			table,
			tree.length === 0
				? base
				: `WITH RECURSIVE reached(id${flag}) AS (${base} UNION ${tree
						.map(
							(edge) =>
								`SELECT t.id::text${erasing ? ', r.erased' : ''} FROM ${q(table)} t JOIN reached r ON t.${q(edge.column)} = r.id::${edge.pg}`
						)
						.join(' UNION ')}) SELECT * FROM reached`
		);
		piece(
			table,
			'delete',
			target,
			`DELETE FROM ${q(table)} t USING ${target} x WHERE t.id = x.id AND ${GATED} ${RETURNING(table, 'delete', "'cascade'", erasing ? 'x.erased' : undefined)}`
		);
	}
	for (const table of new Set(
		edges.filter((edge) => edge.action === 'set_null').map((edge) => edge.child)
	)) {
		const unlinked = edges.filter(
			(edge) =>
				edge.child === table && edge.action === 'set_null' && removed(edge.parent).length > 0
		);
		if (unlinked.length === 0) continue;
		const target = targets(table, unlinked.map(referencing).join(' UNION ALL '));
		piece(
			table,
			'update',
			target,
			`UPDATE ${q(table)} t SET ${[
				...unlinked.map(
					(edge) =>
						`${q(edge.column)} = CASE WHEN t.${q(edge.column)}::text IN (SELECT id FROM (${deletes(edge.parent)}) p) THEN NULL ELSE t.${q(edge.column)} END`
				),
				...stamps(table, 'update').map(([k, v]) => `${q(k)} = ${v}`),
				'revision = t.revision + 1'
			].join(', ')}
	FROM ${target} x WHERE t.id = x.id AND ${GATED} ${RETURNING(table, 'update', "'cascade'", erasing ? 'x.erased' : undefined)}`
		);
	}
}

/** The native action closure also bounds numeric decoding and locks before any domain mutation. */
export function affectedTables(
	m: EngineManifest,
	cat: Catalog,
	writes: readonly Write[]
): string[] {
	const affected = new Set(writes.map((write) => write.model));
	const deleted = new Set(
		writes.filter((write) => write.op === 'delete').map((write) => write.model)
	);
	for (let changed = true; changed;) {
		changed = false;
		for (const relation of relations(m).all) {
			if (!relation.targets.some((target) => deleted.has(target))) continue;
			const action =
				relation.spec.on_delete ?? (relation.spec.owned === true ? 'cascade' : 'restrict');
			if (action === 'restrict') continue;
			if (!affected.has(relation.from)) {
				affected.add(relation.from);
				changed = true;
			}
			if (action === 'cascade' && !deleted.has(relation.from)) {
				deleted.add(relation.from);
				changed = true;
			}
		}
		for (const table of Object.keys(m.models))
			if (
				!affected.has(table) &&
				rollups(m, cat, table).some((rollup) => affected.has(rollup.child))
			) {
				affected.add(table);
				changed = true;
			}
	}
	return [...affected].sort();
}

/**
 * The outcome record: a refusal or conflict decided after guest code or inside Postgres, recorded with the
 * rate increment so a replay answers it without re-running guest code, and so refused attempts count.
 */
export function compile_outcome_record(
	x: Pick<Commit, 'key' | 'digest' | 'issuedAt' | 'rate'>,
	outcome: Json
): Sql {
	const c = new Chain();
	gate(c, x.key, x.digest, x.issuedAt);
	rate(c, x.rate);
	return c.sql(
		`${answer(c, x.key, x.digest, `${c.p(JSON.stringify(outcome))}::jsonb`)}, '[]'::jsonb AS captured, NULL::timestamptz AS next_due, '[]'::jsonb AS changed_instances`
	);
}

/** Columns history never keeps: the generated search document, the translations, the platform embedding and the record label. */
const UNHISTORIED_COLUMNS: readonly string[] = [
	SEARCH_COLUMN,
	I18N_COLUMN,
	EMBEDDING_COLUMN,
	RECORD_LABEL_COLUMN
];
const UNHISTORIED = `ARRAY[${UNHISTORIED_COLUMNS.map(literal).join(', ')}]`;
/** A numeric cell's text as PostgreSQL writes it. */
const DECIMAL = /^-?\d+(\.\d+)?$/;
/**
 * Captured images as history keeps them (`x.n - UNHISTORIED`): without the unhistoried columns, and each exact numeric
 * cell `storedImageSql` sent as text the JSON number the row's own `to_jsonb` holds.
 */
const historyImages = (cat: Catalog) => {
	const exact = new Map<string, ReadonlySet<string>>();
	const columns = (model: string) => {
		const known = exact.get(model);
		if (known !== undefined) return known;
		const found = new Set(
			[...(cat.models.get(model)?.fields.values() ?? [])].flatMap((field) =>
				(field.pg === 'numeric' || field.pg === 'int8') && field.computed !== true
					? [field.column]
					: []
			)
		);
		exact.set(model, found);
		return found;
	};
	return (model: string, image: RowData | null): Json =>
		image === null
			? null
			: Object.fromEntries(
					Object.entries(image).flatMap(([column, value]): (readonly [string, Json])[] =>
						UNHISTORIED_COLUMNS.includes(column)
							? []
							: [
									[
										column,
										columns(model).has(column) && typeof value === 'string' && DECIMAL.test(value)
											? Number(value)
											: value
									]
								]
					)
				);
};
/**
 * Purge prior history and notices while retaining the direct erasure's own receipt. With durable audit
 * (`operation`, the statement's audit operation) the purge waits for the external acknowledgement instead.
 */
function erasePieces(c: Chain, erasures: readonly Erasure[], operation: string | null): void {
	// A request holding an erased row goes with it: its log names the record and may quote it. Each is found by key, the
	// requests on the record (`fus_approvals__target`) and those holding it (`fus_approvals__records`), never among all.
	purgeProposals(
		c,
		`${GATED} AND a.id = ANY(ARRAY(SELECT r.id FROM allp x CROSS JOIN LATERAL (
			SELECT t.id FROM fus_approvals t WHERE t.collection = x.c AND t.record = x.id
			UNION ALL SELECT t.id FROM fus_approvals t WHERE t.records @> jsonb_build_array(jsonb_build_object('collection', x.c, 'id', x.id))) r
		WHERE x.erased AND (x.op = 'delete' OR x.cause = 'erased')))`,
		`SELECT m.id FROM allp x JOIN sys_notification m ON m.link ->> 'model' = x.c AND m.link ->> 'id' = x.id
		WHERE ${GATED} AND x.erased AND x.op = 'delete'`
	);
	// without durable audit, each erased record's history goes by its key (history keeps uuid records only): a join may
	// hash the whole history
	if (erasures.some((e) => e.mode === 'remove'))
		c.cte(
			'erase_removed',
			operation !== null
				? `INSERT INTO fus_audit_erase(operation,collection,record,revision,mode,keep_marker)
			SELECT ${operation},x.c,x.id::uuid,x.revision,'remove',x.cause='erased'
			FROM allp x WHERE x.erased AND x.op='delete' AND x.id ~* '${UUID_PATTERN.source}' AND ${GATED}
			ON CONFLICT DO NOTHING RETURNING record`
				: `DELETE FROM fus_history h USING allp x WHERE h.record = ANY(ARRAY(SELECT e.id::uuid FROM allp e
			WHERE e.erased AND e.op = 'delete' AND e.id ~* '${UUID_PATTERN.source}'))
			AND x.erased AND x.op = 'delete' AND fus_history_matches(h.collection,h.meta,x.c) AND h.record::text = x.id
			AND NOT (x.cause='erased' AND h.revision=x.revision) AND ${GATED}`
		);
	for (const [index, e] of erasures.entries()) {
		if (e.mode === 'remove') continue;
		const fields = `ARRAY(SELECT jsonb_array_elements_text(${c.p(e.purge)}::jsonb))`;
		if (operation !== null) {
			const ids = `(SELECT jsonb_array_elements_text(${c.p(e.ids)}::jsonb))`;
			c.cte(
				`erase_anonymised${index}`,
				`INSERT INTO fus_audit_erase(operation,collection,record,revision,mode,purge,keep_marker)
			SELECT ${operation},x.c,x.id::uuid,x.revision,'anonymise',${fields},true FROM allp x
			WHERE x.c=${literal(e.model)} AND x.id IN ${ids} AND ${GATED} ON CONFLICT DO NOTHING RETURNING record`
			);
			continue;
		}
		// with them goes any translation raw SQL left there
		const historicalFields = `(fus_history_purge_fields(h.meta->>'schema',${literal(e.model)},${fields})||${literal(I18N_COLUMN)}::text)`;
		// each record's history by its key
		const keys = `ARRAY(SELECT id::uuid FROM jsonb_array_elements_text(${c.p(e.ids)}::jsonb) id WHERE id ~* '${UUID_PATTERN.source}')`;
		const at = `fus_history_matches(h.collection,h.meta,${literal(e.model)}) AND h.record = ANY(${keys}) AND h.changes ?| ${historicalFields}
		AND h.revision < (SELECT min(x.revision) FROM allp x WHERE x.c=${literal(e.model)} AND x.id=h.record::text)`;
		c.cte(
			`purge${index}`,
			`UPDATE fus_history h SET changes = h.changes - ${historicalFields} WHERE ${at} AND (h.changes - ${historicalFields} <> '{}'::jsonb OR h.cause='erased') AND ${GATED}`
		);
		c.cte(
			`purge_empty${index}`,
			`DELETE FROM fus_history h WHERE ${at} AND h.cause<>'erased' AND h.changes - ${historicalFields} = '{}'::jsonb AND ${GATED}`
		);
	}
}

/**
 * Persist the authored revision from an identified source's row images (`c, id, revision, at, actor, op, cause, o, n`,
 * and `erased` in an act that erases, which keeps an anonymised revision's whole image); a restore marks its records'
 * direct revisions. `uuid`: every source id is a uuid key, so none is tested.
 */
export function history_piece(
	c: Chain,
	source: string,
	options: {
		readonly restored?: Commit['restored'];
		readonly request?: string;
		readonly operation?: string;
		readonly erased?: true;
		readonly uuid?: true;
	} = {}
): void {
	const restored = options.restored ?? [];
	const keyed =
		options.uuid === true
			? `${source} x`
			: `(SELECT * FROM ${source} x WHERE x.id::text ~* '${UUID_PATTERN.source}') x`;
	const versions = c.cte(
		`${source}_versions`,
		`SELECT current.model, current.schema::text AS schema FROM fus_history_current current
	JOIN fus_history_schema definition ON definition.id=current.schema AND definition.model=current.model
	WHERE current.active AND current.model IN (SELECT DISTINCT c FROM ${source})`
	);
	c.assert(
		`NOT EXISTS (SELECT 1 FROM ${keyed} WHERE x.c NOT IN (SELECT model FROM ${versions}))`,
		'schema',
		'History requires a registered schema version',
		'true'
	);
	const marks =
		restored.length === 0
			? null
			: c.p(Object.fromEntries(restored.map((r) => [`${r.model}/${r.id}`, r.revision])));
	const mark =
		marks === null ? 'false' : `(x.cause = 'direct' AND ${marks}::jsonb ? (x.c || '/' || x.id))`;
	const from = marks === null ? 'NULL::int' : `(${marks}::jsonb ->> (x.c || '/' || x.id))::int`;
	// an update keeps a full image when no revision of its record has the current schema version: a version never
	// comes back once replaced (`fus_history_register`), so the latest revision alone tells, whatever the record's count
	c.cte(
		`history_${source}`,
		`INSERT INTO fus_history (collection, record, revision, at, actor, op, cause, changes, restored_from, request, operation, meta)
	SELECT x.c, x.id::uuid, x.revision, x.at, x.actor, x.op, CASE WHEN ${mark} THEN 'restored' ELSE x.cause END,
		CASE WHEN x.op='create'${options.erased === true ? " OR (x.erased AND x.op='update')" : ''} OR version.full THEN x.n - ${UNHISTORIED} WHEN x.op='delete' THEN '{}'::jsonb
		ELSE (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) FROM jsonb_each(x.n) AS e(k, v)
			WHERE k NOT IN ('revision', 'updated_at', 'updated_by') AND k <> ALL (${UNHISTORIED}) AND x.o->k IS DISTINCT FROM v) END,
		CASE WHEN ${mark} THEN ${from} END, ${options.request ?? 'NULL::uuid'}, ${options.operation ?? 'NULL::text'},
		jsonb_build_object('id',x.id,'revision',version.i->'revision','updated_at',version.i->'updated_at','updated_by',version.i->'updated_by','created_at',version.i->'created_at','created_by',version.i->'created_by','schema',v.schema,'full',version.full)
	FROM ${keyed} JOIN ${versions} v ON v.model = x.c
	CROSS JOIN LATERAL (SELECT coalesce(x.n, x.o) AS i, x.op='update' AND (SELECT h.meta->>'schema' FROM fus_history h
		WHERE h.collection=x.c AND h.record=x.id::uuid ORDER BY h.revision DESC LIMIT 1) IS DISTINCT FROM v.schema AS full) version`
	);
}
/**
 * Runs a commit statement with its audit operation inside it: the receipt is a piece of the statement, so no
 * statement wraps it, and the answer carries what the terminal audit event records.
 */
export const runCommit = Effect.fn('Fuselage.runCommit')(function* (
	db: TenantDbShape,
	cat: Catalog,
	compile: (audit: AuditMutation | undefined) => Effect.Effect<Sql, FuselageError>,
	batch: (statement: Sql) => DbBatch,
	actor: EngineActor,
	erase: boolean,
	/** A split commit's earlier statements (`parts`), sent before `compile`'s in the same transaction. */
	earlier: (
		audit: AuditMutation | undefined
	) => Effect.Effect<readonly Sql[], FuselageError> = () => Effect.succeed([])
) {
	const audit = yield* AuditMutation;
	const before = yield* earlier(audit);
	const statement = yield* compile(audit);
	const sent = batch(statement);
	const results = yield* db
		.transaction({ ...sent, statements: [...before, ...sent.statements] })
		.pipe(Effect.provideService(AuditMutation, undefined));
	const decoded = yield* Effect.forEach(results.slice(0, before.length + 1), (result) =>
		decodeCommitAnswers(result.rows).pipe(
			Effect.mapError((error) => FuselageError.make('bad_answer', 'commit', error.message, error))
		)
	);
	const parts = decoded.map((rows) => rows[0]),
		last = parts.at(-1);
	// the last statement answers; every statement's rows are captured, queued and audited
	const answers: readonly CommitAnswer[] =
		before.length === 0 || last === undefined
			? (decoded[0] ?? [])
			: [
					{
						...last,
						captured: parts.flatMap((part) => part?.captured ?? []),
						next_due:
							parts
								.flatMap((part) =>
									part === undefined || part.next_due === null ? [] : [part.next_due]
								)
								.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null,
						...(parts.some((part) => part?.timer_disarmed === true)
							? { timer_disarmed: true, settled_due: last.settled_due ?? null }
							: {}),
						changed_instances: [...new Set(parts.flatMap((part) => part?.changed_instances ?? []))],
						...(last.audited === undefined
							? {}
							: {
									audited: {
										...last.audited,
										records: parts.flatMap((part) => part?.audited?.records ?? [])
									}
								})
					}
				];
	const answer = answers[0];
	if (audit !== undefined && answer?.audited !== undefined) {
		// the statement sends each row's images once, captured: an audited row takes its own, by model, id and revision
		const images = new Map(
			answer.captured.map((row) => [`${row.model}\u0000${row.id}\u0000${row.revision}`, row])
		);
		const historied = historyImages(cat);
		const records: AuditedRow[] = [];
		for (const row of answer.audited.records) {
			const image = images.get(`${row.model}\u0000${row.id}\u0000${row.revision}`);
			if (image === undefined)
				return yield* FuselageError.make(
					'bug',
					'commit',
					`The commit captured no image of ${row.model} ${row.id} at revision ${row.revision}.`
				);
			records.push({
				...row,
				old: historied(row.model, image.old),
				new: historied(row.model, image.new)
			});
		}
		audit.committed.value = {
			outcome: answer.outcome,
			at: answer.audited.at,
			actor: actor_ref(actor),
			committedAt: answer.audited.committed_at,
			records,
			erase
		};
	}
	return answers;
});
/** The act's re-digests (its callbacks' reads and its read guards'), each a statement ahead of its writes. */
export const checked = (x: Commit): Sql[] =>
	fingerprintChecks(x, [...(x.fingerprints ?? []), ...(x.readGuards?.fingerprints ?? [])]);
/** A guarded provisional write and its post-image approval baseline settle in the same locked native batch. */
export const executeCommit = Effect.fn('Fuselage.executeCommit')(function* (
	db: TenantDbShape,
	manifest: EngineManifest,
	catalog: Catalog,
	commit: Commit,
	lock?: Lock
) {
	const guards = commit.readGuards;
	const guarded =
		guards !== undefined && (guards.fingerprints.length > 0 || guards.inconsistent === true);
	// Table-wide SHARE ROW EXCLUSIVE locks apply only to tables participating in read fingerprints
	// (`guards.tables` or declared `lock.tables`). Write-only tables and approval tables rely on row-level
	// locks, revision CAS, and PostgreSQL's implicit ROW EXCLUSIVE (which conflicts with any concurrent
	// reader's SHARE ROW EXCLUSIVE). Because plain writers do not unconditionally acquire per-record
	// advisory locks, fingerprinted tables keep SHARE ROW EXCLUSIVE for phantom and point-read safety.
	const tables = [...new Set([...(lock?.tables ?? []), ...(guarded ? guards.tables : [])])].sort();
	const locked: Lock | undefined =
		tables.length > 0
			? {
					...(lock?.advisory === undefined ? {} : { advisory: lock.advisory }),
					tables,
					mode: 'SHARE ROW EXCLUSIVE'
				}
			: lock?.advisory !== undefined && lock.advisory.length > 0
				? { advisory: lock.advisory }
				: undefined;
	const split = parts(manifest, catalog, commit) ?? [commit];
	const part = (index: number): Part | undefined =>
		split.length === 1
			? undefined
			: { index, last: index === split.length - 1, act: commit.writes };
	const answers = yield* runCommit(
		db,
		catalog,
		(audit) =>
			compileCommit(manifest, catalog, split.at(-1) ?? commit, audit, part(split.length - 1)),
		(statement) => ({
			statements: [
				statement,
				...(guarded && commit.mode?.kind === 'approval'
					? [readGuardBaseline(commit.mode.request_id, guards, guards.sourceEpoch)]
					: [])
			],
			...(locked === undefined ? {} : { lock: locked })
		}),
		commit.actor,
		(commit.erasures?.length ?? 0) > 0,
		// the re-digests first; a split act parks its earlier statements' rows for the last one's effects and events
		(audit) =>
			split.length === 1
				? Effect.succeed(checked(commit))
				: Effect.map(
						Effect.forEach(split.slice(0, -1), (x, index) =>
							compileCommit(manifest, catalog, x, audit, part(index))
						),
						(parts) => [...checked(commit), { text: PARTS_TABLE, params: [] }, ...parts]
					)
	);
	return answers.map((answer) => ({
		...answer,
		captured: storedCaptures(catalog, answer.captured)
	}));
});

/** SQL owns what was queued and which links changed; publish only after its successful commit. */
export const committed: (
	answer: Pick<
		CommitAnswer,
		'captured' | 'next_due' | 'changed_instances' | 'timer_disarmed' | 'settled_due'
	>
) => Effect.Effect<number, never, Live | Wake | Links> = Effect.fn('Fuselage.committed')(function* (
	answer: Pick<
		CommitAnswer,
		'captured' | 'next_due' | 'changed_instances' | 'timer_disarmed' | 'settled_due'
	>
) {
	const live = yield* Live;
	if (answer.timer_disarmed === true) yield* (yield* Wake).settle(answer.settled_due ?? null);
	else if (answer.next_due !== null) yield* (yield* Wake).at(answer.next_due);
	if (answer.changed_instances.length > 0) {
		const links = yield* Links;
		yield* Effect.forEach(answer.changed_instances, (instance) => links.changed(instance), {
			discard: true
		});
	}
	return live.publish(answer.captured);
});
