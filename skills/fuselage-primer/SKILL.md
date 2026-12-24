---
name: fuselage-primer
description: Build a Fuselage workspace - source roles, contract queries, authoring order, pitfalls.
---

Inspect existing source and ask workspace_lang for the pinned types. Batch independent reads within the available budget. Choose only the roles needed for this change. For UI use product-ux with references/ui-standard.md and references/interaction-craft.md. For tests use authoring-test-suites.

## Roles

A `+` file is a compiler role default-exporting its declaration; its path is its name (`^[a-z][a-z0-9_]*$`, folders singular). Other files are plain modules. Under `src/`:

- `+workspace.ts` `workspace(spec)`: `tz`, `locale`, `languages` (default `['en']`; English is basis; `>1` enables Globe switcher and makes every text a message key: `check/messages-locale-missing`, `check/messages-undeclared-key`, `check/untranslated-text`), `currency`, `apps`, `theme`, `ai`, `agent`, `csp`, `convert`, `connections`, `limits`, `signup`
- `+secrets.ts` `secrets(spec)`: secret names (`UPPER_SNAKE`)
- `data/model/<name>/+model.ts` `model('<name>', spec)`: `fields` (including `kind: 'state'`), `outputs` (supports `default: 'all'` and `{ fields: { exclude: [...] } }`; absent `outputs` stays unexposed), writes (`create`/`update` support `fields: 'all' | { exclude: [...] }`, auto-excluding `computed`/`seq`/`sum`/`count` and `update` `owned` refs; each verb holds `transform` and post-commit `effect`), `constraints`, `indexes`. Nested folders; leaf names it. Beside it: `+representation.svelte` (record view), `+<sync>.sync.ts` `sync('<model>', '<sync>', spec)` (file or remote sync)
- `data/custom_field/<name>/+custom_field.ts` `custom_field(spec)`, `+renderer.svelte`
- `access_control/policy/+<name>.policy.ts` `policy(spec)`: grants (`outputs`, `read: true | ReadGrant`, `crud: true`, `create`/`update`/`delete` with optional native `where` + `refuse` that run without booting a guest isolate, or `verdict`) and `capabilities`
- `automation/+<name>.automation.ts` `automation(spec)`: job (`mode: 'job'`, default) or RPC (`mode: 'call'`); requires `policies`; `agent` controls tool exposure
- `integration/<name>/+integration.ts` `integration('<name>', spec)`, optional `+integration.svelte` (its own pairing), `+settings.svelte` (its own settings), `+<view>.view.svelte` (a tab of its own)
- `app/<app>/+app.ts` `app(spec)` (`shell: 'kiosk'` for shared devices), `+group.ts` `group(spec)`, `app/<app>/+<page>.page.svelte` (takes `ctx`)
- `agent/+agent.md`, `agent/+agent.external.md`, `agent/skill/<s>/+skill.md` (envoys are runtime `sys_envoy` rows; an MCP server is a connection an administrator adds in Settings)
- `i18n/+messages.ts` `messages(spec)`, `+<locale>.messages.ts` (pass `messages(entries, { partial: true })` for opt-in sparse locale overrides)

Beside `src/`: `seed/+seeder.ts` `seeder(spec)`, `seed/public/**/<model>.json`, `seed/test/**/<model>.json`, `tests/*.test.ts`, `assets/`.

## Contracts

In `fuselage-contract`, request `starters/<role>.md` for a minimal example or `<role>.md` for its types. Read only needed roles. Use `authoring-tenant-workspace` for i18n and `norbital-platform` for approvals. Query remaining types directly with `workspace_lang` instead of writing scratch files.

- Live names: direct `describe_workspace`, `workspace_read`, `workspace_list_dir`.
- **No `node_modules/` or `.norbital/`:** packages live in a shared host store and are unreadable via file tools. Inspect types with direct `workspace_lang` / `fuselage-contract`; install exact releases with `workspace_install`.

## Foundry protocol

1. Read the affected source. Build the smallest runnable rule and test it with authorized and refused inputs. Inspect persisted outcomes. Demonstrate that a broken rule fails the same test.
2. Diagnose edits. After schema changes, generate the migration with `workspace_migrate({ generate: true })`. Check the SQL and refreshed types, then run the migration on a copy with before/after reads. Keep migrations with the source.
3. After the last edit, including tests, run full `workspace_diagnose({})` and `workspace_test({ files: [] })`, the whole suite. Wait for completion. On failure use the first diagnostic, correct its cause and rerun. Avoid identical retries.
4. Commit with `workspace_commit` and verify the exact head. Use preview for interaction, layout and recovery checks. Smoke checks have page limits. Report what remains unverified.
5. With a clean, verified head request human approval via `workspace_merge({ commit, summary })`. Confirm the live version and outcome after approval. A repair agent must present a preview and leave merging to a person. For conflicts, history and rollback see `authoring-tenant-workspace` → `references/studio.md`.

## Core principles

