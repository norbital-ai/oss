# Verbs, seeds and migrations

Author `src/`, `seed/`, `assets/` and the SQL under `migrations/`. The compiler owns `.norbital/`: never edit or commit it.

## Verbs

- `fuselage check`: types, declarations, pure services, seeds, migration replay, and the proofs of every query, policy and write. No `as` except `as const`, and no `!`. In Foundry: `workspace_diagnose`.
- `fuselage verify`: state, policy and trigger laws, and every spec under `src/service/`. In Foundry: `workspace_verify`.
- `fuselage build`: the release, its seed packs and the next migration. `fuselage dev` rebuilds as files change.
- Exit codes: 0 passed, 1 an error in the source, 2 a fault of the tool.
- Never add `schema.ts`, a second `workspace.ts`, barrel files, a Vite or Svelte configuration, SvelteKit routes, `$lib`, `$app/*` or a build script.

## Seeds

- `seed/public/**/<model>.json` holds the starting rows, with `assets.json` and `assets/**` for their files. `seed/+seeder.ts` maps a private bank for `fuselage seed`. Never copy private or customer rows into `seed/`, a spec or any other source.
- Seeds load without callbacks or approvals. They may hold teams, members of those teams, business records and unpaired connections. Never seed envoys, credentials or API keys.

## Migrations

- The manifest is the schema. Generate the next migration, edit it, and commit the SQL, `snapshot.json` and `migrations.lock.json` together. Never change an applied migration or a live database by hand.
- A file runs in one transaction within 20 s, and a statement within 15 s. Make every data step idempotent.
- A rename keeps its data through `was`. A destructive step needs `-- accept: <step>`. A statement that removes rows goes in its own `-- step data:<table> (data)` with `-- accept: data:<table>` on the next line, and a step changes only the columns it names.
- `-- check: <name>` before a `SELECT` of violations stops the migration when it returns a row.
- Squash the history (`squash` in `workspace_preview`, or `fuselage build --squash=<name>`) only once every database has run all of it: one that missed a replaced file is refused.
