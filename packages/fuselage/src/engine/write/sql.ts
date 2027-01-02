// The write area's SQL plumbing: the `WITH` chain builder behind the one write statement, its idempotency gate and
// outcome, notices and rate charges, the SQLSTATE map, invocation-minted ids and the transform's fingerprints.
// sql-inline: the act statement is built from what a workspace declares; nothing describes it against a schema yet
import type { Json } from '../../decl/values.ts';
import type { TeamPolicies } from '../identity/graph.ts';
import { memberTeams } from '../identity/teams.ts';
import type { EngineManifest } from '../manifest.ts';
import { Effect, Result, Schema } from 'effect';
import { copiedSql, db_error, DbError, type RawDb, type Sql } from '@norbital-ai/host-api';
import { LIMITS, type Outcome, type Refused, type RowData } from '../contracts.ts';
import { canonical, literal, read_content, sha256 } from '@norbital-ai/store';
import { TenantDb, type SqlReadCaptureService, type TenantDbShape } from '../db/tenant-db.ts';
import { RATE_LIMITED } from '../../protocol/wire.ts';
import { rebased } from '../db/wire.ts';
import { composable } from '../query/reader.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { refusalOf, type RuleMeta } from '../schema/refusal.ts';
import { noticePiece } from '../notifications/queue.ts';
import { afterRollback, KEY_LIFE_MS, reopens, storedAnswer } from './idempotency.kernel.ts';

/** The idempotency gate's condition: every data-modifying piece reads its rows through it. */
export const GATED = 'EXISTS (SELECT 1 FROM idem)';

/**
 * One in-app notice per active staff recipient. `rows` are `noticeRows`' (engine/notifications/notify.ts): `to` is the
 * expanded recipient list, `attachments` the notice's files. A team or policy recipient never reaches a row's `skip`,
 * the member whose action raised it; a `{ user }` one does. Push, and each channel a member switched on, send that
 * member's inbox row (`noticePiece`), so they reach only whom the inbox reached.
 */
export const noticeInsert = (
	c: Chain,
	name: string,
	rows: Json,
	now: string,
	when: string = GATED,
	teams: TeamPolicies = {},
	workspace?: EngineManifest['workspace']
): string => {
	const policies = c.p(teams);
	const direct =
		workspace === undefined
			? 'ARRAY[u.team]::text[]'
			: memberTeams(workspace, c.shared('now', now));
	return (
		c.cte(
			`${name}_source`,
			`SELECT * FROM jsonb_to_recordset(${c.p(rows)}::jsonb)
		AS v(id text, source text, "to" jsonb, title text, body text, link jsonb, i18n jsonb, once text, attachments jsonb, skip text)`
		),
		c.cte(
			`${name}_to`,
			`SELECT v.id || ':' || mem.id AS id, v.source, v.id AS notice,
		jsonb_build_object('channel', 'inbox', 'recipients', v."to")
			|| CASE WHEN v.i18n IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('i18n', v.i18n) END AS "to", mem.id AS member,
		v.title, v.body, v.link, v.once || ':' || mem.id AS once, v.attachments
	FROM ${name}_source v LEFT JOIN LATERAL (SELECT u.id FROM sys_user u
		WHERE u.active AND u.kind = 'staff' AND EXISTS (SELECT 1 FROM jsonb_array_elements(v."to") r
			WHERE r->>'user' = u.id OR (u.id IS DISTINCT FROM v.skip AND ((r->>'team' = ANY(${direct}) AND ${policies}::jsonb ? (r->>'team'))
				OR EXISTS (SELECT 1 FROM jsonb_each(${policies}::jsonb) s
					WHERE s.key = ANY(${direct}) AND s.value ? (r->>'policy')))))) mem ON true`
		),
		noticePiece(
			c,
			name,
			`INSERT INTO sys_notification (id, source, recipient, member, title, body, link, once, attachments, at)
	SELECT id, coalesce(source, 'app'), "to", member, title, body, link, once, attachments, ${c.shared('now', now)}::timestamptz FROM ${name}_to
	WHERE member IS NOT NULL AND (${when}) ON CONFLICT (once) DO NOTHING`
		)
	);
};
/**
 * One `WITH` chain. Pieces keep definition order (a non-recursive `WITH` refers only backwards); every data-modifying
 * piece runs whether or not it is referenced, and every assert is referenced by the final select so it always runs.
 */
