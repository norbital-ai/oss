// One flat, Effect-native engine surface. Hosts own the runtime edge.
// ── exports: db ──
export { LIMITS } from './contracts.ts';
export type { RowData, Authority } from './contracts.ts';
export { ManifestInvalid } from './errors.ts';
export { FuselageError } from '../protocol/errors.ts';
export { Files, Convert, Render, WebRead, Geo, Transport, Ai, Http } from './ports.ts';
// what a test's fake port speaks: the Host API values the ports above take and answer (templates depend on Fuselage alone)
export {
	DatabaseRequest,
	DbError,
	DecisionResult,
	Port,
	type AiRequest,
	type AiResponse,
	type DatabaseResult,
	type DriverOpen,
	type PortFailure,
	type Provider
} from '@norbital-ai/host-api';
export type { PushMessage } from './ports.ts';
export { TenantDb, type TenantDbShape } from './db/tenant-db.ts';
export { manifestAccess } from './access/manifest-access.ts';
export type {
	ManifestAccess,
	PolicyAccessSummary,
	PolicyModelAccess,
	SurfaceAccessMatrix
} from './access/manifest-access.ts';
export {
	appAdmits,
	appPageAdmits,
	evalPolicyMatch,
	resolvePolicyExtends,
	resolvePreviewSession
} from './access/authority.kernel.ts';
export {
	EngineManifest,
	decode_manifest,
	decode_projected_manifest,
	project_manifest,
	stateField
} from './manifest.ts';
export type { GrantData } from './manifest.ts';
export type { Json } from '../decl/values.ts';
// ── exports: seed & pack ──
export { decode_seed, type SeedPack } from './write/seed.ts';
export { read_pack, read_pack_source, type PackJson } from './write/pack.ts';
// ── exports: callables ──
export { size_bytes } from './callables/upload.ts';
// ── exports: schema & migrations ──
export { plan, read_applied } from './schema/plan.ts';
export {
	apply_migrations,
	MigrationBundleSchema,
	migration_objects,
	migration_schema,
	read_migrations,
	type MigrationBundle
} from './schema/migrations.ts';
