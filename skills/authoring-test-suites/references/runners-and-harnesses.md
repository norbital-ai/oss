# Runners and harnesses

Kit: `@norbital-ai/fuselage-cli/test`; engine types: `@norbital-ai/fuselage/engine`.

## Runners & time

- Realm root: `bun run test [paths…]`; inside a template: `fuselage test` (a long suite in parts: `--list` prints its files as JSON, named files run alone, `--results=<file>` keeps one JSON line per finished file); UI controls: `oss/packages/ui` happy-dom; Chromium tests: `oss/packages/fuselage` browser mode. Never add `.svelte` mounts, browser launchers or custom pools to templates (native-memory suites use `pool: 'forks'`).
- `it.effect` uses `TestClock` (`TestClock.adjust`); `it.live` only for real loopback signals.

## `TestWorkspace.layer({ root })`

- Compiles real source with PGlite, fake facilities, clock and `node:vm` guest runner. `const t = yield* TestWorkspace`: holders `t.admin`, `t.member(policies, { teams?, email? })` (each team id gets a `sys_team` row; its caller is scoped to those teams and every team under them, as a sign-in is), and `yield* t.sign_in(address)` → `yield* t.as(holder)`; public visitors use `yield* t.visitor(app)` directly (returns a `Caller`).
- Caller methods: `query.<model>({ name, where?, limit?, omit?, aggregate? })` (answers as a page's `ctx.query`), `history(model, id)`, `create|update|delete|import.<model>([...])` and `transaction([...])` (`committed`/`pending_approval` with `records` typed by model, refusal fails `ActRefused`), `upload('<model>.<field>', { name, mime, bytes })`, `approvals.decide(id, { decision, reason?, revision? })`, `run(name, input, decoder)` (`JobResult` for jobs; output schema for calls), `sync_control(model, sync, input)`.
- Helpers: `committed(answer)` (fails the test unless it committed; `.of('<model>')` is that record's `{ id, revision }`), `held(answer)` (the approval request's id), `yield* refusal(effect)` (the `ActRefused` it fails with) and `yield* t.target('<model>', id)` (the row's `{ id, revision }` now, for a `target`). `runAutomation(t, caller.run(name, input, JobResult))` and `settledRun(t, id)` drain due work and assert terminal run state. Controls: `t.clock.set`/`advance`, `t.run_due()` (fails with `RunsFailed` when a run it drove failed; a test that expects one reads `(yield* Effect.flip(t.run_due())).runs`), `t.settled()`, `t.db.rows`, `t.fakes` (`sent`, `files.blobs`, `ai`, `links`), `t.stored_query`, `t.body_acts(holder)`. Decode a `run` output or a `t.db` row with `Schema.decodeUnknownEffect` (or `Schema.toType(input_schema(...))` for revived decimals/dates; never cast).
- Tests in one file share a workspace sequentially — filter to rows created in each case and advance clock past prior cron slots. `seed/test/` loads automatically once per source hash (`seed: 'none'` or inline overrides).

## Syncs, envoys, AI & migrations

- Runtime accounts: create/seed unpaired `sys_integration`. Inbound: `t.receive(inst, msg)`, `t.event(inst, evt)`. Pairing: `TestWorkspace.layer({ providers: [fake] })` + `t.integrations.pair`/`may`, `t.syncs.test(inst)`.
- Syncs: `t.syncs.read('<m>.sync.<s>', { instance })` (script `t.fakes.links.answer`/`.page`), `t.syncs.write(...)` (commits rows directly through callbacks), `t.syncs.deliver()` (drains outbox → `t.fakes.links.sent`; inspect `$sync['<s>']`). File syncs: `upload('<m>.$import.<s>', file)` + `sync_control` + `t.run_due()`.
- AI/docs: `fakes: { ai: { cassette } }` (assert every class in `t.fakes.ai.remaining()` is `0`, e.g. `Object.values(t.fakes.ai!.remaining()).every((n) => n === 0)`); supply `Convert` layer via `ports`.
- AI is never run in a test: a test proves the mechanism around a model (what it is asked, what its answer does) with cassette answers; what a model actually answers is a hand probe (`LIVE_PROBES.md`). An automation that calls a model on a schedule goes in `crons_off` everywhere but the tests about it, which start it by hand.
- Migrations: test data steps on both valid and ambiguous rows so `-- check:` fires without writing a receipt; verify idempotency and exact totals. Stored queries: test matching/non-matching rows across >1 page and distinct policy holders.