- **Model & UX economy (avoid sprawl):** Anchor every surface on the operator's real mental object and work loop, never 1:1 on database tables (see `product-ux`). Keep one continuous loop on one surface (using modes like Live/Edit, domain lenses, inline exception/proof panels, or parent `RecordShell` hubs for owned children) and separate pages/apps only when job, cadence, or persona/authority diverges (isolating rarely-changed rules, catalogues, and reference registers out of daily ops). Let engines/syncs compute or ingest anything derivable from data instead of making humans fill manual forms; support bulk intake (paste, `DateMatrix`, file sync, or messaging) for high-volume inputs. Default to **4–8 core models** unless domain invariants genuinely require more: inline thresholds, rules, line items, shifts, changeovers, and sub-configs as typed `json` / `custom_field` (or polymorphic `kind` models) unless independent lifecycle, FK targets, approvals, or cross-record queries require a table (see `authoring-tenant-workspace` `references/model-boundaries.md`). Delete unused starter models (such as `notes`) when replacing a blank workspace. Build an operational web app — never a landing/brochure home page with static "Step 1 / Step 2 / Step 3" instruction cards; the first page must show live records, KPIs, and actions.
- **Never duplicate built-ins:**
  - Access & approvals: `+<name>.policy.ts`, `sys_team` rows, `ctx.approve`, `approval_request` — never custom role/permission/approval models or hand-rolled auth checks.
  - Lifecycles: `kind: 'state'` with declared transitions, named `locked` constraints and policy `update.moves` — never shadow status tables or parallel state machines.
  - Live data: `PageFuselage.query(...)` (live over SSE) — never manual refresh loops, `setInterval` polling or client refetch/cache state.
  - Platform primitives & UI behaviors: native audit/history, search indexes, filters, cursor paging, import/export, `enum_text`, `file` fields, auth/users/invitations, envoys/channels, declarative write triggers (`changed`, `where`, `enters`, top-level `batch`), declarative time triggers (`{ model, at, offset?, every?, time?, zone?, grain?, where? }`), dynamic-zone crons (`zone: { model, field }`), staged `ctx.schedule` / `ctx.unschedule`, `@norbital-ai/ui` (`Table`, `Board`, `RecordShell`, `Surface`, `Tabs`, `TabStrip`, `Sheet`, `Dialog`, `Popover`, `Tooltip`, `Combobox`, `Checkbox`, `TimeInput`/`TimeRangeInput`, `EventCalendar`), and `@norbital-ai/ui/behaviors` for EVERY custom interactive widget. **Never hand-roll** keyboard navigation/roving focus, Escape/outside dismiss, focus traps, menus, trees, grids, inline edit, drag/reorder/resize/panel groups, sliders, drawers, switch/radio/toggle/checkbox groups, token/trigger/file-drop/password/date-time/PIN/color inputs, pagination, clipboard, stick-to-bottom, debounce, or `localStorage` persistence — consult `skill({ name: 'fuselage-contract', file: 'behaviors.md' })` and `authoring-tenant-workspace` `references/behaviors-and-composition.md`.
- **Sync-first integrations (`integration-sync`):** poll and sync external systems of record exclusively inside `+<sync>.sync.ts` (incremental cursors/fingerprints that emit zero rows when idle); pages, reports, automations, transforms and agents read local synced models only (and local `sys_integration.status` via pure helpers). Direct on-demand live reads (still never background polling) apply only when the user explicitly opts out of continuous sync or when a full continuous mirror is unnecessary and fresh values are needed only at view time (`mode: 'call'`) or when a report/agent run snapshots them (e.g. live FX/market quotes).
- **Scale-to-zero:** never write polling crons (`*/5 * * * *`) to watch data-derived deadlines (SLAs, shift late alerts, overdue invoices, effective-date boundaries). Use declarative time triggers (`{ model, at, offset?, every?, time?, zone?, grain?, where? }`), filtered write triggers (`{ model, changed?, where?, enters? }` + top-level `batch`), or staged `ctx.schedule` / `ctx.unschedule` (exact 1s resolution unless `grain` is set, atomic on success, zero runs when idle). Reserve `cron` for fixed or dynamic-zone calendar schedules and declare `rest` (e.g. `rest: '24h'`) on workspace-data sweeps so idle tenants suspend instead of billing continuously; poll only external systems without webhooks, and only inside `+<sync>.sync.ts`.
- Bound cost before work. Prefer deterministic checks. Validate structured inference against its source and keep permission checks at execution.
- Bound fields and page size. Follow returned cursors. Batch identifiers and aggregate at source. Use explicit business dates for chronology.
- Server and SSR guests have no Node imports, direct network, filesystem or timers. Use declared `ctx` facilities.

## Rules

