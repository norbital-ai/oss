// What a file sync's run answers the person who started it: an import's counts and findings, an export's rows.
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Files } from '../src/engine/ports.ts';
import { RunHandlers } from '../src/engine/services.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { manifest as base } from './write-fixture.ts';

const alice = '0199a000-0000-7000-8000-000000000001';
const manifest: EngineManifest = {
	...base,
	messages: {
		'notes.blank': 'A note is required.',
		'notes.long': 'Keep it under {max} letters.',
		'models.notes.syncs.clocked.schema.fields.clock_in': 'Clock in'
	},
	models: {
		// no `key`: an import creates every row
		notes: { description: 'Notes', record_label: 'record.note', fields: { note: { kind: 'text' } } }
	},
	relationships: {},
	exposures: {
		notes: {
			queries: { default: { notes: { fields: 'all' } } },
			create: { columns: { notes: ['note'] } },
			syncs: {
				plain: { with: 'file', parser: ['csv'] },
				checked: { with: 'file', parser: ['csv'], read: true },
				refusing: { with: 'file', parser: ['csv'], read: true },
				clocked: { with: 'file', parser: ['csv'], schema: { clock_in: { kind: 'time' } } },
				streamed: { with: 'file', parser: ['csv'], write: true }
			}
		}
	}
};
const guest = `export default {
	model: {
		notes: {
			bodies: {
				syncs: {
					checked: {
						read: function* ({ records }) {
							return {
								rows: [],
								findings: [
									{ at: records[0].$at, field: 'note', message: 'notes.blank', severity: 'refuse' },
									{ at: records[1].$at, message: { key: 'notes.long', values: { max: 5 } }, severity: 'refuse' },
									{ at: 0, message: 'Said as it is.', severity: 'warn' }
								]
							};
						}
					},
					refusing: {
						read: function* ({ records }, ctx) {
							return yield* ctx.refuse('notes.long', { row: 1, field: 'note', values: { max: 5 } });
						}
					},
					streamed: {
						write: function* ({ emit }, ctx) {
							const notes = yield* ctx.query.notes({ name: 'default' });
							yield* emit(notes.rows.map((row) => ({ note: row.note.toUpperCase() })));
						}
					}
				}
			}
		}
	}
};`;
const starter = {
	actor: {
		kind: 'member' as const,
		id: alice,
		email: null,
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		admin: true,
		party: null
	},
	policies: [],
	admin: true
};

const workspace = Effect.gen(function* () {
	const context = yield* Layer.build(
		TestWorkspace.layer({ manifest, guest: yield* program(guest) })
	);
	const t = Context.get(context, TestWorkspace),
		registry = Context.get(context, RunHandlers),
		files = Context.get(context, Files);
	yield* t.db.write({
		text: "INSERT INTO sys_user(id,name,kind,admin) VALUES ($1,'Alice','staff',true)",
		params: [alice]
	});
	const ran = Effect.fnUntraced(function* (sync: string, input: Json) {
		const handler = yield* registry.handler(`notes.sync.${sync}`);
		if (Option.isNone(handler)) throw new Error('Missing file sync');
		return yield* handler.value(input, { id: randomUUID(), starter });
	});
	const imported = Effect.fnUntraced(function* (sync: string, csv: string) {
		const bytes = new TextEncoder().encode(csv),
			id = randomUUID();
		const blob = yield* files.put(bytes, { name: 'rows.csv', mime: 'text/csv' });
		yield* t.db.write({
			text: `INSERT INTO sys_file(id,name,mime,size,key,sha256,field,created_by,created_at)
				VALUES ($1,'rows.csv','text/csv',$2,$3,$4,$5,$6,now())`,
			params: [id, bytes.byteLength, blob.key, blob.sha256, `notes.$import.${sync}`, alice]
		});
		return yield* ran(sync, { mode: 'import', file: id });
	});
	return { t, files, ran, imported };
});

it.live('an import into a model without a key counts the rows it created', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, imported } = yield* workspace;
			expect(yield* imported('plain', 'note\nfirst\nsecond\n')).toEqual({
				applied: true,
				created: 2,
				updated: 0,
				deleted: 0,
				findings: []
			});
			expect(
				yield* t.db.value(Schema.Number, { text: 'SELECT count(*)::int FROM notes', params: [] })
			).toBe(2);
		})
	)
);

it.live(
	"a finding's message is a message key, msg(key, values) or plain text: its base text, and its key for each reader's language",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { imported } = yield* workspace;
				expect(yield* imported('checked', 'note\nfirst\nsecond\n')).toEqual({
					applied: false,
					findings: [
						{
							at: 2,
							field: 'note',
							message: 'A note is required.',
							i18n: { key: 'notes.blank' },
							severity: 'refuse'
						},
						{
							at: 3,
							message: 'Keep it under 5 letters.',
							i18n: { key: 'notes.long', values: { max: 5 } },
							severity: 'refuse'
						},
						{ at: 0, message: 'Said as it is.', severity: 'warn' }
					]
				});
			})
		)
);

it.live("a read's ctx.refuse(key, { row, field }) refuses the file at that record and column", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { imported } = yield* workspace;
			expect(yield* imported('refusing', 'note\nfirst\nsecond\n')).toEqual({
				applied: false,
				findings: [
					{
						at: 3,
						field: 'note',
						message: 'Keep it under 5 letters.',
						i18n: { key: 'notes.long', values: { max: 5 } },
						severity: 'refuse'
					}
				]
			});
		})
	)
);

it.live(
	"a finding names its column, not its caption in one language: each reader's page captions it",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { imported } = yield* workspace;
				// the sheet is read by its caption; what the file lacks and what a cell fails are found at the column's name
				expect(yield* imported('clocked', 'note\nfirst\n')).toMatchObject({
					applied: false,
					findings: [{ at: 1, field: 'clock_in' }]
				});
				expect(yield* imported('clocked', 'Clock in\nlater\n')).toMatchObject({
					applied: false,
					findings: [{ at: 2, field: 'clock_in' }]
				});
			})
		)
);

it.live('an export whose write streams with emit and returns nothing writes the emitted rows', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, files, ran } = yield* workspace;
			yield* t.db.write({
				text: "INSERT INTO notes(id,note) VALUES ($1::uuid,'first')",
				params: [randomUUID()]
			});
			const { file } = yield* Schema.decodeUnknownEffect(
				Schema.Struct({ file: Schema.Struct({ id: Schema.String }) })
			)(yield* ran('streamed', { mode: 'export', to: 'csv' }));
			const key = yield* t.db.value(Schema.String, {
				text: 'SELECT key FROM sys_file WHERE id = $1',
				params: [file.id]
			});
			expect(
				new TextDecoder()
					.decode(yield* files.get(key, 1_000_000))
					.trim()
					.split(/\r?\n/)
			).toEqual(['note', 'FIRST']);
		})
	)
);
