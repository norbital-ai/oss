# Agents and integrations

Exact shapes: `IntegrationLiteral`, `Row<'sys_integration'>`, `Row<'sys_envoy'>`, `Row<'sys_envoy_channel'>`. Connected accounts, envoys and MCP servers are runtime rows, never source. Setting one up: `capabilities`.

## Briefs and skills

- `+agent.md` (staff) and `+agent.external.md` (external members) hold only what an end user's Norbius must know of this domain: no authority and no code rules. Invariants for authors go in `src/agent/AGENTS.md`.
- A workspace skill (`src/agent/skill/<name>/+skill.md`, snake_case, with a `description:`) follows `skill-authoring` and is readable by every member. It may bring pure JS and files, 10 MiB in all, without symlinks. Its script runs by `run_js { stored_script }` with `/app` read-only, `/in/<name>`, `/out` for attachments, and the built-ins `fs`, `path`, `buffer`, `process` and `util`. Its `fetch` needs `http: true` for GET and HEAD, or `'send'` for other methods, which the person confirms.
- An agent's own tools are ordinary automations: `agent: 'confirm'` by default, `'never'` to hide one. Policies grant host tools.

## Envoys

- A `sys_envoy` row needs at least one policy. `sys_envoy_channel` rows bind it to workspace conversation accounts that are already connected, each with its own listening `scope` and `group_messages`. Several envoys may share an account: a message goes to the most specific active binding. `active: false` pauses an envoy or a binding.
- A `private` envoy answers a member matched by the account they linked by code, or by their proven phone, email or chat handle, and silently ignores anyone else. `wechat` and `chat` prove no handle, so they admit linked members only, and linking needs **Use for notifications** on the connection. A `public` envoy answers anyone: use it when the senders are not members.
- In a group, or with someone unknown, an envoy holds its own policies alone and `actor.*` is null except `actor.instance`. A known member's direct message adds that member's policies, unless `dm` is `'envoy'`, and never administrator rights.
- An envoy has no confirmation card, so it makes single-row creates and updates only, no delete, of a child row either, and never decides an approval.

## Channels

- A channel integration (`whatsapp`, `email`, `telegram`, `slack`, `discord`, `wechat`, `chat`, or a custom `driver: 'email' | 'chat'`) keeps both sides of its conversations in `sys_conversation` and `sys_message`. Envoys, staff and automations all read them there, and a business record links to a message by an optional ref.
- `listen` on the connection decides what is captured at all, by direct message, group, team, member, handle and exception. `classifier` decides what goes on to envoys and automations: `keep_out` words, then `let_in` words, then a judgement by `guidance`. With `enabled: false` messages are only stored. Both are runtime settings: never author a settings or intake-rules model for them.
- An automation that reads older messages by itself applies the same filter: `classifier_of`, then `classifier_keeps_out` for one message or `classifier_verdicts` for several. It leaves alone those with `addressed` true.
- A platform without a channel of its own takes an `http` integration with a webhook and a sync. A webhook alone does not recover a missed message.
- Send with `ctx.send(<connection id>, payload)`. A message waits in the queue until its account is paired, and one the provider turns away for its rate limit is sent again by itself. Take "sent" from the `sys_message` status or `sent_at`, never from admission to the queue.

## Integrations

- `integration('<name>', spec)` takes a `driver` (`http`, `sqlserver`, `email`, `chat`, `calendar` or one the host registers), typed configuration, credentials and OAuth, a `webhook` (`verify`, `handle`, its own `policies`, keyed by delivery id), `rate`, `test`, and the one timer and change question its syncs share (`every`, `check`).
- `scope` is `'workspace'` for one shared account, or `'personal'` for each member's own. Offer both as two definitions. A member holds at most one account of a personal definition, and it never carries an envoy.
- OAuth returns to `<platform origin>/hooks/oauth/callback`. HTTP paths stay under the declared HTTPS base URL. `http.lend: true` shares a workspace connection with members' host tools. Keep domain logic out of the integration.
- Your own definitions appear under Connections by themselves. A built-in one needs an entry in `+workspace.ts` `connections` (`type`, `title`, `description`) or `personal_connections` (`type`, `policies`).
- The connection's own screen already has its settings, messages, account, log, health and Save. Add only what is special to it: `+settings.svelte` for settings that need explaining (plain choices, names read from the provider, no raw ids or JSON), `+<view>.view.svelte` for a tab, `+integration.svelte` for a pairing that differs. `<Connections />` from `@norbital-ai/fuselage/page` shows a member's own on a page.
- Syncs and freshness: `integration-sync`.

## A connection in code

A connection is its `sys_integration` row, the same in an automation, an effect, a page and a script. Grant its `default` query, and read it by `integration` name and a null `owner`. Never write a status helper.

- **State:** `row.state` is `connected`, `error`, `unpaired` or `paused`. `row.status` holds the account, the error, since when, and what each sync last observed.
- **Use:** `ctx.request(row.id, op)` takes what its driver takes: an HTTP request, a database request, or `{ tool, input }` for an MCP server that lets the run's policies in. A tool that asks a person first fails `Unavailable`, and so does one its server changed, until it is approved again in Settings. A request is also the only live test.
- **Refresh:** `ctx.sync_control(model, sync, { instance: row.id })`. `sync.starters` names who may.
- **Log:** `ctx.logs.list({ connection: row.id })`, in a run whose policies grant `sys_integration` `update`.
- **Going down:** administrators are told already. To act on it, trigger an automation on `sys_integration` whose `state` enters `error`.
- **On a page:** `<ConnectionBadge {ctx} of="<integration>" />` from `@norbital-ai/fuselage/page`, in the page header's actions.

## Proving

A preview has no live links. Put the decoding of a provider's answer in a service and verify it there. Start the sync on live after the merge, and check the connection with `channel_check`.
