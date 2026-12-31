// Statement cases of `hint.sql.ts`: the webhook hint's one statement, described against the reference schema.
import type { WebhookDelivery } from '../../decl/runtime/integration.ts';
import { Instant } from '../../decl/values.ts';
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { hintCommit } from './hint.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const DELIVERY: WebhookDelivery = {
	kind: 'webhook',
	id: 'evt_1',
	at: Instant.make(NOW),
	headers: {},
	body: { number: 'PO-1' }
};
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{
		name: 'a webhook delivery',
		statement: committed(hintCommit(m, INSTANCE, 'erp', DELIVERY, NOW))
	}
];