export class Chain {
	readonly params: Json[] = [];
	/** Native mutation pieces returning their actual pre/post capture as __fuselage_capture. */
	readonly captures: string[] = [];
	private readonly ctes: string[] = [];
	private readonly asserts: string[] = [];
	private readonly roles = new Map<string, { value: Json; name: string }>();
	/** A positional parameter; objects and arrays travel as JSON text (`$n::jsonb`). */
	p(v: Json): string {
		return `$${this.params.push(v !== null && typeof v === 'object' ? JSON.stringify(v) : v)}`;
	}
	/** An act-wide value (`now`, the key, the actor) sent once however many pieces name it, by its role. */
	shared(role: string, v: Json): string {
		const known = this.roles.get(role);
		if (known !== undefined && known.value === v) return known.name;
		const name = this.p(v);
		if (known === undefined) this.roles.set(role, { value: v, name });
		return name;
	}
	cte(name: string, sql: string): string {
		this.ctes.push(`${name} AS (${sql})`);
		return name;
	}
	/** Fails unless `ok` while its gate is open; native statements may supply their own admission gate. */
	assert(ok: string, code: string, detail: Json = null, when = GATED): string {
		return this.assertWith(
			ok,
			code,
			detail === null
				? 'NULL'
				: literal(typeof detail === 'string' ? detail : JSON.stringify(detail)),
			when
		);
	}
	/** `assert` whose detail is computed in the statement (`detail` is SQL text, evaluated only on failure). */
	assertWith(ok: string, code: string, detail: string, when = GATED): string {
		const name = `a${this.asserts.length}`;
		this.ctes.push(
			`${name} AS MATERIALIZED (SELECT fus_assert(false, ${literal(code)}, ${detail}) WHERE (${when}) AND NOT coalesce((${ok}), false))`
		);
		this.asserts.push(name);
		return name;
	}
	/** A whole statement as a fragment of this one, its parameters appended to these (`rebased`). */
	embed(s: Sql): string {
		const text = rebased(s, this.params.length);
		this.params.push(...s.params);
		return text;
	}
	sql(select: string): { text: string; params: readonly Json[] } {
		const guards = this.asserts.map((a) => `(SELECT count(*) FROM ${a})`).join(' + ') || '0';
		return {
			text: `WITH ${this.ctes.join(',\n')}\nSELECT ${select}, ${guards} AS guarded`,
			params: this.params
		};
	}
}

/**
 * What a kernel decides, as SQL: `facts` are the conditions only the statement itself can read, each by its name, and
 * `decide` answers SQL text for the ones that hold. Every combination is asked here, so the `CASE` decides as the kernel
 * does; a fact that changes no answer is left out, and one that is NULL does not hold.
 */
export const caseSql = <F extends string>(
	facts: readonly (readonly [fact: F, sql: string])[],
	decide: (held: ReadonlySet<F>) => string,
	held: ReadonlySet<F> = new Set()
): string => {
	const [first, ...rest] = facts;
	if (first === undefined) return decide(held);
	const yes = caseSql(rest, decide, new Set([...held, first[0]])),
		no = caseSql(rest, decide, held);
	return yes === no ? no : `CASE WHEN ${first[1]} THEN ${yes} ELSE ${no} END`;
};

/**
 * The gate piece. `context` (a write statement's) is set before any gated row is written: `store.write`
 * stamps the row trigger reads, and `fuselage.write`, this statement's own marker, so the raw-SQL audit trigger leaves its
 * rows to the statement's history. A commit split into statements (`part`) opens its first statement's gate and marks
 * the transaction; each later statement opens only on that mark.
 */
