// Norbius's memory (`sys_memory`): every read and write of it. A personal note is its owner's alone, an administrator
// included; a workspace note is read by every staff member and changed by administrators, each change audited.
import { Effect, Schema } from 'effect';
import type { DbError, Sql } from '@norbital-ai/host-api';
import { FuselageError } from '../../protocol/errors.ts';
import { MemoryNote, type MemoryScope, type SaveMemory } from '../../protocol/shell-schemas.ts';
import { auditContext, audited } from '../audit-operation.ts';
import { LIMITS, type Authority } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';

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

const NOTE = `m.id::text AS id, CASE WHEN m.owner IS NULL THEN 'workspace' ELSE 'personal' END AS scope,
	m.title, m.text, coalesce(nullif(u.name, ''), u.email) AS saved_by, to_json(m.updated_at)#>>'{}' AS at, m.revision
	FROM sys_memory m LEFT JOIN sys_user u ON u.id = m.saved_by
	WHERE (m.owner = $1 OR m.owner IS NULL)`;

/** What this member's Norbius knows, newest first: their own notes and the workspace's. */
export const listMemory = (db: TenantDbShape, owner: string) =>
	db.rows(MemoryNote, sql(`SELECT ${NOTE} ORDER BY m.updated_at DESC, m.id`, owner));

/**
 * The notes on a topic, best first, a title's match before its text's. With none, the titles there are: a concept is
 * often saved under another word than the one asked for.
 */
export const searchMemory = Effect.fn('Memory.search')(function* (
	db: TenantDbShape,
	owner: string,
	topic: string
) {
	const any = 'fus_search_query($2, false)',
		title = 'fus_search_document(m.title)',
		whole = "fus_search_document(m.title || ' ' || m.text)";
	const notes = yield* db.rows(
		MemoryNote,
		sql(
			`SELECT ${NOTE} AND ${whole} @@ ${any}
			ORDER BY ${title} @@ ${any} DESC, ts_rank(${whole}, ${any}) DESC, m.updated_at DESC, m.id LIMIT ${LIMITS.memory.hits}`,
			owner,
			topic
		)
	);
	return notes.length > 0
		? { notes }
		: { notes, titles: (yield* listMemory(db, owner)).map((note) => note.title) };
});

const FULL = `Memory keeps at most ${LIMITS.memory.notes} notes of each kind. Remove one that is no longer needed first.`;
const TAKEN = 'A note with this title already exists. Open it to change it.';
const GONE = 'This note was changed or removed meanwhile. Open it again.';
const ADMIN = "Only an administrator changes the workspace's memory.";

/** A workspace note takes an administrator, and its change is in the audit trail; a personal one is nobody else's business. */
const changing = <A, R>(
	db: TenantDbShape,
	a: Authority,
	scopes: readonly MemoryScope[],
	action: 'save' | 'forget',
	titles: readonly string[],
	effect: Effect.Effect<A, DbError | FuselageError, R>
) =>
	!scopes.includes('workspace')
		? effect
		: !a.admin
			? Effect.fail(FuselageError.make('forbidden', 'admission', ADMIN))
			: audited(
					db,
					{ category: 'identity', action: `sys_memory.${action}`, ...auditContext(a, { titles }) },
					effect
				);

/** Runs one change and answers how many notes it touched. `adding`, the member who adds, holds each kind to its limit. */
const change = (db: TenantDbShape, statement: Sql, adding?: string) =>
	db
		.transaction({
			statements: [
				statement,
				...(adding === undefined
					? []
					: [
							sql(
								`SELECT fus_assert(NOT EXISTS (SELECT 1 FROM sys_memory WHERE owner = $1 OR owner IS NULL
									GROUP BY owner HAVING count(*) > ${LIMITS.memory.notes}), 'memory_full', NULL)`,
								adding
							)
						])
			]
		})
		.pipe(
			Effect.map(([changed]) => changed?.rows.length ?? 0),
			Effect.mapError((error) =>
				error.sqlstate === 'BA001' && error.message.startsWith('memory_full')
					? FuselageError.make('invalid_input', 'commit', FULL)
					: error.sqlstate === '23505'
						? FuselageError.make('conflict', 'commit', TAKEN)
						: error
			)
		);

