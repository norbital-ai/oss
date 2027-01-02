# Apps and surfaces

Exact shapes: `Parameters<typeof import('@norbital-ai/fuselage').workspace>[0]`, `app`, `group`.

## Workspace, secrets and theme

- `+workspace.ts` holds `tz`, `locale`, `languages`, `currency`, the order of `apps`, `landing`, `navigation_visibility`, `memberships`, `ai`, `agent`, `csp`, `convert`, `signup`, `connections`, `personal_connections` and `limits`. Accounts, envoys, theme, models and budgets are runtime.
- `+secrets.ts` names secrets in `UPPER_SNAKE` with a label and description, never a value. Read one in server code with `Config.Redacted(name)` and unwrap it with `Redacted.value` only where plain text is required. Read an optional one through `Config.option`. An integration's secrets live on each instance's `credential`. Keep secrets out of pages, logs, chat and source.
- The theme is a runtime setting: Settings → Organization → Appearance, or `ctx.settings.set_theme`. Never add theme CSS or scripts to a page. A template that starts with another theme seeds one `sys_config` row with the key `theme`.

## Apps and pages

- An app is `src/app/<app>/+app.ts` with one `+<page>.page.svelte` for each entry of `pages`, in navigation order. A folder holds `+app.ts` or `+group.ts`, never both. Navigation across pages is `pages`, never tabs.
- Every surface names the policies that reach it, and each page types `ctx` for them: `norbital-platform` → `references/approvals-and-policies.md`.
- `banner` is a workspace asset of about 1600×800 with its subject centred. Keep `assets/` small, give nothing in it a name that starts with a dot, which is never served, and load heavy models and WASM from a public CDN at a pinned version.

## Public and external sites

- A public app runs as an anonymous `sys_user` holding its `'visitor'` policies alone. Grant `create` on submissions and narrow queries of published or own rows, and nothing wider. A visitor starts only a `mode: 'call'` automation that names the policy in `starters`, and gets its declared output, never a whole `row`.
- Scope a visitor's own rows by a `sys_user` ref that defaults to `{ var: 'actor.id' }`. Signing in moves them to the member.
- An external member gets `'external'` policies through the self sign-up that `signup` declares: `via`, `policies`, `party` with a `match` field only staff can write, and `challenge: true` on a public page. An invitation alone gives an external person none of them. Where sign-up only opens a portal, its policy has `grants: {}`. Scope their rows by `actor.party` or `actor.phone`. Grant narrow queries and writes, never delete.
- An app that needs `location`, `location:background`, `notifications` or `camera` lists it in `requires`, and the platform asks before its pages open. Never build that screen.
- `portal: true` on a page shows that page on its own under the account menu. `embed` lists the origins that may frame it. Framing never grants data.
- Public, external and shared apps render on the server first. Read filters from `ctx.location`, keep device work and writes on mount or in handlers, and import no server module. `ctx.file_url` keeps a file's authority.

## Kiosks

- `shell: 'kiosk'` renders at `/kiosk/<name>/<page>` and applies its own `'kiosk'` policies, to administrators too. `launchers` names the member policies that may open it. A kiosk for anyone declares `audience: { public }` in place of `policies`, and holds those `'visitor'` policies, for a signed-in member too. Grant narrow queries and writes, never delete.
- A page of a kiosk declares no `policies`: every page opens to the policies the kiosk itself names, and the check refuses one that says otherwise. A page for fewer people belongs in another app.

## Record views

- `+representation.svelte` takes `{ ctx, view }` inside `RecordShell`; without one the shell renders the fields. Open a record with `ctx.open(model, id)`, and create with `RecordShell` `mode="create"`. Never import a role module.
