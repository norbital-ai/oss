import { Effect, Schema } from 'effect';
import { acknowledgeSql, drainErasesSql, erasesWaitSql, expireSql } from './audit-retention.sql.ts';
import type { TenantDbShape } from './db/tenant-db.ts';

const unacknowledged = new WeakMap<TenantDbShape, Set<string>>();
/** Operations whose terminal events are appended but whose receipts the next commit statement acknowledges. */
export const acknowledgements = (db: TenantDbShape): Set<string> => {
	let pending = unacknowledged.get(db);
	if (pending === undefined) unacknowledged.set(db, (pending = new Set()));
	return pending;
};
/** Acknowledgement follows a durable full external append, never just a prepared intent. */
export const acknowledgeAudit = (db: TenantDbShape, operation: string) =>
	db
		.returning(Schema.Struct({ erase: Schema.Boolean }), acknowledgeSql(operation))
		.pipe(Effect.map((rows) => rows.some((row) => row.erase)));

/** Called only after a healthy host confirms the prepared event is absent; expiry makes no rollback claim. */
export const expireAudit = (db: TenantDbShape, operation: string) =>
	db
		.returning(Schema.Struct({ operation: Schema.String }), expireSql(operation))
		.pipe(Effect.map((rows) => rows.length > 0));

/** Recovery history is retained until each overlapping operation is acknowledged or explicitly expired. */
export const drainAuditErases = Effect.fn('Audit.eraseHistory')(function* (db: TenantDbShape) {
	if (!(yield* db.value(Schema.Boolean, erasesWaitSql()))) return;
	for (;;) {
		const [answer] = yield* db.transaction({
			// No host I/O occurs under this lock. Trigger inserts and concurrent drains wait for this bounded batch.
			lock: { tables: ['fus_history'], mode: 'SHARE ROW EXCLUSIVE' },
			statements: [drainErasesSql()]
		});
		if (Number(answer?.rows[0]?.['n'] ?? 0) === 0) return;
	}
});
