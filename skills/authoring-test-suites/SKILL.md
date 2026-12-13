---
name: authoring-test-suites
description: Test a workspace rule with reproducible inputs, a failure that proves sensitivity and independent checks of the result.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

# Authoring test suites

Start from the rule that must hold for a class of inputs. Pick the smallest real boundary that can disprove it. Use a separate oracle such as a conservation law, a state machine or a round trip. A regression example can seed the test. A missing string, retired API, snapshot or green build alone proves no behaviour.

Use synthetic records and grants, a test clock and scripted providers. Restrict network traffic to loopback. Keep the test independent of external workspaces.

## Protocol

1. Name a plausible fault and the observation that would expose it. Choose the boundary in `references/coverage-rules.md`.
2. Discover the kit via `keyof typeof import('@norbital-ai/fuselage-cli/test')` and `workspace_lang`.
3. Fuzz a small reproducible set. Vary one factor across a boundary, then combine two. Keep the seed and shortest failure.
4. Check persisted outcomes independently. Pair an allowed action with refusal through the same route. Change scope before and during a write, then read as each affected actor. Replay an interrupted effect and count it.
5. Run unchanged tests against the original defect or one reversible fault in isolated source. Require the predicted assertion to fail. A setup error, skipped case or passing mutant proves nothing. Strengthen weak tests. Restore the correct source and run the same cases with workspace_test or fuselage test. Report the failing case and passing revision, or mark sensitivity unverified.

## Routing

| Task | Reference |
| --- | --- |
| What is and is not a test, boundaries, assertions, probes, deletion | `references/coverage-rules.md` |
| Kit, seed pack, syncs, envoys, inference, runners, clocks, migrations | `references/runners-and-harnesses.md` |
| Ports, layers, doubles, module seams, environment | `references/dependency-injection.md` |
| Reviewing an existing suite for false confidence | `references/false-confidence.md` |

## Limits

- One mechanism, once, in the package owning it. Templates do not retest Fuselage; Fuselage does not retest ui.
- Keep generators bounded by the suite’s CPU and memory budget. Prefer shrinking to adding fixtures.
- No sleeps, spawns, builds or network beyond loopback in a test.
- Probes are uncommitted scratch, deleted when done.
