# `@norbital-ai/fuselage`

Fuselage is the workspace framework: what a workspace declares with and what hosts load — declarations, page SDK,
shell client, protocol and the engine. A workspace is a source tree of `+`-files; the `fuselage` CLI
([`@norbital-ai/fuselage-cli`](../fuselage-cli), a devDependency) checks it, builds it and tests it, and a host serves the
resulting artifact. This package carries no compiler, CLI, test kit or guest runner.

```sh
bun add --exact @norbital-ai/fuselage
bun add --exact --dev @norbital-ai/fuselage-cli
bunx fuselage check
bunx fuselage build
bunx fuselage test
```

Entries:

- `@norbital-ai/fuselage` — declaration functions and types
- `@norbital-ai/fuselage/errors` — typed runtime failure and refusal classes
- `@norbital-ai/fuselage/page` — page context types, device/file helpers, connection UI components (`Connections`, `IntegrationCard`, `IntegrationSetup`), and connection state helpers (`decodeStoredStatus`, `resolveConnectionState`)
- `@norbital-ai/fuselage/engine`, `/artifact`, `/host-api`, `/protocol` — host-side runtime contracts (agent runtime under `src/engine/agent/`: turn loop, tool calls, I/O, lifecycle, messages, queue, tools)
- `@norbital-ai/fuselage/docs` — the API reference and authoring skills as data (the agent's `skill` tool reads the compiled skills)
- `@norbital-ai/fuselage/tooling` — internals fuselage-cli builds on; not an API

The API reference, generated from the TSDoc on these exports, is published as `@norbital-ai/fuselage/docs` and rendered at
<https://norbital.ai/docs/api-reference>.

## Lifecycle and recovery

Page queries expose `state.status`. The first read is `initial`, a seed being checked is `refreshing`, and a confirmed value is `success`. A `failure` carries its error and the previous value as an Effect Option. Label retained results while they are stale.

Remote read syncs can opt into `report_observation`. Read `sys_integration.status.observed['<model>.sync.<sync>']` for the last complete observation, including polls that changed no rows. An absent value means the feed has no confirmed observation. The default avoids idle status writes.

Approval pages scan in stable order until enough eligible requests are found. Creation, update and deletion callbacks process up to 1,000 changes per invocation, including when the engine invokes them again with `ctx.approving`. Limit reads to the keys in that invocation. A chunk is not the whole import. All carried writes still join the same decision. A refusal in any chunk leaves the request pending. Decisions and restoration remain atomic. Audit recovery reads up to 200 receipts per page with up to eight concurrent detail lookups. An unknown outcome stays pending. Reconcile the identity, outcome and time before acknowledging a receipt.
