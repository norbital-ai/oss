---
name: fuselage-primer
agent: true
authoring: true
description: Build or change a workspace's source - apps, pages, models, policies, automations, integrations. Gives the file roles, the order of work and the checks before a merge.
---

1. Read `src/agent/AGENTS.md` first when the workspace has one, then the affected source. Batch independent reads.
2. Take live names and shapes from `describe_workspace`, types from `workspace_lang`, and one role's types from `fuselage-contract`: `model.md`, `access.md` (policies), `automation.md`, `sync.md`, `integration.md`, `page.md` (apps and pages), `representation.md`, `behaviors.md`, `verify.md`, most with a minimal example in `starters/<the same name>`. `node_modules/` and `.norbital/` cannot be read. Install exact releases with `workspace_install`.
3. Follow the skill for the part: `data-modelling` for models, `product-ux` and `mobile-native` for screens, `integration-sync` for outside systems, `formal-verification` for business rules, `norbital-platform` for access and approvals, `engineering` for all code. `authoring-tenant-workspace` indexes the deep references.
4. Delete what the change makes dead, starter models included. Write only the roles it needs: the smallest rule with its proof first, then the shell around it.
5. Diagnose edits. After a schema change run `workspace_migrate({ generate: true })`, write the `UPDATE` for every `-- step data:` block, inspect the SQL, and check populated rows with reads before and after.
6. After the last edit run `workspace_diagnose({ path: '.' })` and `workspace_verify({ spec: 'all' })`. Fix the root cause of the first diagnostic or counterexample and rerun. Never repeat an identical attempt.
7. Commit with `workspace_commit` and verify that head. Exercise it in preview on phone and desktop, then follow `workspace-eval`.
8. Request the merge with `workspace_merge({ commit, summary })`: one or two sentences on user impact and data risk, nothing the card already shows. Confirm the live version and outcome after approval. A repair agent shows a preview and leaves the merge to a person. Conflicts, history and rollback: `authoring-tenant-workspace` → `references/studio.md`.
9. Put rows a live workspace needs in the migration, as an idempotent insert with fixed ids. `seed/public/` loads only when a workspace is first made.

## Roles under `src/`

A `+` file default-exports its declaration, and its path is its name (`^[a-z][a-z0-9_]*$`, folders singular).

- `+workspace.ts`: zone, locale, languages, currency, app order, offered connections, limits, sign-up. `+secrets.ts`: secret names.
- `data/model/**/<name>/+model.ts`, beside it `+representation.svelte` and `+<sync>.sync.ts`
- `data/custom_field/<name>/+custom_field.ts`, `+renderer.svelte`
- `access_control/policy/+<name>.policy.ts`
- `automation/+<name>.automation.ts`
- `integration/<name>/+integration.ts`, optional `+integration.svelte`, `+settings.svelte`, `+<view>.view.svelte`
- `app/**/+app.ts`, `+<page>.page.svelte`, `+session.svelte` (device work for the whole session), `+group.ts`
- `service/<domain>/+service.ts`, `+verify.tla.ts`
- `agent/+agent.md`, `+agent.external.md`, `skill/<name>/+skill.md`
- `i18n/+messages.ts`, `+<locale>.messages.ts`

Beside `src/`: `migrations/`, `seed/`, `assets/`.
