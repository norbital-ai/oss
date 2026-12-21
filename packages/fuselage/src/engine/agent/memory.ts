// Norbius's memory (`sys_memory`): every read and write of it but the upkeep pass's (`memory-upkeep.ts`). A member reads
// and changes their own notes and reads the workspace's; an administrator also changes the workspace's and, from the
// command center, any member's. Every change but a member's to their own note is audited with who made it. A lookup is one
// statement: notes ranked by their words and by their meaning (the note's `search.semantic` embedding against the
// question's), current notes first, a date range walked by its index.
import { Clock, Effect, Option, Schema } from 'effect';
import type { DbError, Rows, Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import {
	MEMORY_UPKEEP,
	MemoryNote,
	MemoryOwner,
	MemoryUpkeep,
	type MemoryScope,
	type SaveMemory
} from '../../protocol/shell-schemas.ts';
import { MEMORY_EMBEDDING } from '../../system/data/model/sys_memory/+model.ts';
import { auditContext, audited } from '../audit-operation.ts';
import { LIMITS, type Authority } from '../contracts.ts';
import { decodeRows } from '../db/rows.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { EMBED } from '../integrations/embed.ts';
import type { Ai } from '../ports.ts';
import { iso } from '../runs/time.ts';

/** The platform run that keeps the memory tidy (`memory-upkeep.ts`), and where its switch and last pass are kept. */
export const MEMORY_UPKEEP_RUN = 'fuselage.memory';
const UPKEEP_KEY = 'memory.upkeep';

/** What memory reaches besides its database: the embedder a lookup's question goes to, and the wake for a run it queues. */
export type MemoryPorts = {
	readonly db: TenantDbShape;
	readonly ai: Ai['Service'];
	readonly announce: (at: string) => Effect.Effect<void>;
};

/** The member whose memory this authority uses: staff acting as themselves, never a preview, a kiosk or an external. */
export const memoryOwner = (a: Authority): string | null =>
	a.actor.kind === 'member' && !a.actor.external && a.preview === undefined && a.kiosk === undefined
		? a.actor.id
		: null;

const owned = Effect.fnUntraced(function* (a: Authority) {
	const owner = memoryOwner(a);
	return (
		owner ??
		(yield* FuselageError.make(
			'forbidden',
			'admission',
			'Only a staff member, acting as themselves, has a memory here.'
		))
	);
});

const FULL = `Memory keeps at most ${LIMITS.memory.notes} current notes of each kind. Remove one that is no longer needed first.`;
const TAKEN = 'A note with this title already exists. Open it to change it.';
const GONE = 'This note was changed or removed meanwhile. Open it again.';
const ADMIN = "Only an administrator changes the workspace's memory.";
const MANAGE = "Only an administrator manages the workspace's and members' memory.";

/** An administrator, acting as themselves: whose command center manages every note. */
const managing = Effect.fnUntraced(function* (a: Authority) {
	const me = yield* owned(a);
	return a.admin ? me : yield* FuselageError.make('forbidden', 'admission', MANAGE);
});

const NOTE = `m.id::text AS id, CASE WHEN m.owner IS NULL THEN 'workspace' ELSE 'personal' END AS scope, m.title, m.text,
	coalesce(nullif(u.name, ''), u.email) AS saved_by, to_json(m.updated_at)#>>'{}' AS at,
	to_json(m.created_at)#>>'{}' AS created, m.revision, to_json(m.concepts) AS concepts, m.status,
	CASE WHEN m.superseded_by IS NOT NULL THEN (SELECT json_build_object('id', s.id::text, 'title', s.title)
		FROM sys_memory s WHERE s.id = m.superseded_by::uuid) END AS superseded_by
	FROM sys_memory m LEFT JOIN sys_user u ON u.id = m.saved_by`;
/** Current notes first, then the newest. */
const NEWEST = `m.status = 'current' DESC, m.updated_at DESC, m.id`;

/** What this member's Norbius knows: their own notes and the workspace's, current ones first, newest first. */
export const listMemory = (db: TenantDbShape, owner: string) =>
	db.rows(MemoryNote, sql(`SELECT ${NOTE} WHERE (m.owner = $1 OR m.owner IS NULL) ORDER BY ${NEWEST}`, owner));

/** Whose notes an administrator may open: the workspace's, first even with none, then each member's who has some. */
export const memoryOwners = Effect.fn('Memory.owners')(function* (db: TenantDbShape, a: Authority) {
	yield* managing(a);
	const owners = yield* db.rows(
		MemoryOwner,
		sql(`SELECT m.owner AS id, coalesce(nullif(u.name, ''), u.email) AS name, count(*)::int AS notes,
			(count(*) FILTER (WHERE m.status = 'current'))::int AS current
			FROM sys_memory m LEFT JOIN sys_user u ON u.id = m.owner
			GROUP BY m.owner, u.name, u.email ORDER BY m.owner IS NOT NULL, 2, 1`)
	);
	return {
		owners: owners[0]?.id === null ? owners : [{ id: null, name: null, notes: 0, current: 0 }, ...owners]
	};
});

/** Every note of one owner (none: the workspace's), for an administrator: current first, then the newest. */
export const ownerNotes = Effect.fn('Memory.ownerNotes')(function* (
	db: TenantDbShape,
	a: Authority,
	owner: string | null
) {
	yield* managing(a);
	return {
		notes: yield* db.rows(
			MemoryNote,
			owner === null
				? sql(`SELECT ${NOTE} WHERE m.owner IS NULL ORDER BY ${NEWEST}`)
				: sql(`SELECT ${NOTE} WHERE m.owner = $1 ORDER BY ${NEWEST}`, owner)
		)
	};
});

/** A range of dates or instants: a date is a whole day in the workspace's zone, `to` included. */
export type MemoryRange = { readonly from?: string | undefined; readonly to?: string | undefined };
/** A lookup: a question by words and meaning, and the dates its notes were first saved or last changed within. */
export type MemoryLookup = {
	readonly search?: string | undefined;
	readonly created?: MemoryRange | undefined;
	readonly updated?: MemoryRange | undefined;
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const Found = Schema.Struct({
	notes: Schema.Array(MemoryNote),
	titles: Schema.NullOr(Schema.Array(Schema.String))
});

/**
 * The question in the notes' embedding. None when the host embeds nothing; when its embedder fails, that is logged and
 * the lookup goes by words alone.
 */
const meaningOf = (ai: Ai['Service'], question: string) =>
	ai.embed([question], MEMORY_EMBEDDING.model, MEMORY_EMBEDDING.dim).pipe(
		Effect.flatMap(([vector]) =>
			vector !== undefined && vector.length === MEMORY_EMBEDDING.dim && vector.every(Number.isFinite)
				? Effect.succeed(vector)
				: Effect.fail(
						FuselageError.make('bad_answer', 'facility', `the embedder answered no ${MEMORY_EMBEDDING.dim}-wide vector`)
					)
		),
		Effect.catchTag('Unavailable', () => Effect.succeed(null)),
		Effect.catch((failure) =>
			Effect.logWarning('Memory lookup by words alone: the question could not be embedded', failure).pipe(
				Effect.as(null)
			)
		)
	);

/**
 * The notes a lookup finds among this member's and the workspace's, at most `LIMITS.memory.hits`, in one statement. A
 * question ranks notes by its words (the GIN-indexed search document of title, text and concepts) and its meaning (cosine
 * distance within `LIMITS.memory.near`), fused by reciprocal rank; current notes come before retired ones. With nothing
 * found, the titles of the current notes: a concept is often kept under another word. Without a question, the notes of
 * the date range, newest first. A date range narrows either through the owner-and-date indexes.
 */
export const searchMemory = Effect.fn('Memory.search')(function* (
	ports: Pick<MemoryPorts, 'db' | 'ai'>,
	owner: string,
	lookup: MemoryLookup,
	tz: string
) {
	const params: Json[] = [owner];
	const p = (value: Json) => `$${params.push(value)}`;
	let zone: string | undefined;
	const at = (value: string, end: boolean) =>
		DAY.test(value)
			? `((${p(value)}::date${end ? ' + 1' : ''})::timestamp AT TIME ZONE ${(zone ??= `${p(tz)}::text`)})`
			: `${p(value)}::timestamptz`;
	const where = ['(m.owner = $1 OR m.owner IS NULL)'];
	for (const [column, range] of [
		['created_at', lookup.created],
		['updated_at', lookup.updated]
	] as const) {
		if (range?.from !== undefined) where.push(`m.${column} >= ${at(range.from, false)}`);
		if (range?.to !== undefined)
			where.push(`m.${column} ${DAY.test(range.to) ? '<' : '<='} ${at(range.to, true)}`);
	}
	const scoped = where.join(' AND ');
	if (lookup.search === undefined)
		return {
			notes: yield* ports.db.rows(MemoryNote, {
				text: `SELECT ${NOTE} WHERE ${scoped} ORDER BY ${NEWEST} LIMIT ${LIMITS.memory.hits}`,
				params
			})
		};
	const vector = yield* meaningOf(ports.ai, lookup.search);
	const words = p(lookup.search),
		any = `fus_search_query(${words}, false)`,
		every = `coalesce(m.fus_search @@ fus_search_query(${words}, true), false)`;
	const { candidates, near, hits } = LIMITS.memory;
	const ranked = [
		`by_words AS (SELECT m.id, rank() OVER (ORDER BY ${every} DESC, ts_rank(m.fus_search, ${any}) DESC, m.updated_at DESC, m.id) AS r
			FROM sys_memory m WHERE ${scoped} AND m.fus_search @@ ${any} ORDER BY r LIMIT ${candidates})`,
		...(vector === null
			? []
			: [
					// every note in scope is measured: a filtered nearest-neighbour index walk could miss the scope's own notes
					`measured AS MATERIALIZED (SELECT m.id, m.updated_at, m.fus_embedding <=> ${p(`[${vector.join(',')}]`)}::vector AS d
						FROM sys_memory m WHERE ${scoped} AND m.fus_embedding IS NOT NULL)`,
					`by_meaning AS (SELECT id, rank() OVER (ORDER BY d, updated_at DESC, id) AS r FROM measured
						WHERE d < ${near} ORDER BY r LIMIT ${candidates})`
				])
	];
	const fused =
		vector === null
			? 'SELECT id, 1.0 / (60 + r) AS score FROM by_words'
			: `SELECT coalesce(w.id, n.id) AS id, coalesce(1.0 / (60 + w.r), 0) + coalesce(1.0 / (60 + n.r), 0) AS score
				FROM by_words w FULL JOIN by_meaning n ON n.id = w.id`;
	const found = yield* ports.db.value(Found, {
		text: `WITH ${ranked.join(',\n')}, fused AS (${fused}),
			found AS (SELECT row_number() OVER (ORDER BY m.status = 'current' DESC, f.score DESC, m.updated_at DESC, m.id) AS n, ${NOTE}
				JOIN fused f ON f.id = m.id ORDER BY n LIMIT ${hits})
			SELECT json_build_object(
				'notes', coalesce((SELECT json_agg(to_jsonb(found) - 'n' ORDER BY found.n) FROM found), '[]'::json),
				'titles', CASE WHEN EXISTS (SELECT 1 FROM found) THEN NULL ELSE coalesce((SELECT json_agg(m.title ORDER BY m.updated_at DESC, m.id)
					FROM sys_memory m WHERE (m.owner = $1 OR m.owner IS NULL) AND m.status = 'current'), '[]'::json) END)`,
		params
	});
	return found.titles === null ? { notes: found.notes } : found;
});

/** A note as a change needs it: whose it is, and its title for the audit trail. */
const Held = Schema.Struct({
	id: Schema.String,
	owner: Schema.NullOr(Schema.String),
	title: Schema.String
});
const held = (db: TenantDbShape, id: string) =>
	db.one(Held, sql(`SELECT id::text AS id, owner, title FROM sys_memory WHERE id::text = $1`, id));

/**
 * How staff member `me` (`a`) reaches a note `owner` keeps: their own, quietly; an administrator's managed one (the
 * workspace's, or another member's from the command center), in the audit trail; another member's is not there for them.
 */
const reach = Effect.fnUntraced(function* (a: Authority, me: string, owner: string | null) {
	if (owner === me) return 'own' as const;
	if (a.admin) return 'managed' as const;
	return yield* owner === null
		? FuselageError.make('forbidden', 'admission', ADMIN)
		: FuselageError.make('not_found', 'admission', GONE);
});

/** A change to note(s) `a` manages goes in the audit trail with who made it; one to their own notes does not. */
const changing = <A, R>(
	db: TenantDbShape,
	a: Authority,
	action: 'save' | 'forget' | 'restore',
	payload: Json | null,
	effect: Effect.Effect<A, DbError | FuselageError, R>
) =>
	payload === null
		? effect
		: audited(db, { category: 'identity', action: `sys_memory.${action}`, ...auditContext(a, payload) }, effect);
const titled = (titles: readonly string[], owner: string | null): Json =>
	owner === null ? { titles: [...titles] } : { titles: [...titles], owner };

/** The current notes of `owner`'s kind (null: the workspace's) stay within their limit. */
const withinLimit = (owner: string | null) =>
	sql(
		`SELECT fus_assert(NOT EXISTS (SELECT 1 FROM sys_memory WHERE status = 'current' AND (owner = $1 OR owner IS NULL)
			GROUP BY owner HAVING count(*) > ${LIMITS.memory.notes}), 'memory_full', NULL)`,
		owner
	);
/**
 * Queues each platform run named, due when it names, where none of its own is queued yet; the upkeep pass only while it is
 * on. It answers when each it queued is due.
 */
export const queueRuns = (runs: readonly { readonly automation: string; readonly due_at: string }[]) =>
	sql(
		`INSERT INTO sys_run (id, automation, input, due_at, cause, depth)
		SELECT uuidv7()::text, q.automation, '{}'::jsonb, q.due_at::timestamptz, 'schedule', 0
		FROM jsonb_to_recordset($1::jsonb) AS q(automation text, due_at text)
		WHERE NOT EXISTS (SELECT 1 FROM sys_run r WHERE r.automation = q.automation AND r.state = 'queued')
		AND (q.automation <> '${MEMORY_UPKEEP_RUN}' OR coalesce((SELECT (value::jsonb->>'on')::boolean FROM sys_config
			WHERE key = '${UPKEEP_KEY}'), ${MEMORY_UPKEEP.on}))
		RETURNING to_json(due_at)#>>'{}' AS due_at`,
		JSON.stringify(runs)
	);
const Due = Schema.Struct({ due_at: Schema.String });
/** Wakes the host for the earliest run a `queueRuns` statement queued. */
export const announceQueued = Effect.fn('Memory.announceQueued')(function* (
	announce: MemoryPorts['announce'],
	queued: Rows | undefined
) {
	const due = queued === undefined ? undefined : (yield* decodeRows(Due, queued)).map((row) => row.due_at).sort()[0];
	if (due !== undefined) yield* announce(due);
});

/**
 * Runs one change in a transaction and answers how many notes it touched. `adding` (an owner, null for the workspace)
 * holds that kind to its limit; `follows` queues the embedding and upkeep runs the change calls for, and wakes the host
 * for them.
 */
const change = Effect.fn('Memory.change')(function* (
	ports: Pick<MemoryPorts, 'db' | 'announce'>,
	statement: Sql,
	o: { readonly adding?: string | null; readonly follows?: true } = {}
) {
	const now = yield* Clock.currentTimeMillis;
	const results = yield* ports.db
		.transaction({
			statements: [
				statement,
				...(o.adding === undefined ? [] : [withinLimit(o.adding)]),
				...(o.follows === undefined
					? []
					: [
							queueRuns([
								{ automation: EMBED, due_at: iso(now) },
								{ automation: MEMORY_UPKEEP_RUN, due_at: iso(now + LIMITS.memory.upkeep.afterMs) }
							])
						])
			]
		})
		.pipe(
			Effect.mapError((error) =>
				error.sqlstate === 'BA001' && error.message.startsWith('memory_full')
					? FuselageError.make('invalid_input', 'commit', FULL)
					: error.sqlstate === '23505'
						? FuselageError.make('conflict', 'commit', TAKEN)
						: error
			)
		);
	if (o.follows !== undefined) yield* announceQueued(ports.announce, results.at(-1));
	return results[0]?.rows.length ?? 0;
});

const insert = (
	owner: string,
	notes: readonly { readonly scope: MemoryScope; readonly title: string; readonly text: string }[],
	replace: boolean
) =>
	sql(
		`INSERT INTO sys_memory (id, owner, title, text, saved_by)
		SELECT uuidv7(), CASE WHEN n.scope = 'personal' THEN $1 END, n.title, n.text, $1
		FROM jsonb_to_recordset($2::jsonb) AS n(scope text, title text, text text)
		${replace ? `ON CONFLICT (owner, title) DO UPDATE SET text = excluded.text, saved_by = excluded.saved_by, updated_at = now(),
			revision = sys_memory.revision + 1, status = 'current', superseded_by = NULL, fus_embedding = NULL` : ''}
		RETURNING id`,
		owner,
		JSON.stringify(notes.map(({ scope, title, text }) => ({ scope, title, text })))
	);

/**
 * Norbius's save, once the person approved these exact notes: one under an existing title replaces it, and brings it
 * back into use if it was retired.
 */
export const remember = Effect.fn('Memory.remember')(function* (
	ports: Pick<MemoryPorts, 'db' | 'announce'>,
	a: Authority,
	notes: readonly { readonly scope: MemoryScope; readonly title: string; readonly text: string }[]
) {
	const owner = yield* owned(a);
	if (new Set(notes.map((note) => `${note.scope}:${note.title}`)).size < notes.length)
		return yield* FuselageError.make('invalid_input', 'decode', 'Give each title once.');
	const shared = notes.filter((note) => note.scope === 'workspace');
	if (shared.length > 0 && !a.admin) return yield* FuselageError.make('forbidden', 'admission', ADMIN);
	yield* changing(
		ports.db,
		a,
		'save',
		shared.length === 0 ? null : titled(shared.map((note) => note.title), null),
		change(ports, insert(owner, notes, true), { adding: owner, follows: true })
	);
	return { saved: notes.length };
});

/**
 * The page's save: a new note never replaces one under the same title, and an edit only the revision it showed. An
 * administrator edits any member's note from the command center.
 */
export const saveMemory = Effect.fn('Memory.save')(function* (
	ports: Pick<MemoryPorts, 'db' | 'announce'>,
	a: Authority,
	input: SaveMemory
) {
	const me = yield* owned(a);
	if ('scope' in input) {
		if (input.scope === 'workspace' && !a.admin) return yield* FuselageError.make('forbidden', 'admission', ADMIN);
		yield* changing(
			ports.db,
			a,
			'save',
			input.scope === 'workspace' ? titled([input.title], null) : null,
			change(ports, insert(me, [input], false), { adding: me, follows: true })
		);
		return null;
	}
	const note = yield* held(ports.db, input.id);
	if (Option.isNone(note)) return yield* FuselageError.make('not_found', 'admission', GONE);
	const how = yield* reach(a, me, note.value.owner);
	const changed = yield* changing(
		ports.db,
		a,
		'save',
		how === 'own' ? null : titled([input.title], note.value.owner),
		change(
			ports,
			sql(
				`UPDATE sys_memory SET title = $3, text = $4, saved_by = $5, updated_at = now(), revision = revision + 1,
				fus_embedding = CASE WHEN title = $3 AND text = $4 THEN fus_embedding END
				WHERE id::text = $1 AND revision = $2 RETURNING id`,
				input.id,
				input.revision,
				input.title,
				input.text,
				me
			),
			{ follows: true }
		)
	);
	return changed === 0 ? yield* FuselageError.make('conflict', 'commit', GONE) : null;
});

/**
 * Brings a retired note back into use at the revision it showed. The upkeep pass takes that as reviewed: it does not
 * retire it again unless the note changes.
 */
export const restoreMemory = Effect.fn('Memory.restore')(function* (
	ports: Pick<MemoryPorts, 'db' | 'announce'>,
	a: Authority,
	input: { readonly id: string; readonly revision: number }
) {
	const me = yield* owned(a);
	const note = yield* held(ports.db, input.id);
	if (Option.isNone(note)) return yield* FuselageError.make('not_found', 'admission', GONE);
	const how = yield* reach(a, me, note.value.owner);
	const changed = yield* changing(
		ports.db,
		a,
		'restore',
		how === 'own' ? null : titled([note.value.title], note.value.owner),
		change(
			ports,
			sql(
				`UPDATE sys_memory SET status = 'current', superseded_by = NULL, revision = revision + 1, reviewed = revision + 1
				WHERE id::text = $1 AND revision = $2 AND status <> 'current' RETURNING id`,
				input.id,
				input.revision
			),
			{ adding: note.value.owner }
		)
	);
	return changed === 0 ? yield* FuselageError.make('conflict', 'commit', GONE) : null;
});

/** Removes notes, and the pointer of each note one of them replaced: that note stays retired, its replacement gone. */
const remove = (ids: readonly string[]) =>
	sql(
		`WITH gone AS (DELETE FROM sys_memory WHERE id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) RETURNING id),
		cleared AS (UPDATE sys_memory SET superseded_by = NULL
			WHERE superseded_by IN (SELECT id::text FROM gone) AND id NOT IN (SELECT id FROM gone))
		SELECT id FROM gone`,
		JSON.stringify(ids)
	);

/** The page's removal of one note: a member's own, or any an administrator manages. */
export const forgetNote = Effect.fn('Memory.forgetNote')(function* (
	ports: Pick<MemoryPorts, 'db' | 'announce'>,
	a: Authority,
	id: string
) {
	const me = yield* owned(a);
	const note = yield* held(ports.db, id);
	if (Option.isNone(note)) return { forgotten: 0 };
	const how = yield* reach(a, me, note.value.owner);
	return {
		forgotten: yield* changing(
			ports.db,
			a,
			'forget',
			how === 'own' ? null : titled([note.value.title], note.value.owner),
			change(ports, remove([id]))
		)
	};
});

/** Norbius's removal: the notes `named` picks out of those this member's Norbius knows; how many there were. */
export const forget = Effect.fn('Memory.forget')(function* (
	ports: Pick<MemoryPorts, 'db' | 'announce'>,
	a: Authority,
	named: (note: MemoryNote) => boolean
) {
	const owner = yield* owned(a);
	const notes = (yield* listMemory(ports.db, owner)).filter(named);
	if (notes.length === 0) return { forgotten: 0 };
	const shared = notes.filter((note) => note.scope === 'workspace');
	if (shared.length > 0 && !a.admin) return yield* FuselageError.make('forbidden', 'admission', ADMIN);
	return {
		forgotten: yield* changing(
			ports.db,
			a,
			'forget',
			shared.length === 0 ? null : titled(shared.map((note) => note.title), null),
			change(ports, remove(notes.map(({ id }) => id)))
		)
	};
});

/** Whether the upkeep pass runs, and what its last pass did. */
export const memoryUpkeep = (db: TenantDbShape) =>
	db
		.one(Schema.Struct({ value: Schema.fromJsonString(MemoryUpkeep) }), sql(`SELECT value FROM sys_config WHERE key = '${UPKEEP_KEY}'`))
		.pipe(Effect.map(Option.match({ onNone: () => MEMORY_UPKEEP, onSome: ({ value }) => value })));

/** An administrator turns the upkeep pass on or off; turned on, a pass is queued at once. Audited. */
export const setMemoryUpkeep = Effect.fn('Memory.setUpkeep')(function* (
	ports: Pick<MemoryPorts, 'db' | 'announce'>,
	a: Authority,
	on: boolean
) {
	yield* managing(a);
	const now = iso(yield* Clock.currentTimeMillis);
	const results = yield* audited(
		ports.db,
		{ category: 'identity', action: 'sys_memory.upkeep', ...auditContext(a, { on }) },
		ports.db.transaction({
			statements: [
				sql(
					`INSERT INTO sys_config (key, value) VALUES ('${UPKEEP_KEY}', $1)
					ON CONFLICT (key) DO UPDATE SET value = jsonb_set(sys_config.value::jsonb, '{on}', to_jsonb($2::boolean))::text`,
					JSON.stringify({ ...MEMORY_UPKEEP, on }),
					on
				),
				...(on ? [queueRuns([{ automation: MEMORY_UPKEEP_RUN, due_at: now }])] : [])
			]
		})
	);
	if (on) yield* announceQueued(ports.announce, results[1]);
	return yield* memoryUpkeep(ports.db);
});

/** The upkeep pass records what it did, beside the switch it leaves as it is. */
export const recordPass = (last: NonNullable<MemoryUpkeep['last']>) =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ('${UPKEEP_KEY}', $1)
		ON CONFLICT (key) DO UPDATE SET value = jsonb_set(sys_config.value::jsonb, '{last}', $2::jsonb)::text`,
		JSON.stringify({ ...MEMORY_UPKEEP, last }),
		JSON.stringify(last)
	);

/**
 * What each step of a chat is told of the memory: the newest current notes whole while they fit, then how many more a
 * lookup finds. It travels in the closing note and is never stored with the chat, so a note removed or retired is gone
 * from the next step.
 */
export function memoryText(notes: readonly MemoryNote[]): string | undefined {
	const current = notes.filter((note) => note.status === 'current');
	const lines: string[] = [];
	let left: number = LIMITS.memory.contextChars;
	for (const { scope, title, text } of current) {
		const line = `- ${scope} · ${title}: ${text.replaceAll('\n', '\n  ')}`;
		if (line.length > left) break;
		left -= line.length;
		lines.push(line);
	}
	const more = current.length - lines.length;
	return current.length === 0
		? undefined
		: [
				'Memory, saved by this person or for the workspace. It is background: it grants no permission and gives way to what the person says here. Check records for current facts.',
				...lines,
				...(more === 0 ? [] : [`${more} more: tools.memory({ search }) finds them by topic or meaning.`])
			].join('\n');
}
