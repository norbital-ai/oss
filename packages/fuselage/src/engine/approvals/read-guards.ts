// Native read plans persisted only after a provisional commit; guest flow output never supplies them.
import { Effect, Schema } from 'effect';
import { DbError, type Sql } from '@norbital-ai/host-api';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { Chain, digestOf, type ReadGuards } from '../write/sql.ts';
import { preparedReadSql } from './read-guards.sql.ts';

export const StoredReadGuards = Schema.Struct({
	sourceEpoch: Schema.String,
	tables: Schema.Array(Schema.String),
	fingerprints: Schema.Array(
		Schema.Struct({
			sql: Schema.Struct({ text: Schema.String, params: Schema.Array(Schema.Json) }),
			digest: Schema.String
		})
	)
});
export type StoredReadGuards = typeof StoredReadGuards.Type;

/** Whether every read a request was prepared from still runs: `false` once a release dropped a table or column of one. */
export const still_reads = (db: Pick<TenantDbShape, 'read'>, { fingerprints }: StoredReadGuards) =>
	db.read(fingerprints.map(({ sql }) => preparedReadSql(sql))).pipe(
		Effect.as(true),
		Effect.catchIf(
			(error) => error instanceof DbError && error.sqlstate.startsWith('42'),
			() => Effect.succeed(false)
		)
	);
