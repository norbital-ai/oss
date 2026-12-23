Type-check one case with `workspace_diagnose {}` before expanding `tests/<name>.test.ts`. Run `workspace_test` separately.
- `caller.act(...)` returns `{ kind: 'committed', records: [{ model, id, revision }] }` (or `{ kind: 'pending_approval', request_id, records }`). A pending row can project proposed values. Check `$approval.request_id`, decision and final effect.
- Brand a record id for `ref` fields or `target` with `Schema.decodeUnknownSync(id_of('<model>'))(record.id)` from `@norbital-ai/fuselage`.
- `caller.query(...)` returns `Record<string, QueryPage | AggregateResult>`; narrow each root inline with `page !== undefined && 'rows' in page ? page.rows : []` (never cast or write an unnarrowed `rowsOf` helper).
- `t.clock.set(instant)` is synchronous. `caller.run('<automation>', input, JobResult)` starts an automation; call `yield* t.run_due()` to drain queued runs.
- Read what the platform keeps (`sys_notification`, `sys_run`) with `t.db.rows(Schema.Struct({ body: Schema.NullOr(Schema.String) }), { text: 'select body from sys_notification', params: [] })`. A notice `to: { policy }` reaches the teams that hold it: name one with `t.member(['<policy>'], { teams: ['<team>'] })` before the run, and `yield* t.settled()` after it.

```ts
import { Effect, Schema } from 'effect';
import { id_of } from '@norbital-ai/fuselage';
import { JobResult, TestWorkspace, expect, it } from '@norbital-ai/fuselage-cli/test';

it.layer(TestWorkspace.layer({ root: new URL('..', import.meta.url).pathname }))('<model>', (it) => {
	it.effect('<what it proves>', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const caller = yield* t.as(t.member(['<writer>']));
			const reader = yield* t.as(t.member(['<reader>']));
			const res = yield* caller.act({ '<model>.create': [{ <field>: <value> }] });
			if (res.kind !== 'committed') throw new Error(res.kind);
			const created = res.records.find((r) => r.model === '<model>');
			if (created === undefined) throw new Error('Expected created record.');
			const id = Schema.decodeUnknownSync(id_of('<model>'))(created.id);
			const target = { id, revision: created.revision };
			const edit = { '<model>.update': [{ target, set: { <field>: <next> } }] };
			const read = Effect.fnUntraced(function* () {
				const page = (yield* caller.query({
					<model>: { where: { id: { eq: id } }, fields: ['<field>', 'revision'] }
				}))['<model>'];
				if (!page || !('rows' in page)) throw new Error('Expected rows.');
				return page.rows;
			});
			const before = yield* read();
			expect(before).toMatchObject([{ <field>: <value> }]);
			const refused = yield* Effect.flip(reader.act(edit));
			expect(refused._tag).toBe('ActRefused');
			expect(yield* read()).toEqual(before);
			expect((yield* caller.act(edit)).kind).toBe('committed');
			expect(yield* read()).toMatchObject([{ <field>: <next> }]);
			yield* caller.run('<automation>', {}, JobResult);
			yield* t.run_due();
		})
	);
});
```

A file shares one workspace. Query only the record created by the test. Repeat with the same role across different scopes, including a change to the scope itself. Keep the request identical for the allowed and refused callers. Check the precise refusal when available. Omit the job calls when testing only a write.