export function gate(
	c: Chain,
	key: string,
	digest: string,
	issuedAt: string,
	context?: { store: string; anonymise?: string; part?: 'first' | 'later' }
): void {
	const set =
		context === undefined
			? ''
			: `set_config('store.write', ${context.store}::text, true), set_config('fuselage.write', statement_timestamp()::text, true)${context.anonymise === undefined ? '' : `, set_config('fuselage.anonymise', ${context.anonymise}::text, true)`}`;
	if (context?.part === 'later') {
		c.cte(
			'idem',
			`SELECT g.key FROM (SELECT current_setting('fuselage.gate', true) AS key, ${set}) g WHERE g.key = ${c.shared('key', key)}`
		);
		// its snapshot is younger than the gate its transaction holds: no other statement took the key since
		c.cte('reopened', 'SELECT 1 WHERE false');
		return;
	}
	const issued = `${c.p(issuedAt)}::timestamptz`;
	c.cte(
		'idem',
		`INSERT INTO fus_idem (key, digest, issued_at) SELECT ${c.shared('key', key)}, ${c.shared('digest', digest)}, ${issued}${context === undefined ? '' : ` FROM (SELECT ${set}) context`}
	ON CONFLICT (key) DO UPDATE SET digest = excluded.digest, issued_at = excluded.issued_at
	WHERE ${reopensSql('fus_idem', 'excluded.issued_at')} RETURNING key${context?.part === 'first' ? ", set_config('fuselage.gate', key, true) AS part" : ''}`
	);
	// read only where the gate stayed shut (`answer`): the use this statement sees is then not the one that shut it
	c.cte(
		'reopened',
		`SELECT 1 FROM fus_idem i WHERE i.key = ${c.shared('key', key)} AND ${reopensSql('i', issued)}`
	);
}
/** SQL: whether the used key `idem` opens its gate again for a request issued at `issuedAt` (`reopens`). */
const reopensSql = (idem: string, issuedAt: string): string =>
	caseSql(
		[
			['lapsed', `${idem}.issued_at < ${issuedAt} - interval '${KEY_LIFE_MS} milliseconds'`],
			[
				'owed',
				`EXISTS (SELECT 1 FROM fus_audit_receipt a WHERE a.outcome_key=${idem}.key AND a.acknowledged_at IS NULL AND a.expired_at IS NULL)`
			]
		],
		(use) => String(reopens(use))
	);
/**
 * The re-digests as statements of their own, ahead of the act's statements in its locked transaction: a read's
 * rows are held only while its own digest is taken, never beside the other reads and the writes. Each answers no row,
 * and asserts only where the act's gate will open: a committed key answers its stored outcome.
 */
export function fingerprintChecks(
	x: { readonly key: string; readonly issuedAt: string },
	fps: readonly Fingerprint[]
): Sql[] {
	return fps.map((f) => {
		const c = new Chain();
		const ok = unchanged(c, f);
		return {
			text: `SELECT fus_assert(false, 'fingerprint', NULL) WHERE NOT EXISTS (SELECT 1 FROM fus_idem i WHERE i.key = ${c.p(x.key)}
	AND NOT (${reopensSql('i', `${c.p(x.issuedAt)}::timestamptz`)})) AND NOT coalesce((${ok}), false)`,
			params: c.params
		};
	});
}
/**
 * The statement's answer: the new outcome, or the stored one when the digest matches, else `key_reuse`; NULL where only a
 * statement of its own can tell (`storedOutcome` again).
 */
export function answer(c: Chain, key: string, digest: string, expr: string): string {
	c.cte(
		'out',
		`INSERT INTO fus_idem_outcome (key, outcome) SELECT key, ${expr} FROM idem
	ON CONFLICT (key) DO UPDATE SET outcome = excluded.outcome RETURNING outcome`
	);
	return `coalesce((SELECT outcome FROM out), ${storedOutcome(c.shared('key', key), c.shared('digest', digest), 'EXISTS (SELECT 1 FROM reopened)')}) AS outcome`;
}
export const KEY_REUSE: Outcome = {
	kind: 'refused',
	code: 'key_reuse',
	message: 'This key was used for a different request.'
};
const STORED: Readonly<Record<ReturnType<typeof storedAnswer>, string>> = {
	stored: 'o.outcome',
	key_reuse: `'${JSON.stringify(KEY_REUSE)}'::jsonb`,
	ask_again: 'NULL'
};
/** SQL: what the used `key` answers a request of `digest` (`storedAnswer`); `reopened` (SQL): its use here was replaced. */
export const storedOutcome = (key: string, digest: string, reopened = 'false'): string =>
	`(SELECT ${caseSql(
		[
			['reopens', reopened],
			['same_request', `i.digest = ${digest}`]
		],
		(use) => STORED[storedAnswer(use)]
	)} FROM fus_idem i JOIN fus_idem_outcome o USING (key) WHERE i.key = ${key})`;

