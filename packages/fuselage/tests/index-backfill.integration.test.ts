// `fuselage.index`: a pack's rows skip the acts that evaluate pure search vectors; the run a pack load queues fills them.
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Result, Schema } from 'effect';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { read_histories } from '../src/engine/query/history.ts';
import { bindingsAt } from '../src/engine/query/reader.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { required } from './support/required.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			swatches: {
				description: 'A swatch',
				record_label: 'record.title',
				fields: { title: { kind: 'text' }, r: { kind: 'int' } },
				search: {
					text: ['title'],
					indexes: {
						hue: {
							description: 'Hue',
							dim: 3,
							metric: 'l2',
							input: { r: { kind: 'int' } },
							candidates: 1
						}
					}
				}
			}
		},
		relationships: {},
		exposures: { swatches: { queries: { default: { swatches: { fields: 'all' } } } } },
		integrations: {},
		policies: {},
		automations: {},

		custom_fields: {},
		agent: { skills: {} },
		apps: {}
	})
);
const guest = program(`export default { model: { swatches: { bodies: { indexes: { hue: {
	vector: (row) => [row.r, 0, 0],
	probe: (q) => ({ vector: [q.r, 0, 0] }),
} } } } } };`);
const rows = [
	{ id: '01900000-0000-7000-8000-000000000001', title: 'red', r: 200 },
	{ id: '01900000-0000-7000-8000-000000000002', title: 'dark', r: 20 }
];
const workspace = Layer.unwrap(
	Effect.map(guest, (guest) =>
		TestWorkspace.layer({
			manifest,
			guest,
			pack: {
				dir: '',
				rows: { swatches: rows },
				meta: { format: 1, name: 'test', hash: '', start: [], assets: [], rows: { swatches: 2 } }
			}
		})
	)
);

layer(workspace, { excludeTestServices: true })('fuselage.index', (it) => {
	it.effect('fills the pure index vectors of a pack’s rows, so a search finds them', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const missing = yield* t.db.rows(Schema.Struct({ n: Schema.Number }), {
				text: `SELECT count(*)::int AS n FROM swatches WHERE "$idx_hue" IS NULL`,
				params: []
			});
			expect(missing).toEqual([{ n: 2 }]);
			yield* t.run_due();
			const found = (r: number) =>
				t.as(t.admin).pipe(
					Effect.flatMap((admin) =>
						admin.wire_query({ swatches: { search: { hue: { r } }, limit: 1, fields: ['title'] } })
					),
					Effect.flatMap(
						Schema.decodeUnknownEffect(
							Schema.Struct({
								swatches: Schema.Struct({
									rows: Schema.Array(Schema.Struct({ title: Schema.String }))
								})
							})
						)
					),
					Effect.map(({ swatches }) => swatches.rows.map((row) => row.title))
				);
			expect(yield* found(200)).toEqual(['red']);
			expect(yield* found(21)).toEqual(['dark']);
			// the vector an index keeps is no value of the record: its history reads without it
			yield* t.db.write({
				text: "UPDATE swatches SET title = 'dim', r = 30 WHERE title = 'dark'",
				params: []
			});
			const [stored] = yield* t.db.rows(
				Schema.Struct({ id: Schema.String, revision: Schema.Number }),
				{ text: "SELECT id, revision FROM swatches WHERE title = 'dim'", params: [] }
			);
			const { id, revision } = required(stored);
			const [read] = yield* read_histories(
				t.db,
				manifest,
				{ model: 'swatches', full: true, records: [{ id, at: { _tag: 'Revision', revision } }] },
				{ as: 'workspace' },
				bindingsAt(0, 'UTC')
			);
			expect(read).toMatchObject({ title: 'dim', r: 30 });
		})
	);
});
