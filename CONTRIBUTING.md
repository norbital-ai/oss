# Contributing

Install Node.js 26+ and Bun 1.4 (the workspace pins `bun@1.4.1`), then run:

```sh
bun install
bun run check
```

`bun run check` builds the package graph, runs lint, tests, script tests, and
`publication:check` — the archive inspection every package change must pass, which also installs
the packed archives in a clean graph and imports every export. The three product packages share the
workspace release version; each shared package keeps its own and takes a new one when its bytes change
([RELEASING.md](RELEASING.md)). Package changes merge only after `bun run publication:check`; the release
workflow publishes each version not yet on the registry and fails on different bytes at an occupied one.

`bun run --cwd packages/fuselage bench:resources` runs the live resource benchmark (`packages/fuselage/bench`)
and judges it against `bench/budget.json`: database statements, live bytes and frames exactly, CPU
and p95 in reference units. The `Resources` workflow runs it on a runner of its own, and the CPU and
p95 ceilings are set from that runner's medians: a laptop's ratios run lower. A change that
moves a count moves the budget in the same commit, with the reason; `tests/resources.integration.test.ts`
asserts the counts without timing.

Fuselage lint uses the installed native compiler for its TypeScript test corpus. `bun run types:compat`
checks that same corpus with TypeScript 6. `bun run check` includes this gate, cached through the existing Turbo
dependency graph.
Svelte checks and declaration builds continue using TypeScript 6.

Keep package-specific architecture and usage documentation inside the owning package. Put the
entry point in that package's README and deeper material in a package-local `docs/` directory.
Cross-package release contracts belong under [`release/`](./release/README.md).

## Changing a template

Templates are **not** authored here. They live in their own repositories —
[`norbital-ai/templates`](https://github.com/norbital-ai/templates) for the public ones, which the
website advertises automatically, and `norbital-ai/templates-private` for the ones it should not.
Each repository carries its own `templates:check` and `templates:lock`, and its CI is the only place
template releases are built and uploaded from.
