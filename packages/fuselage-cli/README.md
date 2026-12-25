# `@norbital-ai/fuselage-cli`

What a workspace author runs: the compiler, the `fuselage` command and the test kit. A workspace takes it as an exact
devDependency at its `@norbital-ai/fuselage` release (`fuselage templates lock` writes it from that release's
`toolchain.json`). It never enters a release, and no host loads it at run time.

```sh
bun add --exact @norbital-ai/fuselage
bun add --exact --dev @norbital-ai/fuselage-cli
bunx fuselage check
bunx fuselage build
bunx fuselage test
```

| Command                                                 | What it does                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `fuselage sync`                                         | evaluates the declarations and writes their types into `.norbital/`            |
| `fuselage check`                                        | every author error and type error; run it before a commit                      |
| `fuselage test [dir] [vitest args…]`                    | the workspace's own tests                                                      |
| `fuselage build`                                        | the release under `.norbital/`, and the next migration when the schema changed |
| `fuselage dev`                                          | serves with the workspace's host file, or builds on save for a local platform  |
| `fuselage seed --bank=<dir>`                            | private demo rows, through the workspace's `seed/+seeder.ts`                   |
| `fuselage platform <dir>`                               | the browser layer a host shares between builds                                 |
| `fuselage templates check\|lock\|test\|verify\|publish` | a template repository's CI, from its root                                      |

Every flag is in the [API reference](https://norbital.ai/docs/api-reference). `@norbital-ai/fuselage-cli/test` is the test kit:
`TestWorkspace.layer(options)` and the Effect Vitest helpers. Guest code runs on the kit's own runner.

## How it builds

The compiler bundles Fuselage's own modules (the shell, the page SDK, the declaration edge) from the `@norbital-ai/fuselage` it
resolves; in the oss checkout, running from source, it bundles Fuselage's source beside it. Its view of Fuselage's internals is
`@norbital-ai/fuselage/tooling`, which is not an API.

`fuselage check` bundles and validates the runtime without the release build's second compression pass.
Builds cache the SDK browser layer under `.norbital/cache/platform-layer`, keyed by the exact lockfile,
compiler location and local overlay stamp; workspace pages and import boundaries are rebuilt and validated.
Source-mode compiler development bypasses this cache.

## Testing and diagnostics

`fuselage test` installs the offline guard in the test process and its Node workers. A blocked request fails the run even when a test handles the error. Inject a provider or start a test-owned listener on a fresh port and close it in the test scope. Browser runners need their own request routing. For a custom Node runner, preload `@norbital-ai/fuselage-cli/test/offline` and preserve inherited `NODE_OPTIONS`.

A long suite runs in parts: `fuselage test --list` prints its files as a JSON array, `fuselage test . <files…>` runs those, and `--results=<file>` appends one JSON line as each file finishes, so a run that is stopped keeps what it finished. `TestFileResult` of `@norbital-ai/host-api` decodes a line; a named file without one did not finish.

Use `yield* t.fail_next_read(['items'], 'temporarily unavailable')` with a TestWorkspace to fail the next matching read. Other roots and other workspaces continue normally. Test both the refusal and a retry.

The compiler identifies reads or writes repeated per row, including Effect iterators. Collect keys, read them together with an `in` filter, and write the rows in one call, or one `ctx.transaction` for an atomic group. A lookup over a group of keys is supported.

For signed seed delivery, pass the full operations URL through `--target`, or pass an origin and set `NORBITAL_OPS_PATH` to the host's path. Provide `--tenant` alongside the target. Redirects are refused.

## Shell icons

The internal client bundles Lucide icons named in the platform, launcher and page files. The compiler collects literal names from the platform chunks once and caches the list with the layer. Dynamically supplied icons and other icon sets still use the configured Iconify lookup. Rebuild a prepared platform layer with the matching CLI when upgrading.
