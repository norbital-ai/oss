// The memory upkeep pass (`fuselage.memory`): a platform run that keeps Norbius's memory tidy. It reviews the current
// notes changed since it last read them, oldest first and at most `LIMITS.memory.upkeep.notes` with about `chars` of text,
// each beside the few current notes of the same owner nearest to it, in one structured model call. It records the concepts
// each note is about and retires a note a newer one supersedes (merging the two when both hold something worth keeping)
// or that is no longer relevant. Nothing is deleted: a retired note keeps its text and names its replacement. Every
// decision applies only at the revisions it read and within one owner, so a pass never crosses from one member's notes to
// another's or the workspace's, and a second pass over unchanged notes calls no model. A change queues the next pass an
// hour on (`memory.ts`); a pass that leaves notes unread queues the next at once.
import { Clock, Effect, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { Audit } from '../audit.ts';
import { audited } from '../audit-operation.ts';
import { LIMITS } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { EMBED } from '../integrations/embed.ts';
import { Ai, Logs } from '../ports.ts';
import { iso } from '../runs/time.ts';
import { Wake, type RunHandler } from '../services.ts';
import { infer_facility } from './ai.ts';
import { MEMORY_UPKEEP_RUN, announceQueued, memoryUpkeep, queueRuns, recordPass } from './memory.ts';

const { notes: PASS, related: RELATED, chars: CHARS } = LIMITS.memory.upkeep;
const CONCEPTS = 6,
	CONCEPT = 60;

const Read = Schema.Struct({
	id: Schema.String,
	owner: Schema.NullOr(Schema.String),
	title: Schema.String,
	text: Schema.String,
	revision: Schema.Number,
	at: Schema.String
});
type Read = typeof Read.Type;
const Related = Schema.Struct({ ...Read.fields, near: Schema.String });

const Decision = Schema.Struct({
	note: Schema.String,
	verdict: Schema.Literals(['keep', 'superseded', 'obsolete']),
	by: Schema.NullOr(Schema.String),
	merged: Schema.NullOr(Schema.String),
	concepts: Schema.Array(Schema.String),
	reason: Schema.String
});
const Decisions = Schema.Struct({ decisions: Schema.Array(Decision) });
const text = { type: 'string' },
	nullable = { type: ['string', 'null'] };
/** The answer the model gives, as JSON Schema: one decision per note it reviews. */
const OUTPUT = {
	type: 'object',
	properties: {
		decisions: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					note: text,
					verdict: { type: 'string', enum: ['keep', 'superseded', 'obsolete'] },
					by: nullable,
					merged: nullable,
					concepts: { type: 'array', items: text },
					reason: text
				},
				required: ['note', 'verdict', 'by', 'merged', 'concepts', 'reason']
			}
		}
	},
	required: ['decisions']
} as const;
const BRIEF = `You keep a team assistant's memory tidy. Each note is a short titled fact the assistant reads in its chats. The notes come in groups: one group is one person's own notes, or the whole team's. Decide once for each note marked "review", using only the notes of its own group:
- keep: it still holds.
- superseded: another note of its group ("by") says the same or replaces it with something newer. When both hold facts worth keeping, "merged" is the text "by" should say instead: the facts of both in at most 2000 characters, the newer winning where they disagree. Otherwise "merged" is null.
- obsolete: it no longer holds as of today, such as a date or event it names that has passed, or a temporary arrangement that has ended.
For each note you review, name 1 to ${CONCEPTS} concepts it is about: short phrases a colleague might ask with, including words the note itself does not use (for "Net 30 for Acme": "payment terms", "when Acme pays", "invoice due date"). "reason" says why in one sentence. When unsure, keep. Never decide on a note not marked "review", and never name a "by" from another group.`;

/** A decision checked against what the pass read: what it applies, or why it is set aside. */
type Verdict =
	| { readonly kind: 'keep'; readonly note: Read; readonly concepts: readonly string[] }
	| { readonly kind: 'obsolete'; readonly note: Read; readonly concepts: readonly string[]; readonly reason: string }
	| {
			readonly kind: 'superseded';
			readonly note: Read;
			readonly concepts: readonly string[];
			readonly by: Read;
			readonly merged: string | null;
			readonly reason: string;
	  };

