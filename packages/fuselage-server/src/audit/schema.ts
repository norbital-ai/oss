import type { AppendOnlyLogSpec } from './log/spec.ts';
import { AUDIT_ACTOR_KINDS, AUDIT_CATEGORIES, AUDIT_STATUSES } from '@norbital-ai/host-api';
import { StoredAuditEvent } from './storage.ts';

/** Fuselage supplies its envelope; `audit/log` compiles the native log programs and storage policy. */
export const audit_log_spec = (scoped: boolean): AppendOnlyLogSpec => {
	const common = {
		format: 1 as const,
		namespace: 'fus_audit',
		retention: { days: 30, batch: 1000 },
		envelope: {
			id: ['id'],
			at: ['at'],
			payload: ['payload'],
			required: Object.keys(StoredAuditEvent.fields),
			nonempty: [['operationId'], ['action']],
			objects: [['actor']],
			enums: [
				{ path: ['category'], values: AUDIT_CATEGORIES },
				{ path: ['status'], values: AUDIT_STATUSES },
				{ path: ['actor', 'kind'], values: AUDIT_ACTOR_KINDS }
			]
		},
		indexes: [
			{
				name: 'event_actor',
				paths: [
					['actor', 'kind'],
					['actor', 'id']
				]
			},
			{
				name: 'event_subject',
				paths: [
					['subject', 'model'],
					['subject', 'id']
				]
			},
			{ name: 'event_status', paths: [['status']] },
			{ name: 'event_category', paths: [['category']] },
			{ name: 'event_action', paths: [['action']] },
			{ name: 'event_invocation', paths: [['invocation']] },
			{ name: 'event_run', paths: [['run']] }
		],
		pending: {
			status: ['status'],
			operation: ['operationId'],
			prepared: 'prepared',
			unresolved: ['prepared', 'unknown'],
			terminalSuffix: ':terminal'
		}
	};
	return scoped
		? { ...common, scope: ['platform', 'tenant', 'environment'], retirement: true }
		: { ...common, scope: [], retirement: false };
};
