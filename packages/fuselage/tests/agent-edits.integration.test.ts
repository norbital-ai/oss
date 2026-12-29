// A held write as its person corrects it in the record's form: the rows they leave are the rows that run, nothing but
// the held call's own single create or update can be replaced, and the model is told what ran in place of its own.
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema, Stream } from 'effect';
import { Port, type AiEvent, type AiRequest, type AiResponse } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import { transcriptRow } from '../src/engine/agent/transcript-row.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import { ActEdits } from '../src/protocol/schema.ts';
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import { required } from './support/required.ts';

const columns = { quotes: ['title', 'amount', 'paper'] };
const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } },
	models: {
		quotes: {
			description: 'A quote',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				amount: { kind: 'int', optional: true },
				paper: { kind: 'file', accept: ['application/pdf'], max: '1MiB', optional: true }
			}
		}
	},
	relationships: {},
	exposures: {
		quotes: {
			queries: { default: { quotes: { fields: 'all' } } },
			create: { columns },
			update: { columns },
			delete: {}
		}
	},
	policies: {},
	agent: { internal: 'Staff brief.', external: 'Customer brief.', skills: {} },
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {}
};
const answer = (content: string, tool_calls: AiResponse['tool_calls'] = []): AiResponse => ({
	content,
	tool_calls,
	finish: tool_calls.length > 0 ? 'tool' : 'stop',
	usage: { input: 10, output: 5 }
});
/** A script writing `input`, rows by callable, as one write or one transaction. */
const acts = (input: Readonly<Record<string, Json>>): AiResponse => {
	const writes = Object.entries(input).map(([callable, rows]) => {
		const [model, verb] = callable.split('.');
		return `ctx.${verb}.${model}(${JSON.stringify(rows)})`;
	});
	const code = writes.length === 1 ? writes[0] : `ctx.transaction([${writes.join(', ')}])`;
	return answer('', [
		{ id: randomUUID(), name: 'run_js', input: { code: `return await ${code};` } }
	]);
};
const Quote = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	amount: Schema.NullOr(Schema.Number),
	revision: Schema.Number,
	paper: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String }))
});

/** A member in the app whose agent answers `replies`; `propose` posts and runs the turn to its card. */
const setup = (replies: readonly AiResponse[]) =>
	Effect.gen(function* () {
		const queue = [...replies],
			requests: AiRequest[] = [];
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				now: new Date().toISOString(),
				ports: Layer.succeed(Ai, {
					ask: respond_system_1,
					maxChoices: undefined,
					models: ['default'],
					deciders: Effect.succeed({ models: [], default: '' }),
					catalog: Port.unavailable('ai.catalog'),
					embed: () => Port.unavailable('ai.embed'),
					infer: (request) =>
						Stream.unwrap(
							Effect.sync(() => {
								requests.push(request);
								return Stream.fromIterable<AiEvent>([
									{ _tag: 'Response', response: queue.shift() ?? answer('Done.') }
								]);
							})
						)
				})
			})
		);
		const { db } = Context.get(context, TestWorkspace),
			agent = Context.get(context, Agents),
			member = randomUUID();
		yield* db.write({
			text: "INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1, 'ann@x.test', 'Ann', true, 'staff')",
			params: [member]
		});
		const by = required(yield* new Authorities(manifest, 'test').member(db, 'bootstrap', member));
		const conversation = yield* agent.start({ owner: member });
		const waiting = Effect.map(agent.transcript(conversation), (rows) =>
			rows.find((row) => row.state === 'confirm')
		);
		return {
			db,
			agent,
			by,
			member,
			requests,
			waiting,
			quotes: db.rows(Quote, {
				text: 'SELECT id, title, amount, revision, paper FROM quotes ORDER BY title',
				params: []
			}),
			propose: Effect.gen(function* () {
				yield* agent.post({ conversation, as: { member }, text: 'Please' });
				yield* agent.drain(conversation);
				return required(yield* waiting);
			}),
			/** A row of the transcript as the panel shows it. */
			shown: (id: string) =>
				Effect.map(agent.transcript(conversation), (rows) =>
					required(transcriptRow(required(rows.find((row) => row.id === id)), true, false))
				),
			/** What the model was last told a tool answered. */
			told: () =>
				JSON.stringify(
					required(requests.at(-1)?.messages.findLast((message) => message.role === 'tool')).content
				)
		};
	});

