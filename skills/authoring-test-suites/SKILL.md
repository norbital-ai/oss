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

1. State what changes, what stays true and a plausible implementation mistake.
2. Pick the boundary: `references/coverage-rules.md`.
3. Discover the kit: `keyof typeof import('@norbital-ai/fuselage-cli/test')`, then its types through `workspace_lang`. Do not read `node_modules` or copy a remembered harness.
4. Fuzz the governing dimensions with a small deterministic generator or exhaustive boundary set. Vary one factor across the boundary and combine it with another. Include a normal case. Record the seed and smallest failing sequence.
5. Compare outcomes and stored state after each operation. For access rules, vary owner or team while keeping the role fixed, then change access mid-flow. Check allowed effects and unchanged state on refusal. For retries, interrupt delivery and check exactly one effect.
6. Reproduce the defect or temporarily break the rule on isolated source. Confirm the intended assertion fails. Restore the implementation, rerun the same suite via workspace_test or fuselage test and verify the tested revision.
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
- Keep generators bounded by the suite’s CPU and memory budget. Prefer shrinking to adding fixtures.
- No sleeps, spawns, builds or network beyond loopback in a test.
- Probes are uncommitted scratch, deleted when done.
