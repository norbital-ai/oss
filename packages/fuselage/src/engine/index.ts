// One flat, Effect-native engine surface. Hosts own the runtime edge.
// ── exports: db ──
export { LIMITS } from './contracts.ts';
export type { RowData } from './contracts.ts';
export { ManifestInvalid } from './errors.ts';
export { FuselageError } from '../protocol/errors.ts';
export { Files } from './ports.ts';
export { TenantDb, type TenantDbShape } from './db/tenant-db.ts';
export { manifestAccess } from './access/manifest-access.ts';
export { resolvePolicyExtends } from './access/authority.kernel.ts';
export { writeReach } from './access/policy.kernel.ts';
export {
	EngineManifest,
	decode_projected_manifest,
	project_manifest,
	stateField
} from './manifest.ts';
export type { GrantData } from './manifest.ts';
// ── exports: seed & pack ──
export { decode_seed, type SeedPack } from './write/seed.ts';
export { read_pack_source, type PackJson } from './write/pack.ts';
// ── exports: callables ──
export { size_bytes } from './callables/upload.ts';
// ── exports: schema & migrations ──
export { plan } from './schema/plan.ts';
export {
	apply_migrations,
	migration_objects,
	migration_schema,
	read_migrations
} from './schema/migrations.ts';
