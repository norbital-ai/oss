---
name: fuselage-primer
description: Build a Fuselage workspace - source roles, contract queries, authoring order, pitfalls.
---

Inspect existing source and ask `workspace_lang` for the pinned types. Batch independent reads within the available budget. Choose only the roles needed for this change. Follow `data-modelling` for models, `engineering` for code structure, `product-ux` (with `references/ui-standard.md` and `references/interaction-craft.md`) for UI, `integration-sync` for external systems, `formal-verification` for pure services and TLA+ specs, and `workspace-eval` before merge.

## Roles

A `+` file is a compiler role default-exporting its declaration; its path is its name (`^[a-z][a-z0-9_]*$`, folders singular). Other files are plain modules. Under `src/`:

- `+workspace.ts` `workspace(spec)`: `tz`, `locale`, `languages` (default `['en']`; `>1` enables Globe switcher and requires message keys for every user-facing text), `currency`, `apps`, `ai`, `agent`, `csp`, `convert`, `connections`, `limits`, `signup`
- `+secrets.ts` `secrets(spec)`: secret names (`UPPER_SNAKE`)
- `data/model/<name>/+model.ts` `model('<name>', spec)`: `fields` (including `kind: 'state'`), `queries` (named reads with joins; `default: 'all'` and `{ fields: { exclude: [...] } }` are shorthands; absent `queries` stays unexposed), writes (`create`/`update` `fields: 'all' | { exclude: [...] }`, `transform`, post-commit `effect`), `constraints`, `indexes`. Nested folders; leaf names it. Beside it: `+representation.svelte`, `+<sync>.sync.ts` `sync('<model>', '<sync>', spec)`
- `data/custom_field/<name>/+custom_field.ts` `custom_field(spec)`, `+renderer.svelte`
- `access_control/policy/+<name>.policy.ts` `policy(spec)`: `audience` (`'member' | 'external' | 'visitor' | 'kiosk' | 'system'`), optional `extends` (same audience; `'system'` may also extend `'member'`), `grants` (`queries`, `read`, `crud`, `create`/`update`/`delete` with native `where`/`refuse` or `verdict`), optional `tools` (`member`/`system` only). Surface admission lives on each owning surface (`+app.ts` `policies`/`launchers`, automation/sync `starters`, integration `policies`, `+workspace.ts` `personal_connections`).
- `automation/+<name>.automation.ts` `automation(spec)`: job (`mode: 'job'`, default) or RPC (`mode: 'call'`); requires `'system'` `policies`, optional `starters`; `agent` controls tool exposure
- `integration/<name>/+integration.ts` `integration('<name>', spec)`, optional `+integration.svelte`, `+settings.svelte`, `+<view>.view.svelte`
- `app/<app>/+app.ts` `app(spec)` (`policies` / `audience` / `shell: 'kiosk'` + `launchers`), `+group.ts` `group(spec)`, `app/<app>/+<page>.page.svelte` (takes `ctx: AppPageContext<'<app>', '<page>'>`, narrows via `ctx.match` / `ctx.for` / `ctx.with` / `ctx.panels`)
- `agent/+agent.md`, `agent/+agent.external.md`, `agent/skill/<s>/+skill.md` (envoys are runtime `sys_envoy` rows; MCP servers are administrator connections in Settings)
- `i18n/+messages.ts` `messages(spec)`, `+<locale>.messages.ts` (pass `{ partial: true }` for sparse overrides)
- `service/**/+service.ts`: pure zero-runtime-dep business logic services (domain rules, calculations, transitions, parsing, validation, query/filter builders); optional non-`+` `service/<domain>/io.ts` holds thin shared server `ctx` I/O glue (never imported by `+service.ts`). `src/lib/` is strictly UI/client-only (`.svelte`, `.svelte.ts`, browser/DOM/`Intl` adapters, `@norbital-ai/ui` / `PageContext` wrappers) and cannot be imported by server declarations or services.
- `service/**/+verify.tla.ts`, `service/**/+*.verify.tla.ts`, `service/+*.verify.tla.ts`: colocated bounded finite-domain formal verification specs directly importing `+service.ts`

Beside `src/`: `seed/+seeder.ts` `seeder(spec)`, `seed/public/**/<model>.json`, `assets/`.

## Contracts

In `fuselage-contract`, request `starters/<role>.md` for a minimal example or `<role>.md` for its types. Read only needed roles. Use `authoring-tenant-workspace` for deep references and `norbital-platform` for approvals. Query remaining types directly with `workspace_lang` instead of writing scratch files.

- Live names: direct `describe_workspace`, `workspace_read`, `workspace_list_dir`.
- **No `node_modules/` or `.norbital/`:** packages live in a shared host store and are unreadable via file tools. Inspect types with `workspace_lang` / `fuselage-contract`; install exact releases with `workspace_install`.

## Foundry protocol

