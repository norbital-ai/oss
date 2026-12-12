---
name: authoring-test-suites
description: Choose, write and review Fuselage tests that fail for a named production defect.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

# Authoring test suites

A test fails for a named production defect. Choose the smallest level that can observe the behaviour and assert its result. Define the invariant separately from the code under test. For example, create two fictional rows, hold their edit for approval and reject it. Both original values must return. Generate repeated keys, boundary sizes and operation order. Compare each step against a simple map, record the seed and keep a minimal counterexample.

Use a fresh TestWorkspace layer with invented grants and data. Supply scripted providers and a test clock. When available, `yield* t.fail_next_read(['items'], 'unavailable')` targets one model read. Check that a failed read produces no false finding and that a retry produces exactly one result. Exercise permission refusal and cancellation. Keep real accounts, external databases, live models and other templates outside the suite.

## Protocol

1. Name the mechanism and the edit that would break it.
2. Pick the boundary: `references/coverage-rules.md`.
3. Discover the kit: `keyof typeof import('@norbital-ai/fuselage-cli/test')`, then its types through `workspace_lang`. Do not read `node_modules` or copy a remembered harness.
4. Use small synthetic fixtures from the template's `seed/test/` or inline rows.
5. Include one valid operation and one relevant refusal; assert persisted state, and that a refusal left data unchanged.
6. Run through `workspace_test` (in Foundry) or `fuselage test`. Trust the exit code and the tested source.
7. Fix a failure's cause; never raise a timeout or weaken an assertion to reach green.

## Routing

| Task | Reference |
| --- | --- |
| What is and is not a test, boundaries, assertions, probes, deletion | `references/coverage-rules.md` |
| Kit, seed pack, syncs, envoys, inference, runners, clocks, migrations | `references/runners-and-harnesses.md` |
| Ports, layers, doubles, module seams, environment | `references/dependency-injection.md` |
| Reviewing an existing suite for false confidence | `references/false-confidence.md` |

## Limits

- One mechanism, once, in the package owning it. Templates do not retest Fuselage; Fuselage does not retest ui.
- A file costs about 2 s CPU; the realm about 60 s. A slow file is cut, never given a timeout.
- No sleeps, spawns, builds or network beyond loopback in a test.
- Probes are uncommitted scratch, deleted when done.
