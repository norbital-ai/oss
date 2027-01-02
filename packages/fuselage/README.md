# `@norbital-ai/fuselage`

Fuselage is the framework a Norbital workspace is written in, and the engine a host runs it with. A workspace is a source
tree of `+`-files: models, policies, automations, integrations and pages. The `fuselage` command
([`@norbital-ai/fuselage-cli`](../fuselage-cli), a devDependency) checks it, formally verifies it and builds it into a release, and a
host serves that release.

```sh
bun add --exact @norbital-ai/fuselage
bun add --exact --dev @norbital-ai/fuselage-cli
bunx fuselage check
bunx fuselage verify
bunx fuselage build
```

Most workspaces start from a [template](https://github.com/norbital-ai/templates), which has this set up.

## Entries

For workspace source:

- `@norbital-ai/fuselage`: the declaration functions and their types.
- `@norbital-ai/fuselage/errors`: typed failures and refusals.
- `@norbital-ai/fuselage/pure`: zero-dependency pure value types, exact BigInt decimal arithmetic, calendar dates/instants,
  and CAS table primitives (`getRow`, `putRow`, `atomicUpdate`) for `src/service/` modules and colocated TLA+ verify specs.
- `@norbital-ai/fuselage/page`: a page's context types, the connection components (`Connections`, `IntegrationCard`,
  `IntegrationSetup`) with their state helpers, and `file_ref`.

For hosts and tools:

- `@norbital-ai/fuselage/host-api`: this release's `HOST_API`, the one value a host takes from a release.
- `@norbital-ai/fuselage/engine`, `/artifact`, `/protocol`: the engine, the release reader and the wire contracts.
- `@norbital-ai/fuselage/docs`: where the package keeps the API reference and the skills in [`skills/`](../../skills) as data.
- `@norbital-ai/fuselage/tooling`: internals `fuselage-cli` builds on; not an API.

The package carries no compiler, command or guest runner.

## Read more

- [Documentation](https://norbital.ai/docs) and the [API reference](https://norbital.ai/docs/api-reference), generated from
  the doc comments on these exports.
- [`skills/`](../../skills): the authoring guides agents use, readable by people too. Start with `fuselage-primer`.
- [`@norbital-ai/fuselage-server`](../fuselage-server): run a workspace on your own host.