/** A rate increment gated on the idempotency gate, re-checked against its limit. */
export function rate(
	c: Chain,
	charges: readonly { rule: string; bucket: string; limit: number; windowStart: string }[]
): void {
	if (charges.length === 0) return;
	c.cte(
		'charges',
		`SELECT * FROM jsonb_to_recordset(${c.p(charges.map((x) => ({ rule: x.rule, bucket: x.bucket, window_start: x.windowStart, lim: x.limit })))}::jsonb)
		AS v(rule text, bucket text, window_start timestamptz, lim int)`
	);
	c.cte(
		'rate',
		`INSERT INTO fus_rate (rule, bucket, window_start, n) SELECT rule, bucket, window_start, 1 FROM charges WHERE ${GATED}
	ON CONFLICT (rule, bucket, window_start) DO UPDATE SET n = fus_rate.n + 1 RETURNING rule, bucket, n`
	);
	c.assert(
		'NOT EXISTS (SELECT 1 FROM rate JOIN charges l USING (rule, bucket) WHERE rate.n > l.lim)',
		'rate_limited'
	);
}

// ── SQLSTATE → outcome: the schema area's map, plus `fus_assert`'s codes ──
type Decided = { outcome: Outcome; record: boolean; replay: boolean };
/**
 * Why a held record does not change, from the lock's `<state> <names>`: nobody changes one that is `Pending`, and its
 * approvers are named, who may request changes; once they did, its requester alone may make them.
 */
const held_by = (told: string): Pick<Refused, 'message' | 'values'> => {
	const at = told.indexOf(' '),
		names = told.slice(at + 1),
		who = names.replaceAll('\n', ' or ');
	return told.slice(0, at) === 'Pending'
		? {
				message: `Under approval: nobody may change it until it is decided. ${who || 'Its approvers'} may request changes.`,
				...(names === '' ? {} : { values: { approvers: names } })
			}
		: {
				message: `Under approval: changes were requested, and only ${who || 'its requester'} may make them.`,
				...(names === '' ? {} : { values: { who: names } })
			};
};
export function decided(e: unknown, constraints: ReadonlyMap<string, RuleMeta>): Decided {
	if (!(e instanceof DbError)) throw e;
	if (e.sqlstate === 'BA001') {
		// `fus_assert` raises `<code> <detail>`: the DbError contract carries the message, not Postgres's DETAIL
		const space = e.message.indexOf(' ');
		const [code, detail] =
			space < 0 ? [e.message, ''] : [e.message.slice(0, space), e.message.slice(space + 1)];
		// a conflict is never recorded: a retry under the same key (a run's next attempt) reads the rows afresh
		if (code === 'conflict')
			return {
				outcome: { kind: 'conflict', records: conflictRecords(detail) },
				...afterRollback('conflict')
			};
		// a transform read moved between the read and the commit: replayed once, then `conflict`
		if (code === 'fingerprint')
			return { outcome: { kind: 'conflict', records: [] }, ...afterRollback('moved') };
		// a recorded `rate_limited` would answer the client's resend after `retryAfter` for 24 h
		if (code === 'rate_limited')
			return {
				outcome: { kind: 'refused', code, message: RATE_LIMITED },
				...afterRollback('rate_limited')
			};
		// the approval lock (lock.ts): `<request id> <why>`, or for `held_by` `<request id> <state> <names>`, a name a line
		if (code === 'under_approval' || code === 'held_by') {
			const at = detail.indexOf(' '),
				told = detail.slice(at + 1);
			return {
				outcome: {
					kind: 'refused',
					code: 'locked',
					...(code === 'held_by' ? held_by(told) : { message: told }),
					data: { request_id: detail.slice(0, at) }
				},
				...afterRollback('refused')
			};
		}
		if (code === 'source_changed')
			return {
				outcome: {
					kind: 'refused',
					code,
					message: 'The integration configuration changed before this write could commit.'
				},
				...afterRollback('refused')
			};
		// a write whose effects would run past the chain depth (runs/queue.ts `refuseDeep`)
		if (code === 'depth')
			return {
				outcome: { kind: 'refused', code: 'refused', message: detail },
				...afterRollback('refused')
			};
		if (code === 'last_admin' || code === 'email_taken')
			return {
				outcome: { kind: 'refused', code: 'check', message: detail },
				...afterRollback('refused')
			};
		throw FuselageError.make('bug', 'commit', `unexpected statement assert ${code}: ${detail}`, e);
	}
	const r = refusalOf(e, constraints);
	if (r instanceof FuselageError) throw r;
	return r === 'conflict'
		? { outcome: { kind: 'conflict', records: [] }, ...afterRollback('moved') }
		: { outcome: r, ...afterRollback('refused') };
}
/** The native Effect boundary for SQL decisions, retaining typed Fuselage failures and the original bug context. */
export const decideError = (error: unknown, constraints: ReadonlyMap<string, RuleMeta>) =>
	Effect.try({
		try: () => decided(error, constraints),
		catch: (cause) =>
			cause instanceof FuselageError
				? cause
				: FuselageError.make('bug', 'commit', String(cause), cause)
	});
