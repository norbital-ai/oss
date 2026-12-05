# `@norbital-ai/store`

The shared schema, SQL compiler, and migration layer for Fuselage workspaces and their hosts. It never connects to a database: callers execute every compiled statement.

Public surface:

- `@norbital-ai/store` — catalog and schema specs (`catalog_of`, `SchemaSpec`), SQL read and predicate compilers (`compile`, `compile_gets`, `where_sql`, `grant_sql`, `own_pred_sql`), and DDL/migration generation and verification (`plan`, `build`, `generate`, `generate_squash`, `verify`, `pending`, `migration_status`, `migration_guard`, `destroy_namespace`)
- `@norbital-ai/store/kind`, `/vars`, `/label`, `/formula` — typed field kinds, value codecs, expression variables, record labels, and CEL formula compilation
- `@norbital-ai/store/catalog`, `/decode`, `/cursor`, `/hash` — focused catalog, read-IR decoder, cursor, and hashing entries
- `@norbital-ai/store/sqlserver` — structured external SQL Server read, CDC, and idempotent submission programs

Append-only audit log compilation lives in `@norbital-ai/fuselage-server`.

See [the store guide](./docs/README.md).
