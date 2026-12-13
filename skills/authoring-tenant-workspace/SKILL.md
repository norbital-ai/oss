---
name: authoring-tenant-workspace
description: Index of Fuselage authoring references - models, access, apps, themes, automations, integrations, UI, build.
---

# Authoring index

Read fuselage-primer for the source workflow. Choose the relevant reference below. Verify the API with workspace_lang against this release. Follow authoring-test-suites for a reproducible check of the governing rule.

| Task                                                            | File                                    |
| --------------------------------------------------------------- | --------------------------------------- |
| Entity boundaries, data load & storage economy, one fact one owner, runtime config | `references/model-boundaries.md` |
| Field kinds, relations, layers, locks, callbacks, search, syncs | `references/models-and-modeling.md`                |
| Dates, instants, periods, zones                                 | `references/dates-and-time.md`                     |
| Reads, atomic act maps, revisions, aggregates                   | `references/data-access.md`                        |
| Workspace, secrets, apps, SSR, kiosks, anonymous users          | `references/apps-and-surfaces.md`                  |
| Theme, accent, light/dark palette, fonts and radius             | `references/apps-and-surfaces.md`, Workspace theme |
| Automations, effects, notifications (`ctx.notify`), reruns, AI  | `references/automations-and-effects.md`            |
| Briefs, workspace skills, envoys, integrations, sync boundary   | `references/agents-and-integrations.md`            |
| What the platform renders                                       | `references/built-ins.md`                          |
| Primitive roles, file placement, slots, toolbar, record tabs, forms, linked views, printable reports | `references/app-structure.md` |
| Composing novel interactive UIs (`Surface`, `@norbital-ai/ui/behaviors`)   | `references/behaviors-and-composition.md`          |
| UI review checklist                                             | `product-ux` → `references/ui-standard.md`                        |
| Layout axioms                                                   | `references/interface-ideology.md`                 |
| Composition, sizing, scroll ownership                           | `references/layout-and-scrolling.md`               |
| Padding, gaps, the app inset                                    | `references/padding-and-spacing.md`                |
| Text roles, colour                                              | `references/typography.md`                         |
| Entity scope, relation display, one home per model              | `references/controller-surfaces.md`                |
| `fuselage` verbs, generated files, seeds, migrations                | `references/generated-and-build.md`                |
| Hosts, facilities, needs                                        | `references/hosts-and-facilities.md`               |
| Message catalogs, raw-text rule                                 | `references/internationalization.md`               |
| Template manifest, README, thumbnail                            | `references/template-repository.md`                |
| Foundry commits, migrations, history, merges, reverts, rollbacks | `references/studio.md`                            |
| Rebuild an existing application                                 | `references/repository-rebuild.md`                 |

Policies, teams, limits, approvals: `norbital-platform`, `references/approvals-and-policies.md`. Integration sync boundary & audit: `integration-sync`. Tests: `authoring-test-suites`.

## Author and verify

1. State tasks, actors, invariants and observable outcomes.
2. Inspect contracts and existing code. Decide entity boundaries before pages.
3. Reuse native `@norbital-ai/ui` primitives first; when a screen needs custom interactive UI, compose exclusively from `@norbital-ai/ui/behaviors` (never hand-roll keyboard navigation, focus traps, Escape/outside dismiss, menus, trees, grids, sliders, drag/reorder/resize, token/trigger inputs, file dropzones, persistence, debounce, or clipboard plumbing). Co-locate single-purpose custom UI and model services beside their owning datatype renderer, representation, model (`+model.ts`), or app page; place modules in `src/lib/` only when genuinely reused across consumers. Author only domain behaviour.
4. Validate, then exercise the real user path: resulting records, denied roles, empty, loading and error states.
5. Report implemented, verified and remaining work apart. Request merge only with evidence for the current head.

## Limits

- **Architectural constraints (mandatory across all authored models, automations, services, and pages):**
  - **Explicit states.** Use a declared state field for a persisted workflow and a discriminated union for transient decisions. Inspect the installed page SDK. Where available, match `query.state.status` on `initial`, `refreshing`, `success` or `failure`. A seed or optional previous result needs a visible freshness label. With an earlier SDK, derive one such union from its documented getters. Use `async_action` for commands.
  - **No legacy code:** Never leave backwards-compatibility shims, deprecated aliases, dual paths, or dead fallbacks. Delete replaced fields, helpers, and code completely.
  - **Make illegal states unrepresentable:** Express invariants with strict TypeScript / Effect `Schema` unions, required fields, DB constraints, and state locks rather than loose optional fields.
  - **No silent failures:** Never swallow errors in empty `catch` blocks or mask missing/invalid data with silent defaults. Fail explicitly with `ctx.refuse` or typed Effect errors.
  - **No speculative abstractions:** Keep code flat and concrete; do not create wrappers or utilities until a real pattern repeats 3+ times.
  - **Effect-first:** Use Effect v4 primitives (`Effect.fn`, `Effect.gen`, `Effect.catchTag`, `Schema`, `Result`, `Option`, `BigDecimal`, `Clock`) and native Fuselage `ctx.*` / `@norbital-ai/ui` primitives rather than handrolling equivalents.
- A compatible type does not prove runtime authority. A green build is not a test run.
- On a failed probe, use its diagnostic or narrow it; never cast or guess.
- A generated name appears after the next check.
- Adjacent acts are separate commits. Writes that commit together go in one act map, in dependency order; a later entry names an earlier created row by an id minted with `new_id(model)`. Parent/child writes go in nested layers.
- Decode unknown data at its boundary; keep typed failures.
- Keep customer data out of tests and evidence.
- **Guest Isolate Sandbox (Server & SSR Modules):** All workspace server modules (`+model.ts`, `+.policy.ts`, `+.automation.ts`, `+.sync.ts`, `+integration.ts`) and public SSR execute inside a pure-ECMAScript V8 isolate (`isolated-vm` on Colony; `node:vm` locally) with **no** Node.js builtins (`fs`, `path`, `process`, `Buffer`, `crypto`, `child_process`, `http`, `require`), no `fetch`, no `setInterval`, and no `setTimeout(>0)` (`fuselage check` statically bans Node imports). Perform all HTTP, file, database, AI, and timer I/O strictly through `ctx.*` facilities. *(Workspace agent skills under `src/agent/skill/` that run via `run_js` retain their documented Node sandbox subset.)*