const ConflictDetail = Schema.fromJsonString(
	Schema.Struct({
		model: Schema.String,
		ids: Schema.Array(Schema.String)
	})
);
const decodeConflictDetail = Schema.decodeUnknownResult(ConflictDetail);
const conflictRecords = (detail: string): { model: string; id: string }[] =>
	Result.match(decodeConflictDetail(detail), {
		onSuccess: ({ model, ids }) => ids.map((id) => ({ model, id })),
		onFailure: () => []
	});

// ── ids ──
export const hex = (b: Uint8Array): string =>
	[...b].map((x) => x.toString(16).padStart(2, '0')).join('');
/**
 * Ids minted inside an invocation derive from `(invocationId, n)`: a uuidv7 whose time is the invocation's
 * `now` and whose random bits are the invocation's hash with `n` folded in, so a replay mints the same ids.
 */
export function minter(invocationId: string, now: string): () => string {
	const seed = sha256(`mint:${invocationId}`);
	const ms = Date.parse(now);
	let n = 0;
	return () => {
		const b = seed.slice(0, 16);
		for (let i = 0; i < 6; i++) b[i] = Math.floor(ms / 2 ** (8 * (5 - i))) & 0xff;
		const k = n++;
		const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
		view.setUint32(12, view.getUint32(12) ^ k);
		view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x70);
		view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);
		const h = hex(b);
		return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
	};
}

// ── optimistic transform reads ──
/**
 * A read statement and the digest of its rows as they were read; `snapshot`, the snapshot it read in
 * (`pg_current_snapshot()`), when it was taken with the read.
 */
export type Fingerprint = { sql: Sql; digest: string; snapshot?: string };
/** Native read dependencies retained until a fresh act commits them. */
export type ReadGuards = {
	readonly sourceEpoch: string;
	readonly fingerprints: readonly Fingerprint[];
	readonly tables: readonly string[];
	readonly inconsistent?: true;
};
export const digestOf = (text: string): string =>
	`(SELECT md5(coalesce(string_agg(${read_content('to_jsonb(s)')}, E'\\n'), '')) FROM (${text}) s)`;
/** Transactions counted one by one since a read; past this many, its digest is taken again without counting. */
const COUNTED = 1024;
/**
 * Whether the statement sees a transaction the read in `snapshot` did not: one in progress at the read, or begun since,
 * that committed, or its own transaction's writes. Without one, the statement reads the database the read read.
 */
