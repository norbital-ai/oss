---
name: formal-verification
agent: true
authoring: true
description: Write a business rule, calculation or state transition as a pure service, and prove it with a model-checked spec beside it, competing actors included.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

1. Put every business rule in a pure service with its spec beside it, as `references/service-architecture.md` says. The spec imports the service that runs in production, never a copy of the rule.
2. Name the invariants that hold in every state: conservation, non-negativity, sound transitions, idempotence, no lost update, authority.
3. Bound every action parameter to a finite set of literals or a boolean.
4. Model competing actors explicitly, each holding a stale read. Patterns: `references/tla-patterns.md`.
5. Run `workspace_diagnose({ path: '.' })` for types, purity, migrations, and the SQL and policy proofs. Run `workspace_verify({ spec: 'all' })` for state reachability, policy moves, trigger cycles and every spec. Resolve every error and audit every `verify/policy-state-trap` note. Each code and its fix: `references/sensitivity-and-coverage.md`.
6. Prove that the spec can fail: put one reversible defect in the service, confirm that `workspace_verify({ spec: '<its path>' })` answers a counterexample that shows it, revert, and run both checks in full.
7. Keep a spec under 10,000 states and 3 s. Shrink its domains, never its invariants.
8. Verify only the workspace's own services. Never add `tests/`, `seed/test/`, Vitest or its configuration to a workspace.
