// @norbital-ai/store: a schema as a value, and the SQL every read, write and migration over it emits, with the
// decoders of its rows. It never connects to a database: the caller executes each statement.
export {
	field_info,
	catalog_of,
	catalog_for,
	exposed_field,
	default_fields,
	HEAVY,
	query_fields,
	query_of,
	stored_fields,
	type FieldInfo,
	type ModelInfo,
	type ExposureInfo,
	type QueryInfo,
	type Catalog,
	SEARCH_COLUMN,
	RECORD_LABEL_COLUMN,
	EMBEDDING_COLUMN,
	I18N_COLUMN,
	SEMANTIC,
	index_column,
	SYSTEM_COLUMNS,
	SYSTEM_COLUMN_SET,
	KindSpec,
	computed_field,
	CatalogTable,
	CatalogExposure,
	DEFAULT_QUERY,
	exposure_of
} from './catalog.ts';
export { q, literal } from './sql.ts';
export { untranslated } from './schema/i18n.ts';
export type { Cursor } from './cursor.ts';
export {
	argument_list,
	can_aggregate_where,
	where,
	read_where,
	decode_view,
	page,
	UNSORTABLE,
	SORTABLE_SYSTEM,
	order,
	select,
	read,
	get,
	aggregate,
	semantic,
	similar
} from './decode.ts';
export { StoreError } from './errors.ts';
export { sha256, to_hex, sha256_hex, canonical } from './hash.ts';
export {
	OUTBOX_STATUS,
	SYNC_STATUS,
	type SyncStatus,
	type Var,
	type Operand,
	type Arg,
	type Cmp,
	type Pred,
	type Order,
	type SelectIR,
	type RelSelectIR,
	type ListRead,
	type ReadIR
} from './ir.ts';
export {
	Decimal,
	PlainDate,
	PlainTime,
	Instant,
	type brand,
	type DatePeriod,
	type Duration,
	type Id,
	type InstantPeriod,
	type Json,
	type Offset,
	type RecordRef,
	type Vector
} from './values.ts';
export {
	compile,
	compile_gets,
	decode_cursor_payload,
	encode_cursor,
	grant_sql,
	OVER,
	query_hash,
	read_content,
	rebind_params,
	sync_state,
	sync_visible,
	where_sql,
	type Compiled,
	type CompileOptions,
	type CompileTemplate,
	type ParamSpec,
	type Probe,
	type RebindInput,
	type Scope,
	type Sql
} from './read/sql.ts';
export {
	answer,
	compareKeysetTuple,
	compareOrderedKey,
	contains,
	judge,
	matchLike,
	standing,
	type Asked,
	type JudgeEnv,
	type KeyTupleComparison,
	type Standing,
	type Stored,
	type StoredRow,
	type World
} from './read/semantics.kernel.ts';
export { world_of } from './read/world.ts';
export type { Way } from './read/plan.kernel.ts';
export { shareKey, telling, toldRows, toldValue, type Told } from './read/share.kernel.ts';
export { database_value, cells, comparable } from './read/values.ts';
export { type Binder, type OwnPredOptions, own_pred_sql } from './write/predicate.ts';
export { FieldSpec } from './lang/kind.ts';
export {
	type Expr,
	ExprSchema,
	TableSpec,
	SchemaSpec,
	HistoryTableMetadata
} from './schema/spec.ts';
export { BoundedLru } from './lang/cache.ts';
export { computed_expr } from './lang/computed.ts';
export { schema_snapshot, type SchemaSnapshot } from './schema/snapshot.ts';
export {
	check_of,
	RANK,
	MINOR_FN,
	constraint_index,
	type ConstraintMeta,
	schema_objects,
	type SchemaObject
} from './schema/ddl.ts';
export { build, destructive_steps, plan, type Plan, statements } from './schema/plan.ts';
export { search_functions } from './schema/search.ts';
export { total_of } from './read/page.ts';
export { null_row_sql } from './write/row.ts';
export {
	migration_guard,
	executable,
	migration_statements,
	impact_count,
	physical_definitions_of,
	type MigrationFile,
	type Applied,
	AppliedRow,
	SquashReceipt,
	MigrationLock,
	MIGRATIONS_TABLE,
	MIGRATION_ROLE,
	MIGRATION_ROLE_PREPARE,
	MIGRATION_ROLE_ENTER,
	MIGRATION_ROLE_EXIT,
	is_extension_statement,
	record_applied,
	APPLIED,
	MIGRATION_GUARD_CODES,
	checksum_of,
	snapshot_of,
	read_snapshot,
	read_lock,
	lock_of,
	check_file,
	check_file_with,
	archive_of,
	physical_hash,
	type PhysicalDefinitions,
	read_physical_definitions,
	check_squash_sources,
	verify_squash,
	pending,
	migration_status,
	current,
	INTROSPECT,
	IntrospectRow,
	verify
} from './migrate/migrate.ts';
export { generate, generate_squash } from './migrate/generate.ts';
