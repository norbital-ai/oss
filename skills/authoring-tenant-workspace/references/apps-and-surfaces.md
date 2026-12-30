# Apps and surfaces

Exact shapes: `Parameters<typeof import('@norbital-ai/fuselage').workspace>[0]`, `app`, `group`.

## Workspace, secrets & theme

- `+workspace.ts`: `tz`, `locale`, `languages`, `currency`, `apps` order, `ai`, `agent`, `csp`, `convert`, `signup`, `connections` (built-in workspace integrations offered under `/workspace/connection/channels`), `personal_connections` (built-in personal channels `{ type, policies }` granted to member policies), policy `limits` (inspected read-only at `/workspace/organization/policies`). Accounts, envoys, visual theme, chat models and budgets are runtime.
- `+secrets.ts`: `UPPER_SNAKE` names + `label`/`description` (no defaults/values). Read in server Effects via `Config.Redacted(name)` (`Config.option` for optional); unwrap with `Redacted.value` only where plaintext is required. Integration secrets live on per-instance `credential`. Keep secrets out of pages, logs, chat and source.
- **Workspace theme (runtime):** configured at runtime in **Settings → Organization → Appearance** (`/workspace/organization/appearance`) or via `ctx.settings.set_theme(...)` (stored in `sys_config` under `'theme'`, available untethered with zero page-load overhead). Supports high-level knobs (`palette: 'warm' | 'neutral' | 'crisp'`, `accent: 'orange' | 'blue' | 'emerald' | 'violet' | 'rose' | 'amber' | 'teal' | 'indigo' | 'slate' | '#rrggbb'`, `radius: 'sharp' | 'default' | 'soft'`) and optional per-mode `light`/`dark` semantic overrides (CSS var names without `--`). Never add per-page theme CSS/scripts or manual `dark:` color classes. Templates needing a non-default starting theme seed a single `sys_config` row (`key: "theme"`) in `seed/public/sys_config.json`.

## Apps, groups & pages

- `src/app/<app>/+app.ts` + one `+<page>.page.svelte` per `pages` entry (key order = nav order; `description` required). Folders hold `+app.ts` or `+group.ts`, never both. Every member app declares `policies: 'admin' | NonEmpty<MemberPolicyName>` (and optional narrower per-page `pages.<p>.policies`); each page types `ctx` with `AppPageContext<'<app>', '<page>'>` and narrows multi-policy unions via `ctx.match`, `ctx.for`, `ctx.with`, or `ctx.panels`. Across pages, nav is `+app.ts` `pages`, never tabs.
- `banner` is a workspace asset (~1600×800, subject centred; distinct from `docs/screenshots/application.webp`). Keep `assets/` small; load heavy WASM/ONNX weights from a pinned public CDN and LLMs via integrations.

## Audiences, SSR, kiosks & anonymous users

- `audience`: `'members'` (default, with `policies: 'admin' | NonEmpty<MemberPolicyName>`), `'external'` (with `policies: NonEmpty<ExternalPolicyName>`), `'all'`, or `{ public: NonEmpty<VisitorPolicyName>, external?: NonEmpty<ExternalPolicyName>, challenge? }`.
- Public apps run as anonymous `sys_user` (`kind: 'anonymous'`, 30-day cookie, `actor.id`) holding only `audience.public` `'visitor'` policies (`create` on submissions, narrow named queries for published/own rows; manual starts come only from `mode: 'call'` automations whose `starters` name the visitor policy — run as the system identity and answering its declared output, never a whole `row`; build refuses wider grants; IP limits `act 120/h` (calls included), `register 20/h`). Scope own rows with a `sys_user` ref defaulting to `{ var: 'actor.id' }` (signing in transfers owner refs unless locked).
- External members join via invitation or `signup` (`via`, `policies` of `'external'` audience — keep empty `grants: {}` for portal-only users — `party`, `match` field writable only by staff, `challenge: true` on public/kiosk pages). Scope rows by `actor.party` or `actor.phone`; external portals grant narrow queries/writes, never delete.
- `portal: true` renders standalone under the account menu. `embed` allowlists framing origins (default none; partitioned cookies; iframe `allow` never grants data authority).
- **SSR:** public, external and shared apps SSR + hydrate per requested page (`ctx.query` resolves server-side under caller authority; read filters from `ctx.location.pathname`/`search`; keep device work/writes on mount or handlers; no server/env imports in browser graphs; `ctx.file_url(file, { preview: 64 | 512 | 1024 })` keeps auth).
- **Kiosks:** `+app.ts` with `shell: 'kiosk'` renders at `/kiosk/<name>/<page>`. Signed-in kiosks always enforce their declared `'kiosk'` `policies` (even for admins), with optional `launchers: NonEmpty<MemberPolicyName>` naming staff policies allowed to launch the kiosk; public kiosks enforce `audience.public`. Narrow queries/writes, never delete.

## Record views

- `+representation.svelte` takes `{ ctx: ModelPageContext<'<m>'>, view: ModelRecordView<'<m>'> }` inside `RecordShell` (default renders fields; `view.record` is typed to `SharedRow<'<m>', P>` and narrows monotonically via `view.for(narrowedCtx)`). Pages open records via `ctx.open(model, id, carry?)` or `RecordShell` (`mode="create"` for create), never by importing role modules. Subtitles are field names rendered by kind.
