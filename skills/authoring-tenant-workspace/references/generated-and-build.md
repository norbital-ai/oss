# The `fuselage` verbs, seeds and migrations

Author `src/` (including `src/service/**/+service.ts` and `+verify.tla.ts`), `seed/`, `assets/`; compiler owns `.norbital/` (never edit or commit; authored `tsconfig.json` only extends `.norbital/tsconfig.json`).

## Verbs & build

- `fuselage check` (discover, names, bundle, evaluate twice deterministically, manifest, seed decode, schema, SQL/policy `EXPLAIN` proofs, row certificates (`proof/sql-answer`, `proof/sql-plan`, `proof/sql-write`, `proof/migration-rows`), service purity/determinism, type check + assertion lint: no `as` except `as const`, no `!`), `fuselage verify` (manifest reachability, policy liveness, verb-typed write-trigger acyclicity, export coverage, and bounded colocated `verify`-role model checking under `src/service/**`), `fuselage build` (bundle, source, seed packs, digests, next migration — the host's gate), `fuselage seed --bank=<dir>`, `fuselage dev` (`--tethered` or `--host=<file>`). Exit: 0 ok, 1 author error, 2 tool failure.
- Representations/renderers take `ctx` as prop; module init must not start mounted work. SSR pages emit independent browser entries and private server files.
- **Forbidden:** `schema.ts`, `workspace.ts` outside `src/+workspace.ts`, barrels, `vite.config.ts`, `svelte.config.*`, SvelteKit routes / bare `+page`, `$lib`, `$app/*`, custom build scripts.
- Compiled JS/CSS are fingerprinted immutable assets; live cutover closes the old generation and reloads clients (respecting unsaved forms) while discarding old data caches.

## Types in an editor

No file holds the workspace's names: `fuselage check` and Norbius have them from the type service, and an editor evaluates them from the models as they are saved (`.norbital/names.fuselage`; while a model is half written, the last ones stay). It needs an editor on TypeScript 7.1 that may run content mappers, in a workspace where `fuselage check` ran once. VS Code: the TypeScript 7 extension, with `"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "./node_modules/tsrs/tsdk"` in its settings. Any other: the language server `node_modules/tsrs/bin/tsrs --lsp --stdio`, with `runExternalCode: true` in its `initializationOptions`.

## Seeds

- `seed/public/**/<model>.json[.gz]` (+ `assets.json`, `assets/**`) builds the `base` pack; `seed/+seeder.ts` maps private bank trees for `fuselage seed` only. Never copy bank/customer rows into `seed/`.
- Seeds restore without callbacks/approvals. Seed teams (`sys_team`: `id, name, parent, policies`), members (`team` is a seeded team's id) and business records; never seed policies, approval routes, envoys (`sys_envoy`, `sys_envoy_channel`), credentials or API keys. Unpaired `sys_integration` rows (`id, integration, name, owner, active, configuration`) are allowed.

## Migrations

- Manifest is the schema; `fuselage build` generates editable SQL under `migrations/` and verifies full replay. Commit SQL, `snapshot.json` and `migrations.lock.json` together. Never hand-create or edit applied migrations/proofs or live DBs.
- Apply runs one transaction per file under an advisory lock (5s lock wait, 15s statement, 20s call). Destructive steps need `-- accept: <step>`; a statement that removes rows goes in its own `-- step data:<table> (data)` with `-- accept: data:<table>` on the next line, and a step changes only columns it names (else the build refuses: `proof/migration-rows`); `was` preserves renames; `-- check: <name>` + violation `SELECT` fails apply if any row returns; make data steps idempotent.
- `fuselage build --squash=<name>` (or `workspace_preview` `squash`) replaces the whole locked history with one baseline under `migrations/squashes/` and deletes the replaced SQL; `migrations.lock.json` keeps every checksum. Merge every migration to live first: a database that has not run one the squash replaced is refused.