const committedSince = (
	snapshot: string
) => `(SELECT v.n < 0 OR v.n > ${COUNTED} OR pg_current_xact_id_if_assigned() IS NOT NULL
	OR EXISTS (SELECT 1 FROM
	(SELECT x FROM pg_snapshot_xip(v.s) x UNION ALL SELECT (v.b + i)::text::xid8 FROM generate_series(0, least(v.n, ${COUNTED}) - 1) i) t
	WHERE pg_visible_in_snapshot(t.x, pg_current_snapshot()) AND pg_xact_status(t.x) IS DISTINCT FROM 'aborted')
	FROM (SELECT r.s, pg_snapshot_xmax(r.s)::text::bigint AS b,
		pg_snapshot_xmax(pg_current_snapshot())::text::bigint - pg_snapshot_xmax(r.s)::text::bigint AS n
		FROM (SELECT ${snapshot}::pg_snapshot AS s) r) v)`;
/** The rows `f` read are the rows now: unchanged when no transaction committed since its read, else its digest again. */
const unchanged = (c: Chain, f: Fingerprint): string => {
	const digest = `${digestOf(c.embed(f.sql))} = ${c.p(f.digest)}`;
	return f.snapshot === undefined
		? digest
		: `CASE WHEN ${committedSince(c.p(f.snapshot))} THEN ${digest} ELSE true END`;
};

const FingerprintRow = Schema.Union([
	Schema.Struct({ fp: Schema.Literal(false), r: Schema.Record(Schema.String, Schema.Json) }),
	Schema.Struct({
		fp: Schema.Literal(true),
		r: Schema.Struct({ digest: Schema.String, snapshot: Schema.String })
	})
]);
const decodeFingerprintRows = Schema.decodeUnknownEffect(Schema.Array(FingerprintRow));
/** Evaluate and encode the rows once for both the response and its fingerprint, in one native snapshot. */
const readFingerprints = Effect.fn('Fuselage.readFingerprints')(function* (
	statements: readonly Sql[],
	execute: RawDb['read']
) {
	const originals = yield* Effect.try({
		try: () => Array.from(statements, copiedSql),
		catch: db_error
	});
	const answers = yield* execute(
		originals.map((s) =>
			composable({
				text: `WITH __fuselage_read AS MATERIALIZED (SELECT to_jsonb(x) AS r FROM (${s.text}) x)
SELECT false AS fp, r FROM __fuselage_read
UNION ALL SELECT true, jsonb_build_object('digest', md5(coalesce(string_agg(${read_content('r')}, E'\\n'), '')), 'snapshot', pg_current_snapshot()::text)
FROM __fuselage_read`,
				params: s.params
			})
		)
	);
	if (answers.length !== originals.length)
		return yield* DbError.make(
			'08P01',
			'a fingerprinted read returned the wrong number of answers'
		);
	const fingerprints: Fingerprint[] = [];
	const rows = yield* Effect.forEach(originals, (sql, i) =>
		Effect.gen(function* () {
			const answer = answers[i];
			if (answer === undefined)
				return yield* DbError.make('08P01', 'a fingerprinted read returned no answer');
			const envelope = yield* decodeFingerprintRows(answer.rows).pipe(
				Effect.mapError((cause) => DbError.make('08P01', cause.message))
			);
			const values: RowData[] = [];
			let taken: { readonly digest: string; readonly snapshot: string } | undefined;
			for (const row of envelope) {
				if (row.fp) taken = row.r;
				else values.push(row.r);
			}
			if (taken === undefined)
				return yield* DbError.make('08P01', 'a fingerprinted read returned no digest');
			fingerprints.push({ sql, ...taken });
			return { rows: values, affected: values.length };
		})
	);
	return { rows, fingerprints };
});

