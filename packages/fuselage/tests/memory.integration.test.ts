// Norbius's memory over a native workspace: lookups by meaning and by indexed dates, administrators managing every note
// from the command center, and the upkeep pass under a scripted model.
import { randomUUID } from 'node:crypto';
import { describe, expect, layer } from '@effect/vitest';
import { Context, Effect, Layer, Schema, Stream } from 'effect';
import {
	Port,
	type AiEvent,
	type AiRequest,
	type AiResponse,
	type PortFailure
} from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import { Audit } from '../src/engine/audit.ts';
import { LIMITS } from '../src/engine/contracts.ts';
import type { TenantDbShape } from '../src/engine/db/tenant-db.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { embedRun } from '../src/engine/integrations/embed.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { memoryUpkeepRun } from '../src/engine/agent/memory-upkeep.ts';
import {
	listMemory,
	memoryText,
	searchMemory,
	type MemoryLookup
} from '../src/engine/agent/memory.ts';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import { MemoryNote, MemoryOwners, MemoryUpkeep } from '../src/protocol/shell-schemas.ts';
import { MEMORY_EMBEDDING } from '../src/system/data/model/sys_memory/+model.ts';
import {
	KitInvalid,
	respond_system_1,
	TestWorkspace,
	type WorkspaceServices
} from '../../fuselage-cli/src/test/effect.ts';
import { required } from './support/required.ts';
import { route_fixture } from './support/route-fixture.ts';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } },
	models: {},
	relationships: {},
	exposures: {},
	policies: {},
	agent: { internal: 'Staff brief.', skills: {} },
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {}
};

/**
 * A deterministic embedder: a word counts toward the concept it belongs to, so a question and a note that share no word
 * but share a concept lie near each other, as a real embedding model places them. Every text also carries a faint
 * constant, so none is the zero vector.
 */
const CONCEPTS = [
	['pay', 'pays', 'paid', 'payment', 'invoice', 'invoices', 'due', 'settled', 'terms', 'net'],
	['deliver', 'delivery', 'trucks', 'truck', 'arrive', 'dock', 'gate', 'loading'],
	['acme'],
	['harbour', 'grocer', 'foods'],
	['warehouse', 'stocktake', 'closed'],
	['reply', 'style', 'bullets', 'answer'],
	['backorder', 'back', 'order', 'stock']
];
const vectorOf = (text: string) => {
	const vector = Array.from({ length: MEMORY_EMBEDDING.dim }, (_, i): number =>
		i === MEMORY_EMBEDDING.dim - 1 ? 0.05 : 0
	);
	for (const word of text.toLowerCase().split(/[^a-z]+/))
		CONCEPTS.forEach((group, i) => {
			if (group.includes(word)) vector[i] = (vector[i] ?? 0) + 1;
		});
	return vector;
};
type Step = (request: AiRequest) => Stream.Stream<AiEvent, PortFailure>;
const answer = (response: AiResponse): Stream.Stream<AiEvent, PortFailure> =>
	Stream.succeed({ _tag: 'Response', response });
const say =
	(content: string): Step =>
	() =>
		answer({ content, tool_calls: [], finish: 'stop', usage: { input: 10, output: 5 } });
const remember =
	(input: Json): Step =>
	() =>
		answer({
			content: '',
			tool_calls: [{ id: randomUUID(), name: 'memory', input }],
			finish: 'tool',
			usage: { input: 10, output: 5 }
		});
// one workspace for the file: each test arms the model's script and whether the host embeds
const script: { steps: Step[]; requests: AiRequest[]; embeds: boolean } = {
	steps: [],
	requests: [],
	embeds: true
};
const arm = (steps: Step[], embeds = true) =>
	Object.assign(script, { steps, requests: [], embeds });
