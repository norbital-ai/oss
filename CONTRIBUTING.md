# Contributing

Install Bun 1.5.0 or newer, then:

```sh
bun install
bun install --cwd services/convert   # its own dependency graph; the lint and the suite use it
bunx playwright install chromium     # the browser tests
bun run check
```

`bun run check` runs every gate, in this order. Each is a script of its own:

| Script                      | What it proves                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `bun run lint`              | every package's type check, then the test lint and the type-assertion lint over packages and scripts |
| `bun run types:compat`      | Fuselage's tests also type-check on TypeScript 6 (its lint uses the native compiler)                 |
| `bun run test`              | one Vitest run over every package; `bun run test packages/ui` narrows it                             |
| `bun run build`             | every package builds                                                                                 |
| `bun run publication:check` | each packed archive is complete, installs in a clean graph, and every export imports                 |

A decision is proved by the spec beside its kernel: a pure `src/**/<name>.kernel.ts`, and a `<name>.verify.tla.ts` that calls
every function the kernel exports and fails when the decision is broken. SQL is written in `src/**/*.sql.ts` builders with
`*.verify.sql.ts` cases, which PostgreSQL describes and never runs. Both run with `bun run test`. A test is for what a spec
cannot show; it is stateless, sets no timeout and opens no database.

Package changes merge only after `publication:check`. A change to a published package needs a version and a changelog
entry: [RELEASING.md](RELEASING.md).

`bun run --cwd packages/fuselage bench:resources` runs the live resource benchmark (`packages/fuselage/bench`) and judges it
against `bench/budget.json`: database statements, live bytes and frames exactly, CPU and p95 in reference units. The
`Resources` workflow runs it on a runner of its own, and the CPU and p95 ceilings come from that runner's medians: a
laptop's ratios run lower. A change that moves a count moves the budget in the same commit, with the reason.

Keep a package's documentation inside it: the entry point in its README, deeper material in its `docs/` directory.
`skills/` holds what agents read; follow `skills/skill-authoring/SKILL.md` there.

## Changing a template

Templates are authored in their own repositories: [norbital-ai/templates](https://github.com/norbital-ai/templates) for the
public ones, which the website lists automatically, and `norbital-ai/templates-private` for the rest. Their CI builds and
uploads template releases.
