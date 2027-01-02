# `@norbital-ai/fuselage-server`

An example host for running one Fuselage workspace yourself: one process serves the workspace's built release on your own
database, files, mail and AI. Use it as it is, or as the model for a host of your own. A workspace with no host file is
Norbital's platform to serve.

## Run it

1. Beside the workspace, install `@norbital-ai/fuselage-server`, `@norbital-ai/host-api`, `@effect/platform-node`, and
   `effect` on Node 26+ or Bun 1.5+. At boot, `fuselage-server` automatically binds native `Bun.serve` on Bun and
   `node:http` (`@effect/platform-node/NodeHttpServer`) on Node/Deno with zero per-request overhead (or pass a custom
   `httpServer` layer to `ServerLive`). `FUSELAGE_PGLITE_DIR` works identically on Node 26 and Bun 1.5; for external
   PostgreSQL (`FUSELAGE_DATABASE_URL`), the example host uses built-in `Bun.SQL` on Bun, and on Node/Deno you can pass
   any Postgres `RawDb` adapter to `tenant_db_port(rawDb)`.
2. Copy [`example/norbital.host.ts`](example/norbital.host.ts) to the workspace root and set the `FUSELAGE_*` variables its
   header lists. They belong to that file: Fuselage and this package read none of them, except `FUSELAGE_DRAFT_DIR`, a draft
   workspace directory to expose.
3. Run `fuselage build`, then `fuselage-server` (via `bunx`, `pnpm exec`, `npx`, or `yarn`).

`fuselage-server [workspace]` serves `<workspace>/.norbital/bundle` with `<workspace>/norbital.host.ts`:

| Flag                    | Default                        | What it does                                                |
| ----------------------- | ------------------------------ | ----------------------------------------------------------- |
| `--artifact=<dir>`      | `<workspace>/.norbital/bundle` | the built release to serve                                  |
| `--host=<file>`         | `<workspace>/norbital.host.ts` | the host file                                               |
| `--listen`, `--port`    | `127.0.0.1`, `3100`            | where it listens                                            |
| `--trust-proxy=<cidrs>` | none                           | the proxies whose `x-forwarded-for` is believed             |
| `--founder=<address>`   | none                           | makes this address the workspace's first administrator      |
| `--seed=<pack>`         | none                           | loads a pack of the release (`base`) into an empty database |

`fuselage dev` loads the same host file and makes the same calls, with pages hot-reloaded from source.

## The host file

It default-exports its `Facilities` (`@norbital-ai/host-api`, `satisfies Facilities`) and may export `serving` (`Serving`:
integration providers, OAuth apps, converter, record printing, host tools, geocoder, web reader, shell badge and push key,
and `close`). The example composes this package's adapters with `host(settings, database, options)` from
`@norbital-ai/fuselage-server/host`, the package's only library entry. Shared ports and providers come from their own
packages.

Activation refuses a release whose recorded needs the host file leaves `off`, naming each one. Nothing is guessed from the
origin, and no endpoint has a default.

## How it runs a release

Like any host, it depends on the Host API and never on Fuselage: it loads the workspace's installed `@norbital-ai/fuselage`
and drives it only through `HOST_API`. It verifies the release, branches and migrates the database, opens integration links,
activates the workspace, then runs the deadline and cron clocks. `SIGTERM` or `SIGINT` closes it, and the host file's
`serving` with it.

Guest code runs on `node_guests()` (`@norbital-ai/host-api/node`): `node:vm` contexts in this process, metered against each
session's CPU budget. They have no memory cap and are no security boundary, so serve only source you trust.

## Migrations

Schema changes ship as committed files in `migrations/`: editable SQL, `snapshot.json` and `migrations.lock.json`.
`fuselage build` writes and replays them, and adds the definitions they leave to the release (`physical.json`). Accept a
destructive step with `-- accept: <step-id>` inside its block, and put a statement that removes rows in its own `-- step data:<table> (data)` block with `-- accept: data:<table>`. At start the server applies the pending files in order and records each checksum. Changed history, an unverified
snapshot or a destructive step with no acceptance line refuses to start, and no flag overrides it. An applied file is never
edited: a later change needs a new migration.

## Integrations

- `drivers()` from `@norbital-ai/providers` lists the providers: conversation, calendar, guarded `http` (under the
  definition's base URL) and `sqlserver`. `to_drivers` from `@norbital-ai/providers/abi` adapts them to the host contract.
- An administrator, or whoever may update the connection, picks its provider and enters its credentials in the workspace.
  They are sealed per connection with the host's `keys`; none comes from the environment.
- A connection's webhook is `/hooks/integration/<instance>`, and paths under it. Every OAuth sign-in returns to
  `<public URL>/hooks/oauth/callback`: register that URI once. Gmail and Google Calendar share the host's Google application
  (`serving.oauth`) when the workspace declares none.
- Connections reopen at start, and again when their configuration changes.
- An MCP server is a connection too, added by its address. For a server that takes a client by its address, this server
  answers `<public URL>/hooks/oauth/client.json` with its client metadata document; it is used when the public URL is
  https, and dynamic registration otherwise. GitHub's (`https://api.githubcopilot.com/mcp/`) takes neither: register a
  GitHub App with the callback above and give its client as `serving.oauth.github`, or an administrator types one in.
  The clients in `serving.oauth` serve only their vendor's own servers (`*.googleapis.com`, `*.githubcopilot.com`): any
  other server that asks for that vendor's sign-in needs a client typed in for it.

## Notices, logs and audit

- Inbox notices reach a device by its subscription's `kind`: `web` sends web push with the host's VAPID keys, `apns` sends to
  iOS apps over HTTP/2 with a provider token per Apple team. A device the service reports gone is deleted.
- Sign-in codes and invitations go by this package's Resend and Twilio adapters.
- Runtime events are log lines of JSON; the last 10,000 can be queried from memory.
- The audit trail is a PGlite database in a directory of its own. `bun run migrations:audit` verifies its migrations
  (`src/audit/standalone`, `src/audit/scoped`), and `--write` records new proofs.
- The print browser loads the workspace's own address alone; any other request of a printed page is blocked.
- The web reader takes HTTPS pages only, pins each checked DNS answer, refuses private and reserved networks, follows at most
  five checked redirects and stops after thirty seconds.