const workspace = TestWorkspace.layer({
	manifest,
	now: new Date().toISOString(),
	ports: Layer.succeed(Ai, {
		ask: respond_system_1,
		maxChoices: undefined,
		models: ['default'],
		deciders: Effect.succeed({ models: [], default: '' }),
		catalog: Effect.succeed({ models: [{ id: 'default', label: 'Default' }], default: 'default' }),
		embed: (inputs) =>
			script.embeds
				? Schema.decodeUnknownEffect(Schema.Array(Schema.String))(inputs).pipe(
						Effect.mapError(Port.failure('embeddings')),
						Effect.map((texts) => texts.map(vectorOf))
					)
				: Port.unavailable('ai.embed'),
		infer: (request) =>
			Stream.unwrap(
				Effect.sync(() => {
					script.requests.push(request);
					return (
						script.steps.shift()?.(request) ??
						Stream.fail(Port.failure('ai')(new Error('the script is spent')))
					);
				})
			)
	})
});

const Listed = Schema.Struct({ notes: Schema.Array(MemoryNote) });
/** Every node of an `EXPLAIN (FORMAT JSON)` plan. */
const nodes = (plan: Json): readonly { readonly [key: string]: Json }[] =>
	Array.isArray(plan)
		? plan.flatMap(nodes)
		: typeof plan === 'object' && plan !== null
			? [
					...('Node Type' in plan ? [plan] : []),
					...Object.values(plan).flatMap((value) =>
						typeof value === 'object' && value !== null ? nodes(value) : []
					)
				]
			: [];
const Row = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	status: Schema.String,
	superseded_by: Schema.NullOr(Schema.String),
	text: Schema.String,
	concepts: Schema.Array(Schema.String),
	embedded: Schema.Boolean
});

const setup = Effect.gen(function* () {
	const context = yield* Effect.context<TestWorkspace | WorkspaceServices>();
	const t = Context.get(context, TestWorkspace),
		route = yield* route_fixture(context),
		ai = Context.get(context, Ai);
	const unqueue = t.db.write({
		text: "DELETE FROM sys_run WHERE automation LIKE 'fuselage.%'",
		params: []
	});
	yield* t.db.write({ text: 'TRUNCATE sys_memory', params: [] });
	yield* t.db.write({ text: "DELETE FROM sys_config WHERE key = 'memory.upkeep'", params: [] });
	yield* unqueue;
	const user = (name: string, admin = false) =>
		Effect.gen(function* () {
			const id = randomUUID();
			yield* t.db.write({
				text: 'INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1, $2, $3, $4, $5)',
				params: [id, `${name}.${id}@x.test`, name, admin, 'staff']
			});
			const authority = yield* new Authorities(manifest, 'test').member(t.db, 'bootstrap', id);
			if (authority === null)
				return yield* Effect.fail(new KitInvalid({ message: `fixture member ${id} is absent` }));
			return { id, authority };
		});
	type Who = Effect.Success<ReturnType<typeof user>>;
	const call = (who: Who, callable: string, input: Json) =>
		route
			.dispatch(
				{ callable, input, key: randomUUID(), issuedAt: new Date().toISOString() },
				who.authority
			)
			.pipe(Effect.map(({ outcome }) => (outcome.kind === 'committed' ? outcome.output : outcome)));
	const notes = (who: Who) =>
		call(who, 'sys_memory.list', {}).pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(Listed)),
			Effect.map(({ notes }) => notes)
		);
	const rows = t.db.rows(Row, {
		text: `SELECT id::text AS id, title, status, superseded_by, text, to_json(concepts) AS concepts, fus_embedding IS NOT NULL AS embedded
			FROM sys_memory ORDER BY title`,
		params: []
	});
	const runs = (automation: string) =>
		t.db.value(Schema.Number, {
			text: `SELECT count(*)::int FROM sys_run WHERE automation = $1 AND state = 'queued'`,
			params: [automation]
		});
	const embed = Effect.gen(function* () {
		const handler = yield* embedRun.pipe(Effect.provide(context));
		return yield* handler({}, { id: randomUUID(), starter: null });
	});
	const upkeep = Effect.gen(function* () {
		const handler = yield* memoryUpkeepRun.pipe(Effect.provide(context));
		return yield* handler({}, { id: randomUUID(), starter: null });
	});
	const look = (owner: string, lookup: MemoryLookup, db: TenantDbShape = t.db) =>
		searchMemory({ db, ai }, owner, lookup, 'UTC');
	return { context, t, user, call, notes, rows, runs, unqueue, embed, upkeep, look, ai };
});

