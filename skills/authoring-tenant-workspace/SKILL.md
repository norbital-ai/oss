---
name: authoring-tenant-workspace
description: For source changes, find the Fuselage authoring reference for the part being built.
---

# Authoring index

Read fuselage-primer for the source workflow. Choose the relevant reference below. Verify the API with workspace_lang against this release. Follow formal-verification to structure pure domain services and prove invariants with direct-import TLA+ specs.

| Task                                                                                                 | File                                               |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Entity boundaries, data load & storage economy, one fact one owner, runtime config                   | `references/model-boundaries.md`                   |
| Field kinds, relations, layers, locks, callbacks, search, syncs                                      | `references/models-and-modeling.md`                |
| Dates, instants, periods, zones                                                                      | `references/dates-and-time.md`                     |
| Named queries, writes, transactions, revisions, aggregates                                           | `references/data-access.md`                        |
| Read size, waterfalls, table labels, lazy overlays, clocks, formatters                               | `references/performance.md`                        |
| Workspace, secrets, apps, SSR, kiosks, anonymous users                                               | `references/apps-and-surfaces.md`                  |
| Theme, accent, light/dark palette, fonts and radius                                                  | `references/apps-and-surfaces.md`, Workspace theme |
| Automations, effects, notifications (`ctx.notify`), reruns, AI                                       | `references/automations-and-effects.md`            |
| Briefs, workspace skills, envoys, integrations, sync boundary                                        | `references/agents-and-integrations.md`            |
| What the platform renders                                                                            | `references/built-ins.md`                          |
| Primitive roles, file placement, slots, toolbar, record tabs, forms, linked views, printable reports | `references/app-structure.md`                      |
| Composing novel interactive UIs (`Surface`, `@norbital-ai/ui/behaviors`)                             | `references/behaviors-and-composition.md`          |
| UI review checklist                                                                                  | `product-ux` → `references/ui-standard.md`         |
| Interaction craft, motion, layout shift, mobile-native & UI audit                                    | `product-ux` → `references/interaction-craft.md`   |
| Layout axioms                                                                                        | `references/interface-ideology.md`                 |
| Composition, sizing, scroll ownership                                                                | `references/layout-and-scrolling.md`               |
| Padding, gaps, the app inset                                                                         | `references/padding-and-spacing.md`                |
| Text roles, colour                                                                                   | `references/typography.md`                         |
| Entity scope, relation display, one home per model                                                   | `references/controller-surfaces.md`                |
| `fuselage` verbs, generated files, seeds, migrations                                                 | `references/generated-and-build.md`                |
| Hosts, facilities, needs                                                                             | `references/hosts-and-facilities.md`               |
| Message catalogs, raw-text rule                                                                      | `references/internationalization.md`               |
| Template manifest, README, thumbnail                                                                 | `references/template-repository.md`                |
| Foundry commits, migrations, history, merges, reverts, rollbacks                                     | `references/studio.md`                             |
| Rebuild an existing application                                                                      | `references/repository-rebuild.md`                 |

Policies, teams, limits, approvals: `norbital-platform`, `references/approvals-and-policies.md`. Integration sync boundary & audit: `integration-sync`. Formal verification & pure domain services: `formal-verification`.

## Author and verify

1. State tasks, actors, invariants and observable outcomes.
2. Inspect contracts and existing code. Decide entity boundaries before pages.
3. Use native `@norbital-ai/ui` primitives and compose custom interactions with `@norbital-ai/ui/behaviors`. Place all business logic and domain rules in `src/service/<domain>/+service.ts` beside colocated `+verify.tla.ts` specs, with optional thin `src/service/<domain>/io.ts` companions for shared server `ctx` I/O. Keep `src/lib/` strictly UI/client-only (`.svelte`, `.svelte.ts`, browser/DOM/`Intl` adapters, `@norbital-ai/ui` / `PageContext` wrappers).
4. Validate, then exercise the real user path: resulting records, denied roles, empty, loading and error states.
5. Report implemented, verified and remaining work apart. Request merge only with evidence for the current head.

## Boundaries

- See the primer for state, grant, migration and guest rules. Check the installed types before reading generated names. A declaration alone confers no authority.
- Decode unknown inputs once. Propagate failures through typed Effects. Use native `ctx` facilities for I/O in server and SSR guests.
- Adjacent writes commit separately. Writes that must save together go in one `ctx.transaction([…])`, in the order they depend on each other. Use `new_id(model)` when a later entry needs an earlier row. Recheck current revisions before edits.
- Keep customer data and credentials out of source, tests and diagnostics. Name the first failing boundary and verify the corrected outcome independently.
