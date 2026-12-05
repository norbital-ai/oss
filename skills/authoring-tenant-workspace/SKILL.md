---
name: authoring-tenant-workspace
description: Index of Fuselage authoring references - models, access, apps, themes, automations, integrations, UI, build.
---

# Authoring index

Start with `fuselage-primer`. Read one file under `references/` only when the task needs it. Exact API: `workspace_lang`.

| Task                                                            | File                                    |
| --------------------------------------------------------------- | --------------------------------------- |
| Entity boundaries, data load & storage economy, one fact one owner, runtime config | `model-boundaries.md` |
| Field kinds, relations, layers, locks, callbacks, search, syncs | `models-and-modeling.md`                |
| Dates, instants, periods, zones                                 | `dates-and-time.md`                     |
| Reads, atomic act maps, revisions, aggregates                   | `data-access.md`                        |
| Workspace, secrets, apps, SSR, kiosks, anonymous users          | `apps-and-surfaces.md`                  |
| Theme, accent, light/dark palette, fonts and radius             | `apps-and-surfaces.md`, Workspace theme |
| Automations, effects, notifications (`ctx.notify`), reruns, AI  | `automations-and-effects.md`            |
| Briefs, workspace skills, envoys, integrations, sync boundary   | `agents-and-integrations.md`            |
| What the platform renders                                       | `built-ins.md`                          |
| Primitive roles, file placement, slots, toolbar, record tabs, forms, linked views, printable reports | `app-structure.md` |
| Composing novel interactive UIs (`Surface`, `@norbital-ai/ui/behaviors`)   | `behaviors-and-composition.md`          |
| UI review checklist                                             | `ui-standard.md`                        |
| Layout axioms                                                   | `interface-ideology.md`                 |
| Composition, sizing, scroll ownership                           | `layout-and-scrolling.md`               |
| Padding, gaps, the app inset                                    | `padding-and-spacing.md`                |
| Text roles, colour                                              | `typography.md`                         |
| Entity scope, relation display, one home per model              | `controller-surfaces.md`                |
| `fuselage` verbs, generated files, seeds, migrations                | `generated-and-build.md`                |
| Hosts, facilities, needs                                        | `hosts-and-facilities.md`               |
| Message catalogs, raw-text rule                                 | `internationalization.md`               |
| Template manifest, README, thumbnail                            | `template-repository.md`                |
| Studio commits, migrations, history, merges, reverts, rollbacks | `studio.md`                             |
| Rebuild an existing application                                 | `repository-rebuild.md`                 |

Policies, teams, limits, approvals: `norbital-platform`, `references/approvals-and-policies.md`. Integration sync boundary & audit: `integration-sync`. Tests: `authoring-test-suites`.

## Author and verify

1. State tasks, actors, invariants and observable outcomes.
2. Inspect contracts and existing code. Decide entity boundaries before pages.
3. Reuse native `@norbital-ai/ui` primitives first; when a screen needs custom interactive UI, compose exclusively from `@norbital-ai/ui/behaviors` (never hand-roll keyboard navigation, focus traps, Escape/outside dismiss, menus, trees, grids, sliders, drag/reorder/resize, token/trigger inputs, file dropzones, persistence, debounce, or clipboard plumbing) and register every custom control with `register_control`. Co-locate single-purpose custom UI and model services beside their owning datatype renderer, representation, model (`+model.ts`), or app page; place modules in `src/lib/` only when genuinely reused across consumers. Author only domain behaviour.
4. Validate, then exercise the real user path: resulting records, denied roles, empty, loading and error states.
5. Report implemented, verified and remaining work apart. Request merge only with evidence for the current head.

## Limits

- **Architectural constraints (mandatory across all authored models, automations, services, and pages):**
  - **No implicit state machines:** Never model workflow, form, or async UI state with parallel booleans (`isLoading`, `isError`, `isSuccess`). Use `kind: 'state'` on models, explicit discriminated unions (`state` / `kind` / `_tag`) in code, and `async_action` / `query.state` in pages.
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
