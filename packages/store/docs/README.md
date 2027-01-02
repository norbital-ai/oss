# Store

`@norbital-ai/store` declares workspace and host schemas as values and compiles PostgreSQL reads, predicates, DDL, migrations, CEL formulas, and external SQL Server programs. A host owns its connections, transactions, batching, and prepared statements. Compilers return Effects with a tagged `StoreError`; Store installs no database driver.

## Public surface

- **Catalog & schema specs** (`@norbital-ai/store`, `@norbital-ai/store/catalog`): `SchemaSpec`, `TableSpec`, `FieldSpec`, `catalog_of`, `catalog_for`, and `exposure_of` describe tables, fields, relations, queries, search/embedding columns, and system columns.
- **Read & predicate compilers** (`@norbital-ai/store`, `@norbital-ai/store/decode`, `@norbital-ai/store/cursor`): `read`, `get`, `aggregate`, `semantic`, `similar`, and `where` decode typed read requests into read IR (`ReadIR`, `ListRead`, `SelectIR`, `Pred`); `compile`, `compile_gets`, `where_sql`, `grant_sql`, and `own_pred_sql` emit parameterized PostgreSQL SQL (`Sql`) and cursor codecs (`encode_cursor`, `total_of`) with row-level `Scope` enforcement. Fuselage lowers every read (`ctx.query.person({ name: 'list' })`) through the catalog's layers of the query it names: a read nests only that query's layers, each scoped by its root's arms (`Scope.rows(path, query)`), and its `where` crosses only the relations that query joins.
- **Kinds, variables, labels & CEL formulas** (`@norbital-ai/store/kind`, `/vars`, `/label`, `/formula`): shared field kind definitions, boundary codecs (decimal, date, instant, duration, money, objects, lists, unions, files), expression variables, record label compilers, and CEL computed-column/formula compilation (`computed_expr`).
- **DDL & migrations** (`@norbital-ai/store`): `plan`, `build`, `schema_objects`, `generate`, `generate_squash`, `verify`, `pending`, `migration_status`, and `migration_guard` compile and verify PostgreSQL schemas, native invariants, and physical-definition proofs.
- **External SQL Server programs** (`@norbital-ai/store/sqlserver`): `SqlServerRequest` decodes qualified reads, bound values/procedure arguments, CDC metadata/pages, and immutable submissions; `compile_sql_server` returns the host's TDS statement or native procedure RPC with bound parameters. CDC projections declare key/columns, filters, decimal/date formats, and a native delete policy, with an inclusive LSN cursor ordering sequence, operation, and key. `insert_once` compiles key/fingerprint checks, transaction lock, UUID header, typed XML children, optional approval procedure, and exact receipt together for serializable host execution. XML attributes use singleton paths required by SQL Server's [value method](https://learn.microsoft.com/sql/t-sql/xml/value-method-xml-data-type).

## Compiled reads and schema invariants

One nested read emits one parameterized SQL statement across ordinary refs, inverses, self refs, join tables, and polymorphic refs (one nullable foreign-key column per target, discriminated by `model`): a level with layers names its rows once, and each layer reads its rows for all of them at once through the relationship's index, bounded per parent by its own order and limit, never once a row. Each row comes back as one JSON text in `jsonb`'s print form, written as text rather than built as `jsonb`. Inline `object`, `list`, and shaped `json` fields store as `jsonb`, support typed scalar paths for filtering, sorting, and expression indexes, and decode through shared kind codecs. Tables may use UUID, text, identity, or declared composite primary keys, with opt-in audit columns; `int` uses PostgreSQL integer storage (`storage: 'int64'` selects `bigint`), `number` uses double precision, and `indexes.on` accepts field names, `{ lower: field }`, and `{ expr: expression }`.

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
`INTROSPECT` results to `verify`. The resulting `migrations.lock.json` records every SQL checksum, the snapshot
checksum and a hash of each prefix's definitions. Commit the SQL files, `snapshot.json` and `migrations.lock.json`
together. The definitions themselves are `physical.json`, which a build derives from the history for the release and
nobody commits. Editing a file requires replay verification again.

Fuselage's build also runs each new or edited file over tables that hold made-up rows, and refuses one that removes
rows or changes a column no step names. A statement that removes rows on purpose says so: it goes in its own
`-- step data:<table> (data)` block with `-- accept: data:<table>` on the next line. A rename step may not change
values.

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
`physical_definitions_of` writes each native definition once however many prefixes share it: format 1 keeps every
definition readable, and format 2 compresses the large ones. `read_physical_definitions` reads both. Prefix hashes cover
the expanded definitions, and an invalid reference or changed definition is refused before a migration runs.

A safe widening from integer to bigint or numeric uses `ALTER COLUMN TYPE` and preserves rows. Other unsupported
or narrowing changes retain explicit destructive/manual handling. Statement risk metadata exposes exclusive locks,
blocked writes, validation scans, index rebuilds and possible rewrites. Ordinary indexes and per-file atomic DDL
cannot promise zero downtime. Fuselage bounds lock waits to five seconds and rolls back on refusal; retry after removing
the blocker. `CONCURRENTLY` index operations and transaction-control statements are refused inside atomic files.
For larger changes, use expand/backfill/contract releases; externally coordinated online index creation is outside
this atomic file workflow.

`generate_squash` creates the baseline that stands for a whole history, and `verify_squash` its receipt, once the host
has replayed both and they left the same physical schema. The SQL a baseline replaces is retired: the lock keeps each
file's name and checksum. An empty ledger runs the newest baseline and the files after it. A ledger at or past the
baseline's cutoff, whether it ran the files or an older baseline, runs the files it still lacks; one short of the cutoff
is refused. No applied ledger record is rewritten. A data step may retire with its history, since a database that holds
rows has already run it; that replaying it leaves no rows is the host's to check. Fuselage exposes this as
`fuselage build --squash=<name>`: it writes the baseline under `migrations/squashes/`, deletes the SQL it replaces and
records the receipt in the lock.
