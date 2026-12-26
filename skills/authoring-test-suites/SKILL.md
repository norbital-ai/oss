---
name: authoring-test-suites
agent: true
authoring: true
description: Test a workspace rule with reproducible inputs, a failure that proves sensitivity and independent checks of the result.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

# Authoring test suites

Test observable behavior, not implementation: persisted rows, return values, typed refusals and external effects. Pick the smallest real boundary that can disprove the rule, using an independent oracle such as a conservation law, state machine or round trip. A missing string, retired API, snapshot, copied expectation or green build proves nothing.

Use synthetic records and grants inside the template, a test clock and scripted providers. Keep network traffic to loopback and never read external workspaces or external seed banks.

## Protocol

1. Name a plausible fault and the observable failure that exposes it. Choose the boundary in `references/coverage-rules.md`.
2. Copy the kit's shapes from `starters/test.md` and `test.md` of `fuselage-contract`. Ask `workspace_lang` only for members they leave out.
3. Prove pure domain kernels with seeded `@effect/vitest` `it.prop` invariants (conservation, idempotence, convergence on edit, delete, backdate and retry) over `Schema` or `Arbitrary` inputs, with a fixed `seed` and shrinking to the shortest failure.
4. Check persisted outcomes independently through the public boundary. Pair every refusal (`refusal(...)`) with an admitted action through the same route. Change scope before and during a write, then read as each affected actor. Replay an interrupted effect and assert the final count.
5. Verify every migration `-- step data:` backfill on populated pre-migration rows (valid and edge rows), asserting both the post-migration check and resulting data.
6. Prove sensitivity: run unchanged tests against the original defect or one reversible fault in isolated source and require the predicted assertion to fail. Strengthen weak tests, restore the source and rerun with `workspace_test` or `fuselage test`. Report the failing case and passing revision, or mark sensitivity unverified.

## Breadth and cost

1. Put breadth in pure functions tested with seeded `it.prop` (or `it.effect.prop`), not random write sequences through the engine.
2. Use `TestWorkspace` to prove wiring: admitted and refused writes, triggers, deadlines and zero failed background runs (`t.run_due()` succeeds without `RunsFailed`).
3. Boot one shared `TestWorkspace` per DB test file. Cases share it sequentially and filter to their own rows; boot a second workspace only when isolation requires it.
4. Jump the clock to each deadline (`t.clock.set` or `advance`, then `t.run_due()`). Never step day by day through weeks or months.
5. Budget about 2 s of CPU per file (`bun run test` prints it). Move breadth into property tests or drop duplicate cases; never raise a timeout.

## Routing

| Task | Reference |
| --- | --- |
| What is and is not a test, boundaries, assertions, probes, deletion | `references/coverage-rules.md` |
| Kit, seed pack, syncs, envoys, inference, runners, clocks, migrations | `references/runners-and-harnesses.md` |
| Ports, layers, doubles, module seams, environment | `references/dependency-injection.md` |
| Reviewing an existing suite for false confidence | `references/false-confidence.md` |

## Limits

- One mechanism, once, in the package owning it. Templates do not retest Fuselage; Fuselage does not retest ui.
- Keep generators bounded by the suite's CPU and memory budget. Prefer shrinking to adding fixtures.
- No sleeps, spawns, builds or network beyond loopback in a test.
- Probes are uncommitted scratch, deleted when done.
