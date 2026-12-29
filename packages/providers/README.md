# `@norbital-ai/providers`

The integration, chat, push and inference providers a Fuselage host registers. A workspace names a driver (`whatsapp`,
`http`, `sqlserver`); the host decides which providers serve it. Shared Node and Bun 1.5 host ports (including
`BunSqlDb`, `PgliteDb`, and the `node:vm` guest runner) live in `@norbital-ai/host-api/node`.

```ts
import { drivers } from '@norbital-ai/providers';
```

Entries:

- `@norbital-ai/providers` — `default_providers()` (WhatsApp Web/Twilio, Telegram, Slack, Discord,
  WeChat, IMAP/SMTP mailbox, Google Calendar, MCP servers, and every platform under `src/chat/`), OAuth
  helpers and the shared HTTP answer decoding; `drivers()` also includes guarded HTTP and SQL Server adapters.
  `push()` and `apns()` deliver notices through Web Push and Apple Push Notification service
- `@norbital-ai/providers/abi` — the provider ABI and `to_drivers()`
- `@norbital-ai/providers/simulator` — `simulatedProviders()` and `startSimulator()` for running WhatsApp, Telegram and simulated-chat providers against the local channel simulator
- `@norbital-ai/providers/openrouter` — OpenRouter chat and embeddings
- `@norbital-ai/providers/openai` — OpenAI-compatible streamed chat, independent of the workspace engine
- `@norbital-ai/providers/web` — public web pages, and the text of a PDF, Word, Excel or text file, each parsed in a
  worker of its own
- `@norbital-ai/providers/errors` — shared provider failures

Each integration instance pairs with its own account and seals its credentials on the host; the
package reads no host environment. `@whiskeysockets/baileys` is an optional dependency of the
WhatsApp Web provider, and each chat platform's own SDK is an optional peer, loaded on first use.

## MCP servers

The `mcp` provider (`src/mcp/`) serves both the shared workspace `mcp` integration (added under `/workspace/connection/mcp`, workspace-owned `owner: null`) and the member-scoped `personal_mcp` integration (added under `/personal/connection/mcp` when enabled by `AgentSettings.personal_mcp`, `owner: <member>`). No source declares an MCP server. It speaks streamable HTTP through the official `@modelcontextprotocol/client`.

- **Sign-in.** A server that asks for none connects at once. One that takes a key stores it sealed. One that uses OAuth
  is discovered from its address (RFC 9728 and 8414) and signed in with PKCE. The provider names itself, in this
  order: the host's own client for a known issuer, a client the administrator typed in, the client metadata document
  the host serves at `MCP_CLIENT_METADATA_PATH` (`mcp_client_document`), then dynamic registration.
- **Scope.** A workspace `mcp` instance holds one shared sign-in used across permitted policies; a `personal_mcp`
  instance holds one member's private sign-in for their own interactive Norbius sessions only. Both are sealed in the
  connection's own state.
- **Tools.** A tool is offered only after an administrator (workspace) or the owning member (personal) has seen its
  definition. A changed definition keeps the seen one and asks again; a new tool stays off. The list is read again once
  a day, on use.
- **Unpairing** revokes the tokens where the server offers revocation.

Embedding hosts bind `open_ai_embeddings`'s `files(key, max)` to their tenant-scoped file reader.
The engine sends stored-file metadata; the provider loads each batch in the host, so image bytes
never enter the workspace's guest. Inline file bytes remain available for host-supplied inputs. File reads
share the embedding call's cancellation and propagate their original failure.
