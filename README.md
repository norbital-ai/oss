# Norbital OSS

The open-source half of [Norbital](https://norbital.ai): Fuselage (the framework a business workspace is written in and
the engine that runs it), its UI kit, and the shared libraries and service a host needs.

- **Writing a workspace?** Start from a template in [norbital-ai/templates](https://github.com/norbital-ai/templates)
  and the [documentation](https://norbital.ai/docs).
- **Hosting one yourself?** [`@norbital-ai/fuselage-server`](./packages/fuselage-server) is a complete example host.
- **Changing a package?** [CONTRIBUTING.md](./CONTRIBUTING.md), then [RELEASING.md](./RELEASING.md).

## What is here

| Directory                                                | What it is                                                                                                                                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/fuselage`](./packages/fuselage)               | `@norbital-ai/fuselage`: declarations, page SDK, shell client, protocol and engine                                                                                                    |
| [`packages/fuselage-cli`](./packages/fuselage-cli)       | `@norbital-ai/fuselage-cli`: the compiler, the `fuselage` command (`check`, `verify`, `build`, `dev`), formal verification backend, and platform test kit (a workspace devDependency) |
| [`packages/fuselage-server`](./packages/fuselage-server) | `@norbital-ai/fuselage-server`: an example untethered host, one workspace's release from one process                                                                                  |
| [`packages/host-api`](./packages/host-api)               | `@norbital-ai/host-api`: the versioned contract between a host and a release, with shared Bun/Node ports (`BunSqlDb`, `PgliteDb`, `node:vm` guest runner) at `/node`                  |
| [`packages/providers`](./packages/providers)             | `@norbital-ai/providers`: the integration, chat and inference drivers a host registers                                                                                                |
| [`packages/store`](./packages/store)                     | `@norbital-ai/store`: schemas as values, and the SQL every read, write and migration emits                                                                                            |
| [`packages/ui`](./packages/ui)                           | `@norbital-ai/ui`: Svelte views, inputs, layout and design tokens                                                                                                                     |
| [`packages/app-shell`](./packages/app-shell)             | `@norbital-ai/app-shell`: the native iOS and Android shell and the `norbital-app` command                                                                                             |
| [`services/convert`](./services/convert)                 | Norbital Convert: documents to PDF or Office files, and files to HTML or JSON, over HTTP                                                                                              |
| [`skills`](./skills)                                     | The authoring and platform guides that agents read; they compile into Fuselage's docs                                                                                                 |
| [`changelog`](./changelog)                               | One entry per product release                                                                                                                                                         |

Each package's README and `docs/` sit beside its code. The API reference is generated from the source's doc comments by
Fuselage's build, published as `@norbital-ai/fuselage/docs` and rendered at
[norbital.ai/docs/api-reference](https://norbital.ai/docs/api-reference).

## Development

Needs Bun 1.5.0 or newer (no separate Node.js runtime required). Bun installs packages, builds, lints, runs tests, and drives `tla-ts` formal verification.

```sh
bun install
bun install --cwd services/convert
bun run check
```

## License

Licensed under the [GNU Affero General Public License v3.0](./LICENSE). If you modify Norbital OSS and make it available
to users over a network, AGPLv3 requires you to offer those users the corresponding source code.
