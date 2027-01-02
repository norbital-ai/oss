# `@norbital-ai/host-api`

The versioned contract between a host (Norbital's platform, [`fuselage-server`](../fuselage-server) or your own) and a Fuselage release. A host depends on this package and never on Fuselage's engine; a release's Fuselage depends on it and answers it.

A release declares the version it speaks. A host checks it with `supports(version)` against `SUPPORTED_HOST_API_VERSIONS`, then drives every version as the current `HostApi` through a `HostProtocolRegistry`: one `HostProtocolAdapter` per supported version, checked at compile time to leave none out.

Entries:

- `@norbital-ai/host-api` — the versions and their registry types, `HostApi`, the facilities and ports a host supplies, boundary Schemas, errors, SQL wire helpers, the System 1 and Norbital Convert adapters, and the two readings every host shares: `zoned_cron` of a workspace's cron and `model_input` of a tool call's input
- `@norbital-ai/host-api/node` — shared Node and Bun 1.5 port implementations (including `BunSqlDb`, `PgliteDb` and `node_guests`) and signed host operations; each of its files is an entry too (`/node/s3`, `/node/search`, `/node/images`)
- `@norbital-ai/host-api/node/guest-hooks` — Node module-loader hooks for confined guest execution
- `@norbital-ai/host-api/wasm-guests` — runtime-agnostic QuickJS-NG WebAssembly guest runner (`wasm_guests`) with zero Node/Bun imports, enforcing memory limits, stack limits, and CPU budgets across Bun, Node.js, Deno, Cloudflare Workers, and browsers

## Host file lifetime

`load_host` acquires a host file in the current Effect scope. The scope runs its optional `serving.close` when the server stops. A later load of the same file evaluates its entry module again. Allocate connections and runtimes in that entry or in a factory it calls. Imported dependencies keep their usual module cache.