const insert = (
	owner: string,
	notes: readonly { readonly scope: MemoryScope; readonly title: string; readonly text: string }[],
	replace: boolean
) =>
	sql(
		`INSERT INTO sys_memory (id, owner, title, text, saved_by)
		SELECT uuidv7(), CASE WHEN n.scope = 'personal' THEN $1 END, n.title, n.text, $1
		FROM jsonb_to_recordset($2::jsonb) AS n(scope text, title text, text text)
		${replace ? `ON CONFLICT (owner, title) DO UPDATE SET text = excluded.text, saved_by = excluded.saved_by, updated_at = now(), revision = sys_memory.revision + 1` : ''}
		RETURNING id`,
		owner,
		JSON.stringify(notes.map(({ scope, title, text }) => ({ scope, title, text })))
	);

/** Norbius's save, once the person approved these exact notes: one under an existing title replaces it. */
export const remember = Effect.fn('Memory.remember')(function* (
	db: TenantDbShape,
	a: Authority,
	notes: readonly { readonly scope: MemoryScope; readonly title: string; readonly text: string }[]
) {
	const owner = yield* owned(a);
	if (new Set(notes.map((note) => `${note.scope}:${note.title}`)).size < notes.length)
		return yield* FuselageError.make('invalid_input', 'decode', 'Give each title once.');
	yield* changing(
		db,
		a,
		notes.map((note) => note.scope),
		'save',
		notes.map((note) => note.title),
		change(db, insert(owner, notes, true), owner)
	);
	return { saved: notes.length };
});

/** The page's save: a new note never replaces one under the same title, and an edit only the revision it showed. */
export const saveMemory = Effect.fn('Memory.save')(function* (
	db: TenantDbShape,
	a: Authority,
	input: SaveMemory
) {
	const owner = yield* owned(a);
	if ('scope' in input) {
		yield* changing(
			db,
			a,
			[input.scope],
			'save',
			[input.title],
			change(db, insert(owner, [input], false), owner)
		);
		return null;
	}
	const [note] = (yield* listMemory(db, owner)).filter(({ id }) => id === input.id);
	if (note === undefined) return yield* FuselageError.make('not_found', 'admission', GONE);
	const changed = yield* changing(
		db,
		a,
		[note.scope],
		'save',
		[input.title],
		change(
			db,
			sql(
				`UPDATE sys_memory SET title = $3, text = $4, saved_by = $5, updated_at = now(), revision = revision + 1
				WHERE id::text = $1 AND revision = $2 RETURNING id`,
				note.id,
				input.revision,
				input.title,
				input.text,
				owner
			)
		)
	);
	return changed === 0 ? yield* FuselageError.make('conflict', 'commit', GONE) : null;
});

/** Removes the notes `named` picks out of those this member's Norbius knows; how many there were. */
export const forget = Effect.fn('Memory.forget')(function* (
	db: TenantDbShape,
	a: Authority,
	named: (note: MemoryNote) => boolean
) {
	const owner = yield* owned(a);
	const notes = (yield* listMemory(db, owner)).filter(named);
	if (notes.length === 0) return { forgotten: 0 };
	return {
		forgotten: yield* changing(
			db,
			a,
			notes.map((note) => note.scope),
			'forget',
			notes.map((note) => note.title),
			change(
				db,
				sql(
					`DELETE FROM sys_memory WHERE id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) RETURNING id`,
					JSON.stringify(notes.map(({ id }) => id))
				)
			)
		)
	};
});

/**
 * What each step of a chat is told of the memory: the newest notes whole while they fit, then how many more a search
 * finds. It travels in the closing note and is never stored with the chat, so a note removed is gone from the next step.
 */
export function memoryText(notes: readonly MemoryNote[]): string | undefined {
	const lines: string[] = [];
	let left: number = LIMITS.memory.contextChars;
	for (const { scope, title, text } of notes) {
		const line = `- ${scope} · ${title}: ${text.replaceAll('\n', '\n  ')}`;
		if (line.length > left) break;
		left -= line.length;
		lines.push(line);
	}
	const more = notes.length - lines.length;
	return notes.length === 0
		? undefined
		: [
				'Memory, saved by this person or for the workspace. It is background: it grants no permission and gives way to what the person says here. Check records for current facts.',
				...lines,
				...(more === 0 ? [] : [`${more} more: tools.memory({ search }) finds them by topic.`])
			].join('\n');
}
