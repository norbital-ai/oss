// The confirmation card's statements (`confirm.ts`), described by `confirm.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { sql } from '../db/sql.ts';
import { messagesSql } from './turn-context.sql.ts';

/** The card's row. */
export const cardSql = (message: string): Sql => messagesSql('id = $1', message);

/** Claims a card for dispatch, while it waits and its conversation runs; `edited` (jsonb) joins its meta. */
export const claimCardSql = (message: string, edited: Json): Sql =>
	sql(
		`UPDATE sys_message m SET state = 'approved', meta = m.meta || COALESCE($2::jsonb, '{}'::jsonb)
			 WHERE id = $1 AND state = 'confirm'
			 AND EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = m.conversation AND c.status <> 'stopped')`,
		message,
		edited
	);

/** Writes a card's receipt, if the card is still as its answer `held` it. */
export const receiptSql = (
	message: string,
	answer: {
		readonly receipt: Json;
		/** The whole result, when the receipt shows only a part of it. */
		readonly full: Json;
		readonly approved: boolean;
		readonly sessionAuthority: string | null;
		readonly held: 'confirm' | 'approved';
	}
): Sql =>
	sql(
		`UPDATE sys_message m SET state = NULL, content = $2::jsonb,
			meta = (
				CASE WHEN $4::boolean THEN jsonb_set(meta, '{approved}', 'true'::jsonb, true) ELSE meta END
			) - 'full'
				|| CASE WHEN $5::text IS NOT NULL THEN jsonb_build_object('session', true, 'sessionAuthority', $5::text) ELSE '{}'::jsonb END
				|| CASE WHEN $3::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('full', $3::jsonb) END
			WHERE id = $1 AND state = $6 `,
		message,
		answer.receipt,
		answer.full,
		answer.approved,
		answer.sessionAuthority,
		answer.held
	);
