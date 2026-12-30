// A `mode: 'call'` automation's answer to whoever called it.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Result } from 'effect';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Automations } from '../src/engine/services.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			items: {
				description: 'Item',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			items: {
				queries: { default: { items: { fields: 'all' } } },
				create: { columns: { items: ['title'] } }
			}
		},
		integrations: {},
		policies: {
			filer: {
				audience: 'member',
				description: 'Files items',
				grants: { items: { queries: { default: {} }, create: { columns: { items: ['title'] } } } }
			}
		},
		automations: {
			file: {
				mode: 'call',
				description: 'File an item once',
				input: { title: { kind: 'text' } },
				output: { kind: 'text' },
				policies: ['filer']
			}
		},
		custom_fields: {},
		agent: { skills: {} },
		apps: {}
	})
);

it.live(
	'of two calls at once that read the same rows, one writes and the other hears that they changed',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const guest = yield* program(`export default {
	automation: { file: { body: function* (input, ctx) {
		const items = yield* ctx.query.items({ name: 'default', where: { title: { eq: input.title } }, });
		if (items.rows.length > 0) return yield* ctx.refuse('taken');
		yield* ctx.create.items([{ title: input.title }]);
		return 'filed';
	} } }
};`);
				const context = yield* Layer.build(TestWorkspace.layer({ manifest, guest }));
				const t = Context.get(context, TestWorkspace);
				const { authority } = yield* t.as(t.admin);
				const now = t.clock.now();
				const call = Context.get(context, Automations).call({
					automation: 'file',
					input: { title: 'Lock' },
					authority,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				});
				const answers = yield* Effect.all([call, call], { concurrency: 'unbounded' });
				expect(answers.map(({ kind }) => kind).sort()).toEqual(['committed', 'conflict']);
				expect(yield* call).toMatchObject({ kind: 'refused', message: 'taken' });
			})
		)
);