it.live(
	'a single create and a single update hold, and approved unchanged they run as written',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const id = randomUUID();
				const { db, agent, by, propose, quotes, told } = yield* setup([
					acts({ 'quotes.create': [{ title: 'New', amount: 1 }] }),
					answer('Created.'),
					acts({ 'quotes.update': [{ target: { id, revision: 1 }, set: { title: 'Old two' } }] }),
					answer('Updated.')
				]);
				yield* db.write({
					text: "INSERT INTO quotes (id, title) VALUES ($1, 'Old')",
					params: [id]
				});
				const create = yield* propose;
				expect(yield* quotes).toMatchObject([{ title: 'Old' }]);
				expect((yield* agent.confirm(create.id, true, by)).reply?.text).toBe('Created.');
				expect(told()).not.toContain('differ from yours');
				const update = yield* propose;
				expect(yield* quotes).toMatchObject([{ title: 'New', amount: 1 }, { title: 'Old' }]);
				// the same rows sent back are no edit
				yield* agent.confirm(update.id, true, by, {
					edits: { 'quotes.update': [{ target: { id, revision: 1 }, set: { title: 'Old two' } }] }
				});
				expect(yield* quotes).toMatchObject([{ title: 'New' }, { title: 'Old two', revision: 2 }]);
				expect(told()).not.toContain('differ from yours');
			})
		)
);

it.live(
	'an edit runs in place of the proposal, the model reads what ran, and the card keeps it',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const id = randomUUID();
				const { db, agent, by, propose, quotes, shown, told } = yield* setup([
					acts({ 'quotes.create': [{ title: 'Desk', amount: 10 }] }),
					answer('Created.'),
					acts({ 'quotes.update': [{ target: { id, revision: 1 }, set: { title: 'Chair two' } }] }),
					answer('Updated.')
				]);
				yield* db.write({
					text: "INSERT INTO quotes (id, title) VALUES ($1, 'Chair')",
					params: [id]
				});
				const create = yield* propose;
				yield* agent.confirm(create.id, true, by, {
					edits: { 'quotes.create': [{ title: 'Standing desk', amount: null }] }
				});
				expect(yield* quotes).toMatchObject([
					{ title: 'Chair' },
					{ title: 'Standing desk', amount: null }
				]);
				expect(told()).toContain('differ from yours');
				expect(told()).toContain('Standing desk');
				expect((yield* shown(create.id)).call?.input).toEqual({
					acts: { 'quotes.create': [{ title: 'Standing desk', amount: null }] }
				});
				const update = yield* propose;
				// the record moved on after the proposal: the edit carries the revision its form loaded
				yield* db.write({
					text: 'UPDATE quotes SET amount = 5, revision = 2 WHERE id = $1',
					params: [id]
				});
				yield* agent.confirm(update.id, true, by, {
					edits: { 'quotes.update': [{ target: { id, revision: 2 }, set: { title: 'Armchair' } }] }
				});
				expect(yield* quotes).toMatchObject([
					{ title: 'Armchair', amount: 5, revision: 3 },
					{ title: 'Standing desk' }
				]);
				expect(told()).toContain('Armchair');
			})
		)
);