/** Captures stay private until the entire crossing succeeds; newer reads survive an older act's consumption. */
export function makeReadGuards(sourceEpoch: string) {
	type Entry = { fingerprint: Fingerprint; tables: readonly string[]; generation: number };
	let published = new Map<string, Entry>();
	let generation = 0;
	let inconsistent = false;
	return {
		begin(tables: ReadonlySet<string>): { capture: SqlReadCaptureService; finish: () => void } {
			const pending = new Map<string, Fingerprint>();
			let changed = false;
			return {
				capture: {
					read: Effect.fn('Fuselage.captureReadGuards')(function* (
						statements: readonly Sql[],
						execute: RawDb['read']
					) {
						const captured = yield* readFingerprints(statements, execute);
						for (const fingerprint of captured.fingerprints) {
							const key = canonical(fingerprint.sql);
							const first = pending.get(key) ?? published.get(key)?.fingerprint;
							if (first !== undefined && first.digest !== fingerprint.digest) changed = true;
							if (!pending.has(key)) pending.set(key, first ?? fingerprint);
						}
						return captured.rows;
					})
				},
				finish() {
					const next = new Map(published);
					const nextGeneration = generation + 1;
					const dependencies = [...tables].sort();
					for (const [key, fingerprint] of pending) {
						const first = published.get(key);
						if (first !== undefined && first.fingerprint.digest !== fingerprint.digest)
							changed = true;
						next.set(key, {
							fingerprint: first?.fingerprint ?? fingerprint,
							tables: [...new Set([...(first?.tables ?? []), ...dependencies])].sort(),
							generation: nextGeneration
						});
					}
					if (inconsistent || changed) {
						inconsistent = true;
						generation = nextGeneration;
						throw FuselageError.make(
							'conflict',
							'admission',
							'a repeated native read changed during this automation attempt; start a fresh attempt'
						);
					}
					const heldTables = new Set([...next.values()].flatMap((entry) => entry.tables));
					const encoder = new TextEncoder();
					const bytes =
						[...next.keys()].reduce((size, key) => size + encoder.encode(key).byteLength, 0) +
						encoder.encode(canonical([...heldTables].sort())).byteLength;
					if (next.size > LIMITS.readGuards.count || bytes > LIMITS.readGuards.bytes)
						throw FuselageError.make(
							'read_budget_exceeded',
							'admission',
							`retained native reads exceed ${LIMITS.readGuards.count} statements or ${LIMITS.readGuards.bytes} bytes`
						);
					published = next;
					generation = nextGeneration;
				}
			};
		},
		snapshot(): { generation: number; guards: ReadGuards } {
			const entries = [...published.values()];
			const guards: ReadGuards = {
				sourceEpoch,
				fingerprints: entries.map((entry) => entry.fingerprint),
				tables: [...new Set(entries.flatMap((entry) => entry.tables))].sort()
			};
			return inconsistent
				? { generation, guards: { ...guards, inconsistent: true } }
				: { generation, guards };
		},
		consume(consumed: number): void {
			for (const [key, entry] of published) if (entry.generation <= consumed) published.delete(key);
		},
		/** Clears retained read guards at a batched scan checkpoint boundary so `LIMITS.readGuards` bounds one batch. */
		reset(): void {
			published = new Map();
			inconsistent = false;
		}
	};
}
/**
 * Wraps a `TenantDb` so every read statement is fingerprinted in the same statement: its rows, then its digest as a
 * last row with that snapshot. Under its table lock, the commit asserts each unchanged: no transaction committed since,
 * or the same digest again.
 */
export function fingerprinting(db: TenantDbShape): {
	db: TenantDbShape;
	fingerprints(): readonly Fingerprint[];
} {
	const taken: Fingerprint[] = [];
	return {
		fingerprints: () => taken,
		db: TenantDb.typed({
			...db,
			read: Effect.fn('Fuselage.fingerprinting')(function* (statements: readonly Sql[]) {
				const captured = yield* readFingerprints(statements, db.read);
				taken.push(...captured.fingerprints);
				return captured.rows;
			})
		})
	};
}
/** One assert per fingerprint: the rows read then are the rows now. */
export function fingerprintAsserts(c: Chain, fps: readonly Fingerprint[], when = GATED): void {
	for (const f of fps) c.assert(unchanged(c, f), 'fingerprint', null, when);
}
