// Statement cases of `audit-context.sql.ts`, described against the reference schema.
import type { AuditMutation } from './audit-context.ts';
import { auditContextSql, auditReceiptSql } from './audit-context.sql.ts';
import type { EngineManifest } from './manifest.ts';

const OPERATION: AuditMutation = {
	event: {
		id: 'operation:prepared',
		operation_id: 'operation',
		at: '2026-09-25T10:00:00.000Z',
		category: 'identity',
		action: 'session.mint',
		status: 'prepared',
		actor: { kind: 'system', id: 'host', label: null },
		subject: null,
		invocation: null,
		transaction: null,
		run: null,
		approval: null,
		payload: null
	},
	recorded_at: '2026-09-25T10:00:00.000Z',
	committed: {}
};

export const cases = (_m: EngineManifest) => [
	{ name: 'an operation named', statement: auditContextSql(OPERATION) },
	{ name: 'an operation’s receipt', statement: auditReceiptSql(OPERATION) }
];
