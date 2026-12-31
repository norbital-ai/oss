// The statements an audited batch adds around its own (`audit-context.ts`), described against the schema by
// `audit-context.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../decl/values.ts';
import { auditReceipt, type AuditMutation } from './audit-context.ts';

/** Names the operation for the rest of the transaction. */
export const auditContextSql = (operation: AuditMutation): Sql => ({
	text: "SELECT set_config('fuselage.audit',$1,true)",
	params: [operation.event.operation_id]
});
/** The operation's receipt. */
export const auditReceiptSql = (operation: AuditMutation): Sql => {
	const params: Json[] = [];
	const text = auditReceipt(operation, (_role, value) => `$${params.push(value)}`);
	return { text, params };
};
