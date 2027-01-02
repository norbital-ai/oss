# `@norbital-ai/fuselage-cli`

What a workspace author runs: the compiler and the `fuselage` command. A workspace takes it as an exact
devDependency at its `@norbital-ai/fuselage` release (`fuselage templates lock` writes it from that release's
`toolchain.json`). It never enters a release, and no host loads it at run time.

```sh
bun add --exact @norbital-ai/fuselage
bun add --exact --dev @norbital-ai/fuselage-cli
bunx fuselage check
bunx fuselage verify
bunx fuselage build
```

| Command                                           | What it does                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `fuselage check`                                  | every author error, SQL proof and row certificate, and type error; run it before a commit    |
| `fuselage verify [dir] [--spec=<name>]`           | auto-synthesized manifest laws + bounded `src/service/**/+verify.tla.ts` formal verification |
| `fuselage build`                                  | the release under `.norbital/`, and the next migration when the schema changed               |
| `fuselage dev`                                    | serves with the workspace's host file, or builds on save for a local platform                |
| `fuselage seed --bank=<dir>`                      | private demo rows, through the workspace's `seed/+seeder.ts`                                 |
| `fuselage platform <dir>`                         | the browser layer a host shares between builds                                               |
| `fuselage templates check\|lock\|verify\|publish` | a template repository's CI, from its root                                                    |

Every flag is in the [API reference](https://norbital.ai/docs/api-reference). `@norbital-ai/fuselage-cli/verify` exports the
formal verification helpers (`makeTlaTsBackend`, `verifyManifest`, `lintVerifySpec`, `lintPureKernel`,
`lintServiceVerifyCoverage`, `scanNondeterminism`), while pure value types and CAS table primitives (`getRow`, `putRow`,
`atomicUpdate`) live in `@norbital-ai/fuselage/pure`.

## How it builds

The compiler bundles Fuselage's own modules (the shell, the page SDK, the declaration edge) from the `@norbital-ai/fuselage` it
resolves; in the oss checkout, running from source, it bundles Fuselage's source beside it. Its view of Fuselage's internals is
`@norbital-ai/fuselage/tooling`, which is not an API.

A workspace's own code runs in its check, build and verify: its declarations, its seeder, its specs, and the PostCSS and
Tailwind plugins it names. A platform gives each workspace's jobs a machine of their own, from which nothing of another
workspace or of the platform is reached; do the same before you build source you do not trust.

`fuselage check` bundles and validates the runtime without the release build's second compression pass.
Builds cache the SDK browser layer under `.norbital/cache/platform-layer`, keyed by the exact lockfile,
compiler location and local overlay stamp; workspace pages and import boundaries are rebuilt and validated.
Source-mode compiler development bypasses this cache.

## Formal verification and diagnostics

`fuselage check` proves every declared query and policy `where` predicate against PostgreSQL `EXPLAIN` on the scratch
migration replay database. On that database it then certifies the workspace over a few made-up rows a table, in
transactions that are rolled back:

| Refusal                | What failed                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `proof/sql-answer`     | a declared query, as one of its policies reads it, returns other rows than the read means                    |
| `proof/sql-plan`       | at 100,000 rows a table, PostgreSQL would read whole a table the query reaches only by key                   |
| `proof/sql-write`      | an update's statement writes more than the update says, or keeps no history row                              |
| `proof/migration-rows` | a new or edited migration file removes rows, or changes a column, that none of its steps names (see `store`) |

The certificates run when the schema, queries, policies or triggers changed, and are skipped otherwise.

`fuselage verify` checks universal manifest laws (state reachability, policy liveness,
unguarded write-trigger cycle detection) and exhaustively model-checks every colocated `src/service/**/+verify.tla.ts` (and `+*.verify.tla.ts`) specification.
A spec also fails (`verify/spec-failed`) when an action throws or an exported function is never called.
A `--spec` that no spec's path contains fails the run (`verify/no-such-spec`).

For platform Vitest suites, preload `@norbital-ai/fuselage-cli/test/offline` with `bun --preload`.
A blocked request fails the run even when a test handles the error. Inject a provider or start a test-owned listener on
a fresh port and close it in the test scope.

The compiler identifies reads or writes repeated per row, including Effect iterators. Collect keys, read them together with an `in` filter, and write the rows in one call, or one `ctx.transaction` for an atomic group. A lookup over a group of keys is supported.

For signed seed delivery, pass the full operations URL through `--target`, or pass an origin and set `NORBITAL_OPS_PATH` to the host's path. Provide `--tenant` alongside the target. Redirects are refused.

## Shell icons

The internal client bundles Lucide icons named in the platform, launcher and page files. The compiler collects literal names from the platform chunks once and caches the list with the layer. Dynamically supplied icons and other icon sets still use the configured Iconify lookup. Rebuild a prepared platform layer with the matching CLI when upgrading.
