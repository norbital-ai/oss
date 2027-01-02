---
name: authoring-tenant-workspace
agent: true
authoring: true
description: The index of Fuselage authoring references - model shapes, reads, automations, integrations, apps, layout, text, seeds and migrations. Open the one for the part being built.
---

1. Follow `fuselage-primer` for the order of work.
2. Settle entity boundaries before pages.
3. Open only the reference for the part being built. Check every API with `workspace_lang` against this release.
4. Exercise the real path before reporting: the resulting records, a denied role, and empty, loading and failed states.
5. Report implemented, verified and remaining work apart.

## Data

- `references/model-boundaries.md`: when a thing is a model, a field or configuration; storage cost; one owner per fact
- `references/models-and-modeling.md`: field kinds, relations, constraints, write callbacks, search, syncs, custom fields
- `references/dates-and-time.md`: days, instants, periods, zones, clocks
- `references/data-access.md`: named queries, live reads, writes, transactions, aggregates
- `references/performance.md`: what a screen and a callback may cost

## Server and outside systems

- `references/automations-and-effects.md`: effects, automations, triggers, notices, reruns, AI, system agents
- `references/agents-and-integrations.md`: briefs, skills, envoys, channels, integrations, connections
- `references/hosts-and-facilities.md`: what a host provides and what a workspace needs from it

## Screens

- `references/apps-and-surfaces.md`: workspace settings, secrets, theme, apps, public and external sites, kiosks
- `references/app-structure.md`: which primitive serves which job, toolbar, record hub, forms, tabs, walkthroughs, printable reports, charts
- `references/built-ins.md`: what the platform already renders
- `references/controller-surfaces.md`: entity scope and effective-dated pages
- `references/layout-and-scrolling.md`: layout primitives, sizing, scroll, padding, gaps
- `references/typography.md`: text roles and colour
- `references/behaviors-and-composition.md`: custom widgets, overlays, canvases
- `references/internationalization.md`: message catalogues, translated record text

## Source and release

- `references/generated-and-build.md`: `fuselage` verbs, seeds, migrations
- `references/studio.md`: working tree, preview, merge, revert, rollback
- `references/repository-rebuild.md`: rebuilding an existing application
- `references/template-repository.md`: template manifest, README, thumbnail

Policies and approvals: `norbital-platform` → `references/approvals-and-policies.md`. Screen standards: `product-ux` and `mobile-native`.