1. Read the affected source. Subtract dead or overlapping structure before adding. Build the smallest runnable rule in a pure zero-runtime-dep service (`src/service/<domain>/+service.ts`), wire the thin shell, and formally verify invariants and concurrent interleavings in a sibling `+verify.tla.ts`. Demonstrate that a broken rule produces a counterexample trace.
2. Diagnose edits. After schema changes, generate the migration with `workspace_migrate({ generate: true })`. Write the `UPDATE` transform for every `-- step data:` block, inspect SQL and refreshed types, then verify the migration on populated rows with before/after reads. Keep migrations with source.
3. After the last edit, run full `workspace_diagnose({})` (includes SQL & policy `EXPLAIN` proofs) and `workspace_verify({})` (manifest laws + bounded colocated `verify`-role specs under `src/service/**`). On failure fix the root cause of the first diagnostic or counterexample trace and rerun; avoid identical retries.
4. Commit with `workspace_commit` and verify the exact head. Use preview for interaction, layout and recovery checks on phone and desktop. Report what remains unverified.
5. With a clean, verified head request human approval via `workspace_merge({ commit, summary })`. Confirm the live version and outcome after approval. A repair agent presents a preview and leaves merging to a person. Conflicts, history and rollback: `authoring-tenant-workspace` → `references/studio.md`.

## Fuselage rules

- **Do not rebuild built-ins:** use `+<name>.policy.ts`, `sys_team`, `ctx.approve` and `approval_request` for access/approvals; `kind: 'state'`, `locked` and `update.moves` for lifecycles; `PageFuselage.query(...)` for live reads; declarative write triggers (`changed`, `where`, `enters`, `batch`), time triggers (`{ model, at, offset?, every?, time?, zone?, grain?, where? }`) and `ctx.schedule`/`ctx.unschedule` for deadlines; `@norbital-ai/ui` and `@norbital-ai/ui/behaviors` (`behaviors.md`) for UI and custom interactions. Delete unused starter models (like `notes`) and never ship brochure landing pages.
- **Scale-to-zero and sync boundary:** poll external systems only inside `+<sync>.sync.ts` with `local_unchanged`. Never write polling crons (`*/5 * * * *`) for local deadlines; declare `rest` (e.g. `rest: '24h'`) on workspace-data crons so idle tenants sleep.
- **Guarded writes and authority:** models expose `create`/`update`/`delete`/`import` (and `erase: { fields }` for erasable personal data); business operations are automations. Prefer declarative `where`/`refuse` on write grants over guest `verdict` callbacks. Scope writes as well as reads. Verdicts judge submitted changes before transforms; automations run as the system identity (`actor.*` matches nothing).
- **Effect and exact math:** server bodies are `function*` yielding `ctx` Effects; never wrap `yield*` in `try/catch` (use `Effect.catch`/`catchTag`). Exact decimals (`decimal`/`money`) read and write as strings (`'10.00'`), computed with Effect `BigDecimal`. Server and SSR guests have no Node imports, direct network, filesystem or timers.
- **Zero-churn typing:** pass `{ctx}` to `<Table>`, `<Board>` and `<RecordShell>`. Keep IDs branded (`Id<'model'>`, `new_id('model')`, row `.id`) with no `as` assertions. Pass read rows directly as `update`/`delete` `target`. Type write batches with `CreateInput<'model'>` / `UpdateInput<'model'>`, avoid conditional spreads in write inputs, and set optional refs to `Id<'model'> | null` or omit them. `record_label` uses own fields or one-hop single-target ref fields (never `record.id` or bare FK); `seq` patterns allow one `{0…}` counter plus `{yyyy}`, `{yy}`, `{mm}` only.
- **Multi-language (`languages.length > 1`):** every user-facing string is a message key in `+messages.ts` and translated in `+<lang>.messages.ts` (`models.<m>.label|singular|fields.<f>` included; `authoring-tenant-workspace` → `references/internationalization.md`).
- **Default rows on Foundry merge:** `seed/public/` loads only on fresh provisioning, not `workspace_merge`. Insert live defaults idempotently in SQL migrations with deterministic UUIDs (`INSERT INTO <model> (id, ...) VALUES (...) ON CONFLICT (id) DO NOTHING;`).
- **Schema and callbacks:** `file` fields require `accept` and `max` (`KiB`/`MiB`/`GiB`/`KB`/`MB`/`GB`, no space). One-to-many uses a single `ref` on the child. Transforms and effects receive `{ before, set, after, changed }` (read `c.after.x`, never `c.set.x ?? c.before.x`); transforms return sets or `{ sets, with, on_approved }` in input order. Calculations, reports and aggregates over approvable models pass `as_of: 'approved'`. Commit multi-write invariants in one `ctx.transaction([…])`.
- **Seeds and runtime config:** `seed/public/assets.json` is the reserved public asset list. Credentials never enter source, seeds or model fields. Keep tunable rules, prompts, rubrics and thresholds in validated runtime configuration models. Queue large sweeps (50+ records) instead of blocking in `wait` loops.

Detail: `authoring-tenant-workspace` indexes all references.

## Messaging, envoys & proposals

- Envoys are runtime `sys_envoy` rows bound to workspace conversation accounts via `sys_envoy_channel` (no source envoy role). Inspect `describe_workspace { names: ['system'] }`, create rows via `ctx.create.<model>` in `run_js`, then pair with `connect`. Never collect credentials in chat.
- Daily programmatic messages use a cron automation calling `ctx.send` on the workspace account read by its `integration` (fail if missing or ambiguous; its `state` says whether it is `connected`). Derive Sent state from `sys_message` status/`sent_at`, not queue admission.
- Keep merge/approval summaries to 1–2 short sentences (user impact and data risk); do not repeat what the native card already displays.