- Keep one owner per fact. Use typed states and explicit failures. Decode unknown inputs once. Check the installed page SDK for query states. Remove superseded paths and keep required migrations.
- Models expose guarded verbs only (`create`/`update`/`delete`/`import`, and `erase` on a model holding personal data a law may require erasing, which opts in with `erase: { fields: [...] }`); business operations are automations. Policies may grant `delete: {}` (or `crud: true`) and `erase: {}` only on models that declare those verbs, and state transitions use `update: { moves: 'all' }` or `moves: { <field>: ['<from>-><to>'] }`. Prefer declarative `where` (+ optional `refuse`) on write/delete grants over guest `verdict` callbacks whenever row/actor predicates suffice.
- Output filters scope reads only. Scope writes too. Verdicts judge submitted changes before transforms. Derive decisions from trusted inputs, never fields a later transform fills. Automations run as the system identity with their declared `policies` (`actor.*` matches nothing).
- Effectful `ctx` bodies are `function*` yielding `ctx` Effects; `try/catch` never catches a failed `yield*` (use `Effect.catch`/`catchTag`). Exact decimals (`decimal`/`money`) write and read as strings (`'10.00'`), never JS numbers (use Effect `BigDecimal` for math).
- **Zero-churn typing:** Always pass `{ctx}` to `<Table {ctx} of="..." />`, `<Board {ctx} ... />` and `<RecordShell {ctx} ... />`. Keep record IDs branded (`Id<'model'>`, `new_id('model')`, or read row `.id`) — never widen to `string` or use `as` assertions. Pass a read row directly as `update`/`delete` `target` instead of rebuilding `{ id, revision }`. Type write batches explicitly with `CreateInput<'model'>` / `UpdateInput<'model'>` from `@norbital-ai/fuselage`, never use conditional spreads (`...(x ? { k: x } : {})`) inside `ctx.act` inputs, and set optional `ref` fields to `Id<'model'> | null` or omit them. `record_label` uses the row's own fields or a one-hop single-target `ref` field (`record.<ref>.<field>`), never `record.id` or a bare `ref` FK (`record.<ref>`); `seq` patterns allow one `{0…}` counter plus `{yyyy}`, `{yy}`, `{mm}` only.
- **More than one language (`languages: ['en', 'zh']`):** Every text a person reads is a message key, its English in `+messages.ts` and its translation in `+<lang>.messages.ts`: the `title` and `description` of apps, pages, groups, models, automations, integrations and `connections`, secret and custom-field labels, notices (a key, or `msg('<key>', { ... })` when the text has values) and page text (`ctx.t`). Translate model/field/enum captions there too (`models.<m>.label|singular|fields.<f>|fields.<f>.<val>`). Key names: `authoring-tenant-workspace` `references/internationalization.md`.
- **Default & sample rows on Foundry merge:** `seed/public/` loads only during fresh workspace provisioning, NOT on `workspace_merge`. When shipping default rules, catalogues, or starter sample rows in Foundry so live opens ready to use, insert them idempotently with deterministic UUIDs (`INSERT INTO <model> (id, ...) VALUES ('01900000-...', ...) ON CONFLICT (id) DO NOTHING;`) in your SQL migration (`id` is always the primary key; never use `ON CONFLICT (<non_unique_col>)`).
- `file` fields require `accept` and `max` (`KiB`/`MiB`/`GiB`/`KB`/`MB`/`GB`, no space). One-to-many uses a single `ref` on the child, never a `many: true` `ref` back-list on the parent.
- Named `constraints` take arrays for `unique`/`per` (`import_key: true` enables `import`); `computed` lives on fields; physical/search indexes live under `indexes`.
- Create/update transforms and per-verb effects receive `{ before, set, after, changed }` (read `c.after.x`, never `c.set.x ?? c.before.x`). Transforms return sets or `{ sets, with, on_approved }` in input order (`changes.map(({ set }) => set)` preserves unchanged sets); delete transforms return nothing or `{ with, on_approved }`. A held write's effect runs once its approval stands; an automation hears a request's moves through a write trigger on `approval_request`.
- Commit related writes in one `ctx.act({ '<model>.<verb>': inputs })`; update/delete targets carry selected rows with `revision`. Read again after any intervening write.
- `seed/test/assets.json` and `seed/public/assets.json` are reserved asset lists (never name model rows that). Credentials never enter source, seeds or model fields.
- Keep evolving rules, prompts, rubrics and thresholds in validated runtime configuration models rather than hardcoding in source.
- For large background sweeps (50+ records), queue runs and report status immediately instead of blocking in `wait` loops.
- Tests never set `timeout` or wait on wall clocks.
- Trace existing behavior through an authorized reference or MCP tool. Record repository, full revision, path and lines. Recheck access and versions before reuse. Exercise another team’s permissions independently.

Detail: `authoring-tenant-workspace` indexes all references.

## Messaging, envoys & proposals

- Envoys are runtime `sys_envoy` rows bound many-to-many to workspace conversation accounts via `sys_envoy_channel` (no source envoy role). Inspect `describe_workspace { names: ['system'] }`, create rows natively via `tools.act` inside `run_js`, then call the direct `connect` tool for pairing. Never collect credentials in chat.
- Daily programmatic messages use a cron automation calling `ctx.send` on the active paired workspace account (narrowed with `instance_id`; fail if missing/ambiguous). Replies continue through the envoy; derive Sent state from `sys_message` status/`sent_at`, not queue admission.
- Keep merge/approval summaries to 1–2 short sentences (user impact + data risk); do not repeat what the native card already displays.
