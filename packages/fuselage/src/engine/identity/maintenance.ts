import { Effect, Schema } from 'effect';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { EngineManifest } from '../manifest.ts';
import { captureIdentitySql, restoreIdentitySql } from './maintenance.sql.ts';

/** A business restore carries the current identity state, including users without sessions and agent tags. */
export const captureIdentity = (db: TenantDbShape) => db.value(Schema.String, captureIdentitySql());

export const restoreIdentity = (db: TenantDbShape, manifest: EngineManifest, snapshot: string) =>
	db.transaction({ statements: restoreIdentitySql(manifest, snapshot) }).pipe(Effect.asVoid);
