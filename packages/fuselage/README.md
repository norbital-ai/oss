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
