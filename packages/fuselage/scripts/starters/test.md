Type-check one case with `workspace_diagnose {}` before expanding `tests/<name>.test.ts`. Run `workspace_test` separately.
- `caller.act(...)` answers `{ kind: 'committed', records: [{ model, id, revision }] }` (or `{ kind: 'pending_approval', request_id, records }`), its ids typed by model. `committed(answer).of('<model>')` is the written record's `{ id, revision }`, ready as a `target`, and fails the test on any other outcome; `held(answer)` is the request's id; `yield* refusal(effect)` is the `ActRefused` a write fails with. A pending row can project proposed values. Check `$approval.request_id`, decision and final effect.
- `caller.query(...)` answers by its request, as a page's `ctx.query` does: `(yield* caller.query({ <model>: { … } })).<model>.rows`. Never cast, and write no narrowing helper.
- `t.clock.set(instant)` is synchronous. `caller.run('<automation>', input, JobResult)` starts an automation; `yield* t.run_due()` drains queued runs and fails the test when one of them failed.
- Read what the platform keeps (`sys_notification`, `sys_run`) with `t.db.rows(Schema.Struct({ body: Schema.NullOr(Schema.String) }), { text: 'select body from sys_notification', params: [] })`. A notice `to: { policy }` reaches the teams that hold it: name one with `t.member(['<policy>'], { teams: ['<team>'] })` before the run, and `yield* t.settled()` after it.

```ts
import { Effect } from 'effect';
import { JobResult, TestWorkspace, committed, expect, it, refusal } from '@norbital-ai/fuselage-cli/test';

it.layer(TestWorkspace.layer({ root: new URL('..', import.meta.url).pathname }))('<model>', (it) => {
	it.effect('<what it proves>', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const caller = yield* t.as(t.member(['<writer>']));
			const reader = yield* t.as(t.member(['<reader>']));
			const target = committed(
				yield* caller.act({ '<model>.create': [{ <field>: <value> }] })
			).of('<model>');
			const edit = { '<model>.update': [{ target, set: { <field>: <next> } }] };
			const read = Effect.fnUntraced(function* () {
				const answer = yield* caller.query({
					<model>: { where: { id: { eq: target.id } }, fields: ['<field>', 'revision'] }
				});
				return answer.<model>.rows;
			});
			const before = yield* read();
			expect(before).toMatchObject([{ <field>: <value> }]);
			expect((yield* refusal(reader.act(edit))).code).toBe('forbidden');
			expect(yield* read()).toEqual(before);
			committed(yield* caller.act(edit));
			expect(yield* read()).toMatchObject([{ <field>: <next> }]);
			yield* caller.run('<automation>', {}, JobResult);
			yield* t.run_due();
		})
	);
});
```

A file shares one workspace. Query only the record created by the test. Repeat with the same role across different scopes, including a change to the scope itself. Keep the request identical for the allowed and refused callers. Check the precise refusal when available. Omit the job calls when testing only a write.
