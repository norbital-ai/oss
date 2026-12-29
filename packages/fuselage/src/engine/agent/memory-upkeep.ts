// The memory upkeep pass (`fuselage.memory`): a platform run that keeps Norbius's memory tidy. It reviews the current
// notes changed since it last read them, oldest first and at most `LIMITS.memory.upkeep.notes` with about `chars` of text,
// each beside the few current notes of the same owner nearest to it, in one structured model call. It records the concepts
// each note is about and retires a note a newer one supersedes (merging the two when both hold something worth keeping)
// or that is no longer relevant. Nothing is deleted: a retired note keeps its text and names its replacement. Every
// decision applies only at the revisions it read and within one owner, so a pass never crosses from one member's notes to
// another's or the workspace's, and a second pass over unchanged notes calls no model. A change queues the next pass an
// hour on (`memory.ts`); a pass that leaves notes unread queues the next at once.
import { Array as EffectArray, Clock, Effect, Schema } from 'effect';
import type { DbError } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { Audit, type AuditShape } from '../audit.ts';
import { audited } from '../audit-operation.ts';
import { LIMITS } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { EMBED } from '../integrations/embed.ts';
import { Ai, Logs } from '../ports.ts';
import { iso } from '../runs/time.ts';
import { Wake, type RunHandler } from '../services.ts';
import { infer_facility } from './infer.ts';
import {
	MEMORY_UPKEEP_RUN,
	announceQueued,
	memoryUpkeep,
	queueRuns,
	recordPass
} from './memory.ts';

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

/** A decision checked against what the pass read, as it applies to the note it is about. */
type Verdict = {
	readonly note: Read;
	readonly concepts: readonly string[];
	readonly reason: string;
} & (
	| { readonly kind: 'keep' }
	| { readonly kind: 'obsolete' }
	| { readonly kind: 'superseded'; readonly by: Read; readonly merged: string | null }
);
/** The concepts a decision names, once each, as many and as long as a note keeps. */
const conceptsOf = (named: readonly string[]): readonly string[] =>
	EffectArray.dedupeWith(
		named
			.map((concept) => concept.trim())
			.filter((concept) => concept !== '' && concept.length <= CONCEPT),
		(a, b) => a.toLowerCase() === b.toLowerCase()
	).slice(0, CONCEPTS);
/** What a decision does, given the notes shown by ref and those under review not yet decided; else why it is set aside. */
const verdictOf = (
	{
		note: ref,
		verdict,
		by: replacement,
		merged: text,
		concepts: named,
		reason
	}: typeof Decision.Type,
	refs: ReadonlyMap<string, Read>,
	review: readonly Read[],
	decided: ReadonlyMap<string, Verdict>
): Verdict | string => {
	const note = refs.get(ref);
	if (note === undefined || !review.includes(note)) return 'names no note under review';
	if (decided.has(note.id)) return 'decides a note twice';
	const concepts = conceptsOf(named);
	if (verdict !== 'superseded') return { kind: verdict, note, concepts, reason };
	const by = replacement === null ? undefined : refs.get(replacement);
	if (by === undefined || by.id === note.id || by.owner !== note.owner)
		return 'names no replacement of its own group';
	const merged = text?.trim() ?? null;
	return merged !== null && (merged === '' || merged.length > 2000)
		? 'merges into no text of at most 2000 characters'
		: { kind: 'superseded', note, concepts, reason, by, merged };
};

/** Retires a note at the revision read. */
const retire = (v: Exclude<Verdict, { readonly kind: 'keep' }>) =>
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
			);
const merges = (v: Verdict) => v.kind === 'superseded' && v.merged !== null;

/** What a pass reads: the notes under review, and all it shows with them. */
type Reading = {
	readonly review: readonly Read[];
	readonly shown: readonly Read[];
	/** Notes this pass leaves unread. */
	readonly left: boolean;
};
const reading = Effect.fnUntraced(function* (
	db: TenantDbShape
): Effect.fn.Return<Reading, DbError | FuselageError> {
	const unread = yield* db.rows(
		Read,
		sql(`SELECT m.id::text AS id, m.owner, m.title, m.text, m.revision, to_json(m.updated_at)#>>'{}' AS at
			FROM sys_memory m WHERE m.status = 'current' AND m.reviewed IS DISTINCT FROM m.revision
			ORDER BY m.updated_at, m.id LIMIT ${PASS + 1}`)
	);
	if (unread.length === 0) return { review: [], shown: [], left: false };
	const oldest = unread.slice(0, PASS);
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
			JSON.stringify(oldest.map(({ id }) => id))
		)
	);
	// the pass reads notes in order while their text fits, at least one; the rest wait for the next pass
	const shown = new Map<string, Read>(),
		review: Read[] = [];
	let chars = 0;
	for (const note of oldest) {
		const added = [note, ...related.filter((r) => r.near === note.id)].filter(
			(n) => !shown.has(n.id)
		);
		chars += added.reduce((sum, n) => sum + n.title.length + n.text.length, 0);
		if (review.length > 0 && chars > CHARS) break;
		for (const n of added) shown.set(n.id, n);
		review.push(shown.get(note.id) ?? note);
	}
	return { review, shown: [...shown.values()], left: unread.length > review.length };
});