it.live('an edit replaces only the one row the held call writes itself', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const id = randomUUID();
			const { db, agent, by, propose, quotes, waiting } = yield* setup([
				acts({
					'quotes.create': [{ title: 'A' }, { title: 'B' }],
					'quotes.update': [{ target: { id, revision: 1 }, set: { title: 'C' } }]
				})
			]);
			yield* db.write({ text: "INSERT INTO quotes (id, title) VALUES ($1, 'Old')", params: [id] });
			const held = yield* propose;
			const row = { target: { id, revision: 1 }, set: { title: 'D' } };
			for (const edits of [
				// a batch is approved as written
				{ 'quotes.create': [{ title: 'Z' }] },
				// a callable the call does not hold
				{ 'quotes.delete': [{ target: { id, revision: 1 } }] },
				{ 'sys_user.update': [{ target: { id: by.key }, set: { admin: true } }] },
				// another record, and a row that is no update
				{ 'quotes.update': [{ ...row, target: { id: randomUUID(), revision: 1 } }] },
				{ 'quotes.update': [{ title: 'D' }] },
				// one good edit beside a bad one
				{ 'quotes.update': [row], 'quotes.create': [{ title: 'Z' }] }
			] satisfies readonly ActEdits[])
				expect(yield* agent.confirm(held.id, true, by, { edits }).pipe(Effect.flip)).toMatchObject({
					_tag: 'AgentRefusal'
				});
			// the wire takes exactly one row a callable
			const decode = Schema.decodeUnknownOption(ActEdits);
			for (const edits of [{}, { 'quotes.update': [] }, { 'quotes.update': [row, row] }])
				expect(decode(edits)._tag).toBe('None');
			// nothing ran, and the card still waits
			expect(yield* quotes).toMatchObject([{ title: 'Old', revision: 1 }]);
			expect((yield* waiting)?.id).toBe(held.id);
			yield* agent.confirm(held.id, true, by, { edits: { 'quotes.update': [row] } });
			expect((yield* quotes).map(({ title }) => title)).toEqual(['A', 'B', 'D']);
		})
	)
);

it.live('"Allow similar" with an edit lets the next such write run without a card', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { agent, by, propose, quotes, waiting } = yield* setup([
				acts({ 'quotes.create': [{ title: 'One' }] }),
				acts({ 'quotes.create': [{ title: 'Two' }] }),
				answer('Both created.')
			]);
			const held = yield* propose;
			const { reply } = yield* agent.confirm(held.id, true, by, {
				session: true,
				edits: { 'quotes.create': [{ title: 'First' }] }
			});
			expect(reply?.text).toBe('Both created.');
			expect(yield* waiting).toBeUndefined();
			expect((yield* quotes).map(({ title }) => title)).toEqual(['First', 'Two']);
		})
	)
);

it.live('an edit may file what the person uploaded in the form, and no file of someone else', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { db, agent, by, member, propose, quotes } = yield* setup([
				acts({ 'quotes.create': [{ title: 'Signed' }] }),
				answer('Created.'),
				acts({ 'quotes.create': [{ title: 'Taken' }] }),
				answer('Refused.')
			]);
			const upload = (owner: string | null) =>
				Effect.gen(function* () {
					const file = { id: randomUUID(), name: 'signed.pdf', mime: 'application/pdf', size: 4 };
					yield* db.write({
						text: `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_by, created_at)
							VALUES ($1, $2, $3, $4, $1, $5, 'quotes.paper', $6, now())`,
						params: [file.id, file.name, file.mime, file.size, 'a'.repeat(64), owner]
					});
					return file;
				});
			const paper = yield* upload(member);
			yield* agent.confirm((yield* propose).id, true, by, {
				edits: { 'quotes.create': [{ title: 'Signed', paper }] }
			});
			expect(yield* quotes).toMatchObject([{ title: 'Signed', paper: { id: paper.id } }]);
			const missing = { ...paper, id: randomUUID() };
			yield* agent.confirm((yield* propose).id, true, by, {
				edits: { 'quotes.create': [{ title: 'Taken', paper: missing }] }
			});
			expect((yield* quotes).map(({ title }) => title)).toEqual(['Signed']);
		})
	)
);
