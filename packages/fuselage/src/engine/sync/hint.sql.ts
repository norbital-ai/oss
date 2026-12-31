// The webhook hint's statement (`hint.ts`), built whole from its inputs and described against the schema by
// `hint.verify.sql.ts`.
import type { WebhookDelivery } from '../../decl/runtime/integration.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { Chain } from '../write/sql.ts';
import { inboxPiece, readers } from './hint.ts';

/** A verified delivery for `instance` of `definition`: stored once a read sync, one debounced read each, and the hint's time. */
export const hintCommit = (
	m: EngineManifest,
	instance: string,
	definition: string,
	delivery: WebhookDelivery,
	now: string
): Commit => {
	const c = new Chain();
	inboxPiece(
		m,
		c,
		'hint_inbox',
		instance,
		definition,
		() => `SELECT ${c.p(delivery.id)}::text AS delivery, ${c.p(delivery)}::jsonb AS body`,
		now
	);
	// health compares hints with what reads find ("webhooks quiet while reads find changes")
	capturePiece(
		c,
		'hinted',
		'sys_sync',
		`UPDATE sys_sync SET last_hint_at = ${c.p(now)}::timestamptz WHERE instance = ${c.p(instance)}
		AND sync IN (SELECT jsonb_array_elements_text(${c.p(readers(m, definition))}::jsonb))`
	);
	return { chain: c, select: '' };
};