layer(workspace, { excludeTestServices: true })("Norbius's memory", (it) => {
	describe('lookups', () => {
		it.effect('finds a note by what it means, where its words alone find nothing', () =>
			Effect.gen(function* () {
				const { user, call, embed, look } = yield* setup;
				const me = yield* user('meaning');
				for (const [title, text] of [
					['Harbour Foods', 'Invoices are settled net 30.'],
					['Payment terms for Acme', 'Acme: net 45 from the invoice date.'],
					['Loading dock', 'Trucks arrive at gate 2 before 10:00.']
				] as const)
					yield* call(me, 'sys_memory.save', { scope: 'personal', title, text });
				arm([]);
				expect(yield* embed).toEqual({ embedded: 3 });
				// no word of the question is in the note: only its meaning finds it
				const grocer = (yield* look(me.id, { search: 'when must that grocer pay?' })).notes.map(
					(n) => n.title
				);
				expect(grocer).toContain('Harbour Foods');
				expect(grocer).not.toContain('Loading dock');
				expect((yield* look(me.id, { search: 'when does Acme have to pay' })).notes[0]?.title).toBe(
					'Payment terms for Acme'
				);
				// a host that embeds nothing looks by words alone: the grocer's note is beyond them
				arm([], false);
				expect(
					(yield* look(me.id, { search: 'when must that grocer pay?' })).notes.map((n) => n.title)
				).toEqual(['Payment terms for Acme']);
				// nothing near in meaning or words: the titles there are, never the nearest unrelated note
				arm([]);
				expect(yield* look(me.id, { search: 'consignment' })).toEqual({
					notes: [],
					titles: ['Loading dock', 'Payment terms for Acme', 'Harbour Foods']
				});
			})
		);

		it.effect('lists notes saved at the same moment newest first', () =>
			Effect.gen(function* () {
				const { t, user, look } = yield* setup;
				const me = yield* user('same-moment');
				yield* t.db.write({
					text: `INSERT INTO sys_memory (id, owner, title, text) SELECT uuidv7(), $1, 'Note ' || n, 'Gate ' || n FROM generate_series(1, 3) n`,
					params: [me.id]
				});
				const newest = ['Note 3', 'Note 2', 'Note 1'];
				expect((yield* look(me.id, {})).notes.map((n) => n.title)).toEqual(newest);
				arm([]);
				expect(yield* look(me.id, { search: 'consignment' })).toEqual({
					notes: [],
					titles: newest
				});
			})
		);

		it.effect(
			'filters by the dates a note was saved and changed through their indexes, in one statement',
			() =>
				Effect.gen(function* () {
					const { t, user, look } = yield* setup;
					const me = yield* user('dates'),
						peer = yield* user('dates-peer');
					// 2,000 notes over 2026: the workspace's, this member's and a peer's, a day apart
					yield* t.db.write({
						text: `INSERT INTO sys_memory (id, owner, title, text, created_at, updated_at, concepts)
						SELECT gen_random_uuid(), CASE n % 3 WHEN 0 THEN NULL WHEN 1 THEN $1 ELSE $2 END, 'Note ' || n,
							'About invoice ' || n, timestamptz '2026-01-01' + n * interval '4 hours',
							timestamptz '2026-01-01' + n * interval '4 hours' + interval '2 days', '{}'
						FROM generate_series(1, 2000) n`,
						params: [me.id, peer.id]
					});
					yield* t.db.write({ text: 'ANALYZE sys_memory', params: [] });
					const seen: { text: string; params: readonly Json[] }[] = [];
					const recording: TenantDbShape = {
						...t.db,
						rows: (schema, statement) => (seen.push(statement), t.db.rows(schema, statement)),
						value: (schema, statement) => (seen.push(statement), t.db.value(schema, statement)),
						one: (schema, statement) => (seen.push(statement), t.db.one(schema, statement))
					};
					const week = { from: '2026-03-01', to: '2026-03-07' };
					const found = yield* look(me.id, { updated: week }, recording);
					expect(seen).toHaveLength(1);
					const within = (at: string) => at >= '2026-03-01T00:00:00' && at < '2026-03-08T00:00:00';
					expect(found.notes.length).toBe(LIMITS.memory.hits);
					expect(
						found.notes.every((n) => within(n.at) && (n.scope === 'workspace' || n.title !== ''))
					).toBe(true);
					expect(found.notes.map((n) => n.at)).toEqual(
						[...found.notes.map((n) => n.at)].sort().reverse()
					);
					const created = yield* look(me.id, {
						created: { from: '2026-06-01T00:00:00Z', to: '2026-06-01T12:00:00Z' }
					});
					expect(created.notes.length).toBeGreaterThan(0);
					for (const { created: at } of created.notes)
						(expect(Date.parse(at)).toBeGreaterThanOrEqual(Date.parse('2026-06-01T00:00:00Z')),
							expect(Date.parse(at)).toBeLessThanOrEqual(Date.parse('2026-06-01T12:00:00Z')));
					// the plan walks the owner-and-date index, never the whole table
					const index = yield* t.db.value(Schema.String, {
						text: `SELECT indexname FROM pg_indexes WHERE tablename = 'sys_memory' AND indexdef LIKE '%(owner, updated_at)%'`,
						params: []
					});
					for (const lookup of [{ updated: week }, { search: 'invoice', updated: week }] as const) {
						seen.length = 0;
						yield* look(me.id, lookup, recording);
						const [statement] = seen;
						const plan = nodes(
							yield* t.db.value(Schema.Json, {
								text: `EXPLAIN (ANALYZE, FORMAT JSON) ${required(statement).text}`,
								params: required(statement).params
							})
						);
						expect(plan).toContainEqual(
							expect.objectContaining({
								'Index Name': index,
								'Index Cond': expect.stringContaining('updated_at')
							})
						);
						// no read of the table tests the date row by row
						expect(
							plan.filter(
								(node) =>
									node['Node Type'] === 'Seq Scan' &&
									node['Relation Name'] === 'sys_memory' &&
									String(node['Filter']).includes('updated_at')
							)
						).toEqual([]);
					}
				})
		);

		it.effect(
			'answers a lookup over 2,000 notes in one statement, at most its hits, current notes first',
			() =>
				Effect.gen(function* () {
					const { t, user, look } = yield* setup;
					const me = yield* user('many'),
						others = yield* Effect.forEach(Array.from({ length: 8 }), (_, i) => user(`many-${i}`));
					// the workspace's 200, this member's 200 and 1,600 of eight peers: the scale of a busy workspace's memory
					yield* t.db.write({
						text: `INSERT INTO sys_memory (id, owner, title, text, fus_embedding, status)
						SELECT gen_random_uuid(), CASE WHEN n <= 200 THEN NULL WHEN n <= 400 THEN $1 ELSE $2::jsonb->>(n % 8) END,
							'Note ' || n, CASE n % 4 WHEN 0 THEN 'Acme pays net 30.' WHEN 1 THEN 'Trucks arrive at the dock.' ELSE 'Reply in short bullets.' END,
							(SELECT array_agg(CASE WHEN d = n % 7 THEN 1 WHEN d = 1535 THEN 0.05 ELSE 0 END ORDER BY d) FROM generate_series(0, 1535) d)::vector,
							CASE WHEN n % 50 = 0 THEN 'obsolete' ELSE 'current' END
						FROM generate_series(1, 2000) n`,
						params: [me.id, JSON.stringify(others.map(({ id }) => id))]
					});
					yield* t.db.write({ text: 'ANALYZE sys_memory', params: [] });
					const times: number[] = [];
					for (let i = 0; i < 30; i++) {
						const started = performance.now();
						const found = yield* look(me.id, {
							search: i % 2 === 0 ? 'when does Acme pay' : 'invoice due'
						});
						times.push(performance.now() - started);
						expect(found.notes.length).toBe(LIMITS.memory.hits);
						expect(found.notes.findIndex((n) => n.status !== 'current')).toBe(-1);
					}
					times.sort((a, b) => a - b);
					// a generous ceiling against a regression to a scan per note; the measured times are in the report
					expect(times[Math.floor(times.length * 0.95)]).toBeLessThan(1_000);
				})
		);
	});

	describe('the command center', () => {
		it.effect(
			'an administrator lists, reads, edits and removes any member’s notes, each change audited with who made it',
			() =>
				Effect.gen(function* () {
					const { context, user, call, notes } = yield* setup;
					arm([]);
					const admin = yield* user('memory-admin', true),
						member = yield* user('memory-member'),
						peer = yield* user('memory-peer');
					yield* call(member, 'sys_memory.save', {
						scope: 'personal',
						title: 'Reply style',
						text: 'Short bullets.'
					});
					yield* call(admin, 'sys_memory.save', {
						scope: 'workspace',
						title: 'Backorder',
						text: 'No stock yet.'
					});
					expect(
						Schema.decodeUnknownSync(MemoryOwners)(yield* call(admin, 'sys_memory.owners', {}))
					).toEqual({
						owners: [
							{ id: null, name: null, notes: 1, current: 1 },
							{ id: member.id, name: 'memory-member', notes: 1, current: 1 }
						]
					});
					const [own] = Schema.decodeUnknownSync(Listed)(
						yield* call(admin, 'sys_memory.notes', { owner: member.id })
					).notes;
					yield* call(admin, 'sys_memory.save', {
						id: required(own).id,
						revision: 1,
						title: 'Reply style',
						text: 'One sentence.'
					});
					expect(yield* notes(member)).toMatchObject([
						{ title: 'Reply style', text: 'One sentence.', saved_by: 'memory-admin', revision: 2 },
						{ title: 'Backorder', scope: 'workspace' }
					]);
					// a member still sees only their own and the workspace's, and manages nobody's
					expect((yield* notes(peer)).map((n) => n.title)).toEqual(['Backorder']);
					for (const refused of [
						call(peer, 'sys_memory.owners', {}),
						call(peer, 'sys_memory.notes', { owner: member.id }),
						call(peer, 'sys_memory.set_upkeep', { on: false })
					])
						expect(yield* Effect.flip(refused)).toMatchObject({ code: 'forbidden' });
					expect(
						yield* Effect.flip(call(peer, 'sys_memory.forget', { id: required(own).id }))
					).toMatchObject({ code: 'not_found' });
					expect(yield* call(admin, 'sys_memory.forget', { id: required(own).id })).toEqual({
						forgotten: 1
					});
					expect((yield* notes(member)).map((n) => n.title)).toEqual(['Backorder']);
					const audit = Context.get(context, Audit);
					const trail = yield* audit.query({ actor_id: admin.id, status: 'committed' });
					const changes = yield* Effect.forEach(
						trail.rows.filter((row) => row.action.startsWith('sys_memory.')),
						(row) => audit.detail(row.id)
					);
					expect(changes.map((event) => [event?.action, event?.payload])).toEqual(
						expect.arrayContaining([
							['sys_memory.save', expect.objectContaining({ request: { titles: ['Backorder'] } })],
							[
								'sys_memory.save',
								expect.objectContaining({ request: { titles: ['Reply style'], owner: member.id } })
							],
							[
								'sys_memory.forget',
								expect.objectContaining({ request: { titles: ['Reply style'], owner: member.id } })
							]
						])
					);
				})
		);
	});

	describe('upkeep', () => {
		/** The scripted model: decides by the titles it is shown, as a model reads them. */
		const deciding =
			(decide: (refs: ReadonlyMap<string, string>) => readonly Json[]): Step =>
			(request) => {
				const shown = Schema.decodeUnknownSync(
					Schema.fromJsonString(
						Schema.Struct({
							groups: Schema.Array(
								Schema.Array(Schema.Struct({ ref: Schema.String, title: Schema.String }))
							)
						})
					)
				)(String(request.messages[0]?.content));
				const refs = new Map(shown.groups.flat().map(({ title, ref }) => [title, ref]));
				return answer({
					content: JSON.stringify({ decisions: decide(refs) }),
					tool_calls: [],
					finish: 'stop',
					usage: { input: 100, output: 50 }
				});
			};
		const decision = (
			note: string,
			verdict: string,
			o: { by?: string; merged?: string; concepts?: readonly string[] } = {}
		) => ({
			note,
			verdict,
			by: o.by ?? null,
			merged: o.merged ?? null,
			concepts: o.concepts ?? [],
			reason: 'Scripted.'
		});

		it.effect(
			'merges duplicates, retires what is superseded or obsolete, records concepts, keeps history and calls no model twice',
			() =>
				Effect.gen(function* () {
					const { t, context, user, call, rows, runs, unqueue, embed, upkeep, look, notes } =
						yield* setup;
					arm([]);
					const admin = yield* user('upkeep-admin', true),
						me = yield* user('upkeep-member');
					for (const [title, text] of [
						['Acme payment terms', 'Acme pays net 30.'],
						['Acme terms', 'Acme pays net 45 from 1 December.'],
						['Warehouse closed', 'The warehouse is closed 1–3 December 2026 for stocktake.'],
						['Reply style', 'Short bullets.']
					] as const)
						yield* call(me, 'sys_memory.save', { scope: 'personal', title, text });
					for (const [title, text] of [
						['Acme', 'Our biggest customer.'],
						['Backorder', 'An order line with no stock yet.'],
						['Back order rule', 'Ship a backorder once stock arrives.']
					] as const)
						yield* call(admin, 'sys_memory.save', { scope: 'workspace', title, text });
					// each change queued one embedding run and one pass, an hour on
					expect([yield* runs('fuselage.embed'), yield* runs('fuselage.memory')]).toEqual([1, 1]);
					yield* embed;
					yield* unqueue;
					arm([
						deciding((refs) => [
							decision(required(refs.get('Acme payment terms')), 'superseded', {
								by: required(refs.get('Acme terms')),
								concepts: ['payment terms']
							}),
							decision(required(refs.get('Acme terms')), 'keep', {
								concepts: ['payment terms', 'when Acme pays', 'invoice due date']
							}),
							decision(required(refs.get('Warehouse closed')), 'obsolete', {
								concepts: ['warehouse']
							}),
							decision(required(refs.get('Reply style')), 'keep', { concepts: ['how to answer'] }),
							// another group's note is never a replacement: set aside, the workspace's note stays
							decision(required(refs.get('Acme')), 'superseded', {
								by: required(refs.get('Acme terms'))
							}),
							decision(required(refs.get('Back order rule')), 'superseded', {
								by: required(refs.get('Backorder')),
								merged: 'An order line with no stock yet; ship it once stock arrives.'
							}),
							decision('n999', 'obsolete')
						])
					]);
					expect(yield* upkeep).toEqual({
						at: expect.any(String),
						reviewed: 7,
						merged: 1,
						superseded: 1,
						obsolete: 1
					});
					expect(script.requests).toHaveLength(1);
					const byTitle = new Map((yield* rows).map((row) => [row.title, row]));
					expect(byTitle.get('Acme payment terms')).toMatchObject({
						status: 'superseded',
						superseded_by: byTitle.get('Acme terms')?.id,
						text: 'Acme pays net 30.'
					});
					expect(byTitle.get('Acme terms')).toMatchObject({
						status: 'current',
						concepts: ['payment terms', 'when Acme pays', 'invoice due date']
					});
					expect(byTitle.get('Warehouse closed')).toMatchObject({ status: 'obsolete' });
					expect(byTitle.get('Acme')).toMatchObject({ status: 'current' });
					expect(byTitle.get('Back order rule')).toMatchObject({
						status: 'superseded',
						superseded_by: byTitle.get('Backorder')?.id
					});
					expect(byTitle.get('Backorder')).toMatchObject({
						text: 'An order line with no stock yet; ship it once stock arrives.',
						embedded: false
					});
					expect(yield* runs('fuselage.embed')).toBe(1);
					// a lookup puts current notes first and marks the rest; a chat is told only current notes
					arm([]);
					const found = yield* look(me.id, { search: 'Acme payment terms' });
					expect(found.notes.map((n) => [n.title, n.status])).toEqual([
						['Acme terms', 'current'],
						['Acme', 'current'],
						['Acme payment terms', 'superseded']
					]);
					const told = required(memoryText(yield* listMemory(t.db, me.id)));
					expect(told).toContain('Acme terms');
					expect(told).not.toContain('Acme payment terms');
					expect(told).not.toContain('Warehouse closed');
					// the switch shows the last pass; its decisions are in the audit trail as the run's
					expect(
						Schema.decodeUnknownSync(MemoryUpkeep)(yield* call(admin, 'sys_memory.upkeep', {}))
					).toMatchObject({
						on: true,
						last: { reviewed: 7, merged: 1, superseded: 1, obsolete: 1 }
					});
					const audit = Context.get(context, Audit);
					const [pass] = (yield* audit.query({ action: 'sys_memory.upkeep', status: 'committed' }))
						.rows;
					expect(required(pass).actor).toMatchObject({ kind: 'system' });
					// nothing changed since: the next pass reads no note and asks no model
					expect(yield* upkeep).toEqual({ reviewed: 0 });
					expect(script.requests).toHaveLength(0);
					// a retired note restored stays in use: the pass takes it as reviewed
					const retired = required((yield* notes(me)).find((n) => n.title === 'Warehouse closed'));
					yield* call(me, 'sys_memory.restore', { id: retired.id, revision: retired.revision });
					expect(yield* upkeep).toEqual({ reviewed: 0 });
					expect((yield* notes(me)).find((n) => n.title === 'Warehouse closed')).toMatchObject({
						status: 'current'
					});
				})
		);

		it.effect(
			'bounds a pass to its notes and their text, continues with the rest, and stops when turned off',
			() =>
				Effect.gen(function* () {
					const { user, call, runs, unqueue, upkeep } = yield* setup;
					arm([]);
					const admin = yield* user('bounded-admin', true);
					for (let n = 1; n <= 25; n++)
						yield* call(admin, 'sys_memory.save', {
							scope: 'workspace',
							title: `Term ${n}`,
							text: 'x'.repeat(1_900)
						});
					yield* unqueue;
					arm([deciding(() => [])]);
					expect(yield* upkeep).toMatchObject({ continued: true });
					const [request] = script.requests;
					const shown = String(required(request).messages[0]?.content);
					expect(shown.length).toBeLessThan(LIMITS.memory.upkeep.chars + 10_000);
					expect(shown.match(/"review":true/g)?.length).toBeLessThanOrEqual(
						LIMITS.memory.upkeep.notes
					);
					expect(yield* runs('fuselage.memory')).toBe(1);
					expect(
						Schema.decodeUnknownSync(MemoryUpkeep)(
							yield* call(admin, 'sys_memory.set_upkeep', { on: false })
						)
					).toMatchObject({ on: false });
					arm([]);
					expect(yield* upkeep).toEqual({ off: true });
					expect(script.requests).toHaveLength(0);
					// off, a change queues no pass
					yield* unqueue;
					yield* call(admin, 'sys_memory.save', {
						scope: 'workspace',
						title: 'Term 26',
						text: 'y'
					});
					expect([yield* runs('fuselage.embed'), yield* runs('fuselage.memory')]).toEqual([1, 0]);
				})
		);
	});

	describe('Norbius', () => {
		it.effect('looks a note up by meaning and dates from a chat', () =>
			Effect.gen(function* () {
				const { context, user, call, embed } = yield* setup;
				arm([]);
				const me = yield* user('chat');
				yield* call(me, 'sys_memory.save', {
					scope: 'personal',
					title: 'Harbour Foods',
					text: 'Invoices are settled net 30.'
				});
				yield* embed;
				const agent = Context.get(context, Agents);
				const today = new Date().toISOString().slice(0, 10);
				arm([
					remember({ search: 'when must that grocer pay?', created: { from: today } }),
					say('Done.')
				]);
				const conversation = yield* agent.start({ owner: me.id });
				yield* agent.post({
					conversation,
					as: { member: me.id },
					text: 'When does the grocer pay?'
				});
				yield* agent.drain(conversation);
				const result = JSON.stringify(
					script.requests.at(-1)?.messages.filter((m) => m.role === 'tool')
				);
				expect(result).toContain('Harbour Foods');
				expect(result).toContain('Invoices are settled net 30.');
			})
		);
	});
});