type Refs = ReadonlyMap<string, Read>;
/** The model's decisions on the notes of one pass, each group's apart. */
const decide = Effect.fnUntraced(function* (
	infer: ReturnType<typeof infer_facility>,
	refs: Refs,
	review: readonly Read[],
	now: number
) {
	const groups = Map.groupBy(refs, ([, note]) => note.owner);
	const prompt = JSON.stringify({
		today: iso(now).slice(0, 10),
		groups: [...groups.values()].map((notes) =>
			notes.map(([ref, note]) => ({
				ref,
				title: note.title,
				text: note.text,
				changed: note.at.slice(0, 10),
				review: review.includes(note)
			}))
		)
	});
	const answer = yield* infer({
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
	}).pipe(
		Effect.mapError((failure) => FuselageError.make(failure.kind, 'facility', failure.message))
	);
	if (!answer.ok)
		return yield* answer.error.kind === 'unavailable'
			? FuselageError.make('unavailable', 'facility', answer.error.reason)
			: FuselageError.make('bad_answer', 'facility', answer.error.message);
	const { decisions } = yield* Schema.decodeUnknownEffect(Decisions)(answer.value).pipe(
		Effect.mapError((error) => FuselageError.make('bad_answer', 'facility', error.message))
	);
	return decisions;
});
/** Each note under review once, by the first decision that holds, and the decisions set aside. */
const judge = (
	decisions: (typeof Decisions.Type)['decisions'],
	refs: Refs,
	review: readonly Read[]
): { readonly verdicts: readonly Verdict[]; readonly aside: readonly Json[] } => {
	const decided = new Map<string, Verdict>(),
		aside: Json[] = [];
	for (const decision of decisions) {
		const verdict = verdictOf(decision, refs, review, decided);
		if (typeof verdict === 'string')
			aside.push({ note: decision.note, verdict: decision.verdict, why: verdict });
		else decided.set(verdict.note.id, verdict);
	}
	// a note the model left out is read all the same: it keeps what it says
	const kept = review
		.filter((note) => !decided.has(note.id))
		.map((note): Verdict => ({ kind: 'keep', note, concepts: [], reason: '' }));
	return { verdicts: [...decided.values(), ...kept], aside };
};
/** A verdict as the audit trail keeps it. */
const auditOf = (v: Verdict) => ({
	note: v.note.id,
	title: v.note.title,
	owner: v.note.owner,
	verdict: v.kind,
	...(v.kind === 'superseded' ? { by: v.by.id, merged: v.merged !== null } : {}),
	...(v.kind === 'keep' ? {} : { reason: v.reason }),
	concepts: [...v.concepts]
});
/** Every note read: its concepts, at the revision it was read. */
const recordConcepts = (verdicts: readonly Verdict[]) =>
	sql(
		`UPDATE sys_memory m SET concepts = CASE WHEN cardinality(r.concepts) > 0 THEN r.concepts ELSE m.concepts END,
							reviewed = m.revision
							FROM jsonb_to_recordset($1::jsonb) AS r(id text, revision int, concepts text[])
							WHERE m.id::text = r.id AND m.revision = r.revision RETURNING m.id`,
		JSON.stringify(
			verdicts.map((v) => ({ id: v.note.id, revision: v.note.revision, concepts: v.concepts }))
		)
	);

type PassPorts = {
	readonly db: TenantDbShape;
	readonly audit: AuditShape;
	readonly logs: Logs['Service'];
	readonly wake: Wake['Service'];
	readonly infer: ReturnType<typeof infer_facility>;
};
const upkeepPass = Effect.fnUntraced(function* (
	{ db, audit, logs, wake, infer }: PassPorts,
	run: string
) {
	if (!(yield* memoryUpkeep(db)).on) return { off: true };
	const { review, shown, left } = yield* reading(db);
	if (review.length === 0) return { reviewed: 0 };
	const now = yield* Clock.currentTimeMillis;
	const refs = new Map(shown.map((note, index) => [`n${index + 1}`, note]));
	const { verdicts, aside } = judge(yield* decide(infer, refs, review, now), refs, review);
	if (aside.length > 0)
		yield* logs.write({
			severity: 'warn',
			event: 'memory.upkeep.aside',
			attributes: { run, decisions: aside }
		});
	const retiring = verdicts.filter((v) => v.kind !== 'keep');
	// a merge leaves its replacement to embed again; notes left unread go to the next pass at once
	const next = [
		...(retiring.some(merges) ? [EMBED] : []),
		...(left ? [MEMORY_UPKEEP_RUN] : [])
	].map((automation) => ({ automation, due_at: iso(now) }));
	const results = yield* audited(
		db,
		{
			category: 'identity',
			action: 'sys_memory.upkeep',
			actor: { kind: 'system', id: run, label: null },
			run,
			payload: {
				decisions: verdicts.map(auditOf),
				...(aside.length === 0 ? {} : { aside })
			}
		},
		db.transaction({
			statements: [
				recordConcepts(verdicts),
				...retiring.map(retire),
				...(next.length > 0 ? [queueRuns(next)] : [])
			]
		})
	).pipe(Effect.provideService(Audit, audit));
	const applied = retiring.filter((_, index) => (results[index + 1]?.rows.length ?? 0) > 0);
	const merged = applied.filter(merges).length,
		obsolete = applied.filter((v) => v.kind === 'obsolete').length;
	const last = {
		at: iso(now),
		reviewed: results[0]?.rows.length ?? 0,
		merged,
		superseded: applied.length - obsolete - merged,
		obsolete
	};
	if (next.length > 0) yield* announceQueued(wake.at, results.at(-1));
	yield* db.write(recordPass(last));
	return { ...last, ...(left ? { continued: true } : {}) };
});

export const memoryUpkeepRun = Effect.gen(function* () {
	const ports: PassPorts = {
		db: yield* TenantDb,
		audit: yield* Audit,
		logs: yield* Logs,
		wake: yield* Wake,
		infer: infer_facility(yield* Ai, { reasoningEffort: 'low' })
	};
	const run: RunHandler = (_input, started) => upkeepPass(ports, started.id);
	return run;
});
