// The tenant database of a live hub whose `Reads` is the suite's own: it holds no tables, so a statement the hub asks of
// it (its probe) fails, and the hub reads the views it would have judged again.
import { Effect, Layer } from 'effect';
import { DbError } from '@norbital-ai/host-api';
import { TenantDb } from '../../src/engine/db/tenant-db.ts';

const none = () => Effect.fail(DbError.make('08003', 'this suite has no database'));
export const NoDb = Layer.succeed(
	TenantDb,
	TenantDb.typed({ read: none, write: none, transaction: none })
);