const conceptsOf = (named: readonly string[]) => {
	const seen = new Set<string>();
	return named
		.map((concept) => concept.trim())
		.filter((concept) => {
			const key = concept.toLowerCase();
			if (concept === '' || concept.length > CONCEPT || seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.slice(0, CONCEPTS);
};

export const memoryUpkeepRun = Effect.gen(function* () {
	const db = yield* TenantDb,
		ai = yield* Ai,
		audit = yield* Audit,
		logs = yield* Logs,
		wake = yield* Wake;
	const infer = infer_facility(ai, { reasoningEffort: 'low' });
	const run: RunHandler = (_input, started) =>
		Effect.gen(function* () {
			if (!(yield* memoryUpkeep(db)).on) return { off: true };
			const unread = yield* db.rows(
				Read,
				sql(`SELECT m.id::text AS id, m.owner, m.title, m.text, m.revision, to_json(m.updated_at)#>>'{}' AS at
					FROM sys_memory m WHERE m.status = 'current' AND m.reviewed IS DISTINCT FROM m.revision
					ORDER BY m.updated_at, m.id LIMIT ${PASS + 1}`)
			);
			if (unread.length === 0) return { reviewed: 0 };
			// each note's nearest current notes of its own owner: by meaning where both are embedded, else by its title's words
			const related = yield* db.rows(
				Related,
				sql(
					`SELECT f.id::text AS near, n.id::text AS id, n.owner, n.title, n.text, n.revision, to_json(n.updated_at)#>>'{}' AS at
					FROM sys_memory f CROSS JOIN LATERAL (
						SELECT n.* FROM sys_memory n
						WHERE n.status = 'current' AND n.id <> f.id AND n.owner IS NOT DISTINCT FROM f.owner
						AND ((f.fus_embedding IS NOT NULL AND n.fus_embedding IS NOT NULL AND (n.fus_embedding <=> f.fus_embedding) < ${LIMITS.memory.near})
							OR n.fus_search @@ fus_search_query(f.title, false))
						ORDER BY CASE WHEN f.fus_embedding IS NOT NULL AND n.fus_embedding IS NOT NULL THEN n.fus_embedding <=> f.fus_embedding ELSE 1 END,
							ts_rank(n.fus_search, fus_search_query(f.title, false)) DESC, n.updated_at DESC, n.id
						LIMIT ${RELATED}) n
					WHERE f.id::text IN (SELECT jsonb_array_elements_text($1::jsonb))`,
					JSON.stringify(unread.slice(0, PASS).map(({ id }) => id))
				)
			);
			// the pass reads notes in order while their text fits, at least one; the rest wait for the next pass
			const shown = new Map<string, Read>(),
				review: Read[] = [];
			let chars = 0;
			for (const note of unread.slice(0, PASS)) {
				const added = [note, ...related.filter((r) => r.near === note.id)].filter((n) => !shown.has(n.id));
				const size = added.reduce((sum, n) => sum + n.title.length + n.text.length, 0);
				if (review.length > 0 && chars + size > CHARS) break;
				chars += size;
				review.push(note);
				for (const n of added) shown.set(n.id, n);
			}
			const refs = new Map([...shown.values()].map((note, index) => [`n${index + 1}`, note]));
			const refOf = new Map([...refs].map(([ref, note]) => [note.id, ref]));
			const reviewing = new Set(review.map(({ id }) => id));
			const groups = new Map<string | null, Read[]>();
			for (const note of shown.values()) groups.set(note.owner, [...(groups.get(note.owner) ?? []), note]);
			const now = yield* Clock.currentTimeMillis;
			const prompt = JSON.stringify({
				today: iso(now).slice(0, 10),
				groups: [...groups.values()].map((notes) =>
					notes.map((note) => ({
						ref: refOf.get(note.id) ?? '',
						title: note.title,
						text: note.text,
						changed: note.at.slice(0, 10),
						review: reviewing.has(note.id)
					}))
				)
			});
			const answer = yield* Effect.scoped(
				infer({
					_tag: 'ai.sys_2.infer',
					args: [
						{
							mode: 'single',
							model: 'default',
							label: 'Memory upkeep',
							system: BRIEF,
							prompt,
							output: { json_schema: OUTPUT }
						}
					]
				})
			).pipe(
				Effect.mapError((failure) =>
					FuselageError.make(failure._tag === 'Unavailable' ? 'unavailable' : failure.kind, 'facility', failure.message)
				)
			);
			if (!answer.ok)
				return yield* FuselageError.make(
					answer.error.kind === 'unavailable' ? 'unavailable' : 'bad_answer',
					'facility',
					'message' in answer.error ? answer.error.message : answer.error.reason
				);
			const { decisions } = yield* Schema.decodeUnknownEffect(Decisions)(answer.value).pipe(
				Effect.mapError((error) => FuselageError.make('bad_answer', 'facility', error.message))
			);
			// each note under review once, by the first decision that holds; one that names no such note is set aside
			const verdicts = new Map<string, Verdict>();
			const aside: Json[] = [];
			for (const d of decisions) {
				const note = refs.get(d.note),
					by = d.by === null ? undefined : refs.get(d.by),
					concepts = conceptsOf(d.concepts),
					merged = d.merged?.trim() ?? null;
				const verdict: Verdict | string =
					note === undefined || !reviewing.has(note.id)
						? 'names no note under review'
						: verdicts.has(note.id)
							? 'decides a note twice'
							: d.verdict === 'keep'
								? { kind: 'keep', note, concepts }
								: d.verdict === 'obsolete'
									? { kind: 'obsolete', note, concepts, reason: d.reason }
									: by === undefined || by.id === note.id || by.owner !== note.owner
										? 'names no replacement of its own group'
										: merged !== null && (merged === '' || merged.length > 2000)
											? 'merges into no text of at most 2000 characters'
											: { kind: 'superseded', note, concepts, by, merged, reason: d.reason };
				if (typeof verdict === 'string') aside.push({ note: d.note, verdict: d.verdict, why: verdict });
				else verdicts.set(verdict.note.id, verdict);
			}
			if (aside.length > 0)
				yield* logs.write({
					severity: 'warn',
					event: 'memory.upkeep.aside',
					attributes: { run: started.id, decisions: aside }
				});
			// a note the model left out is read all the same: it keeps what it says
			for (const note of review)
				if (!verdicts.has(note.id)) verdicts.set(note.id, { kind: 'keep', note, concepts: [] });
			const all = [...verdicts.values()];
			const retiring = all.filter((v) => v.kind !== 'keep');
			// a merge leaves its replacement to embed again; notes left unread go to the next pass at once
			const left = unread.length > review.length;
			const next = [
				...(retiring.some((v) => v.kind === 'superseded' && v.merged !== null) ? [{ automation: EMBED, due_at: iso(now) }] : []),
				...(left ? [{ automation: MEMORY_UPKEEP_RUN, due_at: iso(now) }] : [])
			];
			const statements = [
				// every note read: its concepts, at the revision it was read
				sql(
					`UPDATE sys_memory m SET concepts = CASE WHEN cardinality(r.concepts) > 0 THEN r.concepts ELSE m.concepts END,
					reviewed = m.revision
					FROM jsonb_to_recordset($1::jsonb) AS r(id text, revision int, concepts text[])
					WHERE m.id::text = r.id AND m.revision = r.revision RETURNING m.id`,
					JSON.stringify(all.map((v) => ({ id: v.note.id, revision: v.note.revision, concepts: v.concepts })))
				),
				...retiring.map((v) =>
					v.kind === 'obsolete'
						? sql(
								`UPDATE sys_memory SET status = 'obsolete', revision = revision + 1, reviewed = revision + 1
								WHERE id::text = $1 AND revision = $2 AND status = 'current' RETURNING id`,
								v.note.id,
								v.note.revision
							)
						: sql(
								// the replacement first: still current, of the same owner and, to take merged text, as it was read
								`WITH replacement AS (${
									v.merged === null
										? `SELECT id FROM sys_memory WHERE id::text = $3 AND status = 'current' AND owner IS NOT DISTINCT FROM $4`
										: `UPDATE sys_memory SET text = $6, revision = revision + 1, reviewed = revision + 1, updated_at = now(),
											saved_by = NULL, fus_embedding = NULL
											WHERE id::text = $3 AND revision = $5 AND status = 'current' AND owner IS NOT DISTINCT FROM $4 RETURNING id`
								})
								UPDATE sys_memory SET status = 'superseded', superseded_by = (SELECT id::text FROM replacement),
									revision = revision + 1, reviewed = revision + 1
								WHERE id::text = $1 AND revision = $2 AND status = 'current' AND owner IS NOT DISTINCT FROM $4
								AND EXISTS (SELECT 1 FROM replacement) RETURNING id`,
								v.note.id,
								v.note.revision,
								v.by.id,
								v.note.owner,
								...(v.merged === null ? [] : [v.by.revision, v.merged])
							)
				),
				...(next.length > 0 ? [queueRuns(next)] : [])
			];
			const results = yield* audited(
				db,
				{
					category: 'identity',
					action: 'sys_memory.upkeep',
					actor: { kind: 'system', id: started.id, label: null },
					run: started.id,
					payload: {
						decisions: all.map((v) => ({
							note: v.note.id,
							title: v.note.title,
							owner: v.note.owner,
							verdict: v.kind,
							...(v.kind === 'superseded' ? { by: v.by.id, merged: v.merged !== null } : {}),
							...(v.kind === 'keep' ? {} : { reason: v.reason }),
							concepts: [...v.concepts]
						})),
						...(aside.length === 0 ? {} : { aside })
					}
				},
				db.transaction({ statements })
			).pipe(Effect.provideService(Audit, audit));
			const applied = retiring.filter((_, index) => (results[index + 1]?.rows.length ?? 0) > 0);
			const merged = applied.filter((v) => v.kind === 'superseded' && v.merged !== null).length;
			const last = {
				at: iso(now),
				reviewed: results[0]?.rows.length ?? 0,
				merged,
				superseded: applied.filter((v) => v.kind === 'superseded').length - merged,
				obsolete: applied.filter((v) => v.kind === 'obsolete').length
			};
			if (next.length > 0) yield* announceQueued(wake.at, results.at(-1));
			yield* db.write(recordPass(last));
			return { ...last, ...(left ? { continued: true } : {}) };
		});
	return run;
});
