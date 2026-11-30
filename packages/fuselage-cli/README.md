# `@norbital-ai/fuselage-cli`

Fuselage's tooling: the compiler, the `fuselage` command and the test kit. A workspace takes it as an exact devDependency at
its `@norbital-ai/fuselage` release (`fuselage templates lock` writes it from that release's `toolchain.json`); it never enters
a release, and no host loads it at run time.

```sh
bun add --exact @norbital-ai/fuselage
bun add --exact --dev @norbital-ai/fuselage-cli
bunx fuselage check
bunx fuselage build
bunx fuselage test
```

- `fuselage` — `sync`, `check`, `build`, `test`, `dev`, `seed` on one workspace, `platform` (a host's shared platform layer), and `templates` (`check`, `lock`, `test`,
  `verify`, `publish`) from a template repository root ([API reference](https://norbital.ai/docs/api-reference)).
- `@norbital-ai/fuselage-cli/test` — the test kit: `TestWorkspace.layer(options)` and the Effect Vitest helpers. Guest
  code runs on the kit's own runner.

The compiler bundles Fuselage's own modules (the shell, the page SDK, the declaration edge) from the `@norbital-ai/fuselage` it
resolves; in the oss checkout, running from source, it bundles Fuselage's source beside it. Its view of Fuselage's internals is
`@norbital-ai/fuselage/tooling`, which is not an API.

`fuselage check` still bundles and validates the runtime, but omits the release build's second compression pass.
Builds cache the SDK browser layer under `.norbital/cache/platform-layer`, keyed by the exact lockfile,
compiler location and local overlay stamp; workspace pages and import boundaries are rebuilt and validated.
Source-mode compiler development bypasses this cache.
