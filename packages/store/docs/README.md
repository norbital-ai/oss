# Store

`@norbital-ai/store` declares workspace and host schemas as values and compiles PostgreSQL reads, predicates, DDL, migrations, CEL formulas, and external SQL Server programs. A host owns its connections, transactions, batching, and prepared statements. Compilers return Effects with a tagged `StoreError`; no database driver is installed by Store. (Append-only audit log compilation lives in `@norbital-ai/fuselage-server`.)

## Public surface

- **Catalog & schema specs** (`@norbital-ai/store`, `@norbital-ai/store/catalog`): `SchemaSpec`, `TableSpec`, `FieldSpec`, `catalog_of`, `catalog_for`, and `exposure_of` describe tables, fields, relations, outputs, search/embedding columns, and system columns.
- **Read & predicate compilers** (`@norbital-ai/store`, `@norbital-ai/store/decode`, `@norbital-ai/store/cursor`): `read`, `get`, `aggregate`, `semantic`, `similar`, and `where` decode typed read requests into read IR (`ReadIR`, `ListRead`, `SelectIR`, `Pred`); `compile`, `compile_gets`, `where_sql`, `grant_sql`, and `own_pred_sql` emit parameterized PostgreSQL SQL (`Sql`) and cursor codecs (`encode_cursor`, `total_of`) with row-level `Scope` enforcement. Fuselage lowers every read request (`query({ person: { … }, 'person.company': { fields: ['name'] } })`) through the catalog's read layers of the named output: a `Scope` nests only that output's layers, each scoped by its root's arms (`Scope.rows(path, output)`), while `where` may cross any relation into a readable model through that model's access point.
- **Kinds, variables, labels & CEL formulas** (`@norbital-ai/store/kind`, `/vars`, `/label`, `/formula`): shared field kind definitions, boundary codecs (decimal, date, instant, duration, money, objects, lists, unions, files), expression variables, record label compilers, and CEL computed-column/formula compilation (`computed_expr`).
- **DDL & migrations** (`@norbital-ai/store`): `plan`, `build`, `schema_objects`, `generate`, `generate_incremental`, `generate_squash`, `destroy_namespace`, `verify`, `pending`, `migration_status`, and `migration_guard` compile and verify PostgreSQL schemas, native invariants, and physical-definition proofs.
- **External SQL Server programs** (`@norbital-ai/store/sqlserver`): `SqlServerRequest` decodes qualified reads, bound values/procedure arguments, CDC metadata/pages, and immutable submissions; `compile_sql_server` returns the host's TDS statement or native procedure RPC with bound parameters. CDC projections declare key/columns, filters, decimal/date formats, and a native delete policy, with an inclusive LSN cursor ordering sequence, operation, and key. `insert_once` compiles key/fingerprint checks, transaction lock, UUID header, typed XML children, optional approval procedure, and exact receipt together for serializable host execution. XML attributes use singleton paths required by SQL Server's [value method](https://learn.microsoft.com/sql/t-sql/xml/value-method-xml-data-type).

## Compiled reads and schema invariants

One nested read emits one parameterized SQL statement using bounded correlated subqueries across ordinary refs, inverses, self refs, join tables, and polymorphic refs (one nullable foreign-key column per target, discriminated by `model`). Inline `object`, `list`, and shaped `json` fields store as `jsonb`, support typed scalar paths for filtering, sorting, and expression indexes, and decode through shared kind codecs. Tables may use UUID, text, identity, or declared composite primary keys, with opt-in audit columns; `int` uses PostgreSQL integer storage (`storage: 'int64'` selects `bigint`), `number` uses double precision, and `indexes.on` accepts field names, `{ lower: field }`, and `{ expr: expression }`.

Foreign keys restrict parent deletion by default; `owned: true` defaults to database cascade, and explicit `on_delete` selects `cascade`, `restrict`, or `set_null` (for optional refs). A database update that leaves an audited row's incoming revision unchanged advances its revision and timestamp and clears `updated_by` (including `ON DELETE SET NULL`), so a previously observed revision becomes stale. Primary keys are immutable, including direct SQL updates; foreign keys use `ON UPDATE RESTRICT`.

Native primary/foreign keys, required columns, enum membership, uniqueness, checks, and exclusions reject invalid direct SQL. Native row triggers enforce state initialization, transitions and edit locks, immutable primary keys and creation metadata, and monotonic audited revisions. Owned inverse and through-relation writes lock and check their parent's state. Shaped JSON, objects, lists, records, unions, and file handles use a recursive schema-derived SQL validator (bare JSON accepts any JSON value). File MIME/size hints cannot authenticate stored bytes, and `ref.where` target policies, business callbacks, and caller authorization remain host responsibilities. Nested instants support canonical UTC wire values and ordinary ISO forms rather than JavaScript's permissive `Date.parse`.

## Migrations

`generate(previous, next, { number, name })` returns an editable SQL file and canonical `snapshot.json`. Its step
comments name additive, rename, backfill, validating and destructive changes. A destructive block requires its
explicit `-- accept: <step>` line. `was` on a table or field emits a rename and preserves data. Inline shape changes
leave a data step for an authored transform followed by a row-count validation.

New tables declare their columns, defaults, NOT NULL rules and ordinary constraints in one `CREATE TABLE`.
Foreign keys, indexes and triggers follow their dependencies. Empty new tables need no row-count preflight or
rollup backfill; changes to existing tables keep those checks. The planner still diffs each object independently.
Hazard and operational-risk explanations appear once in the file header; individual steps retain their class,
applicable risk names and destructive acceptance markers.

The host replays all files on a scratch database, builds the declared schema on another, and passes the two
`INTROSPECT` results to `verify`. The resulting `migrations.lock.json` records every SQL checksum and the snapshot
checksum, with the packed prefix definitions stored in `physical.json`. Commit the SQL files, `snapshot.json`,
`migrations.lock.json` and `physical.json` together. Editing a file requires replay verification again.

At application time `pending` validates the lock and the database's applied prefix. The host runs each pending file
and `record_applied(file)` in one transaction. Once applied, a file's text is immutable; subsequent changes belong in
the next file. Store supplies the format and SQL; the host owns scratch databases, file I/O and execution.

Fuselage's `fuselage build` creates or extends the workspace's `migrations/` directory and verifies it. `fuselage check` verifies
an existing history. The artifact includes the verified files in its digest. A host applies those files before
activation. A host's control store uses the same declarations and file format with its own native connections.

A declared state field supplies an `initial` value and `to` transitions. Normal creates begin in that initial state, and native row triggers check changed fields against the current state's `edit` policy and admit only declared transitions; restating an unchanged value does not count as an edit. Native hosts transport a private transaction-local `store.write` context for seed and approval restoration. Those modes may cross ordinary state edges and edit locks; primary keys, ordinary constraints, and increasing update revisions still apply. This context transports trusted engine intent and actor metadata; it does not authenticate a database owner, who already controls SQL and schema definitions.

`migration_status` validates the source lock, distinguishes original and squash histories, and reports applied and
pending files. When given actual introspection lines, it compares them with the last executed file's physical proof;
checksum agreement alone does not excuse an extra or missing column. A host records a proof for every replayed
prefix and checks the actual prefix before and after applying each file. `migration_guard` compiles exact ledger
and physical-definition checks for the host's prepared atomic batch. Concurrent schema observation also needs
the host's migration lock; filtering malformed catalog rows would conceal drift. `INTROSPECT` includes noninternal triggers
and function overload identities; extension-owned implementation definitions are excluded, with extension names
retained. These proofs assume the same schema namespace used by scratch replay (Fuselage uses `public`).
`physical_definitions_of` serializes shared native definitions once across prefixes, compressing large definitions
in the version 2 format while leaving ordinary definitions readable. `read_physical_definitions` expands packed,
version 1 indexed and existing unindexed proofs. Prefix hashes still cover the
exact expanded definitions. Invalid references and changed definitions are refused before migration execution.

A safe widening from integer to bigint or numeric uses `ALTER COLUMN TYPE` and preserves rows. Other unsupported
or narrowing changes retain explicit destructive/manual handling. Statement risk metadata exposes exclusive locks,
blocked writes, validation scans, index rebuilds and possible rewrites. Ordinary indexes and per-file atomic DDL
cannot promise zero downtime. Fuselage bounds lock waits to five seconds and rolls back on refusal; retry after removing
the blocker. `CONCURRENTLY` index operations and transaction-control statements are refused inside atomic files.
For larger changes, use expand/backfill/contract releases; externally coordinated online index creation is outside
this atomic file workflow.

`generate_squash` creates an alternative baseline for an exact original prefix. The host verifies the original and
baseline replays against the same physical schema, retains the original SQL and checksums, and supplies both to
`pending`. A fresh ledger chooses the longest verified baseline. A partially or fully migrated original history
continues its exact original suffix; an older baseline continues the suffix after its own cutoff. No applied ledger
record is rewritten. Data transformations, row-creating histories, and unproved sequence operations cannot be
replaced by a schema-only baseline. Fuselage exposes this as `fuselage build --squash=<name>` and commits retained originals
under `migrations/archive/`, alternatives under `migrations/squashes/`, and their receipts in the same lock.

The focused acceptance coverage is kept with its owner:

| Behavior                                                               | Edge case coverage                                                                 |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Related entities, locality, one statement and indexed lookup plans     | `tests/read.test.ts`, `tests/explain.test.ts`                                      |
| Cascade, restrict, optional set-null and audited stale revisions       | `tests/delete.test.ts`                                                             |
| Initial states, transition/edit guards and atomic refusal              | `tests/state.test.ts`, `tests/schema-validation.test.ts`                           |
| Direct SQL constraints, immutable keys, state and audit rules          | `tests/native-invariants.test.ts`                                                  |
| Persisted JSON structures and codec null/default/union parity          | `tests/json-invariants.test.ts`                                                    |
| Literal projections, paths, references, aggregates and rejected inputs | `tests/types.test.ts`, `tests/value-types.test.ts`                                 |
| Preserved rows on safe widening and operational risks                  | `tests/planning.test.ts`                                                           |
| Edited SQL/source mismatch and live drift refusal                      | Fuselage `tests/migrations.integration.test.ts`                                    |
| Immutable squash receipts, partial histories and repeated squashes     | `tests/migration-history.test.ts`, Fuselage `tests/migrations.integration.test.ts` |
| Native PostgreSQL parameter parity for JSON, arrays and relations      | Deployed acceptance (not a local suite)                                            |
